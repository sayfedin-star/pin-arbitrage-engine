/**
 * scripts/lib/keyword-fleet-expansion.mjs
 *
 * Stage 0 Zero-Cookie 4-Source Keyword Expansion Runner (`< 160 LOC`).
 * Runs bounded `Semaphore(3)` fan-out across Typeahead (`AdvancedTypeaheadResource`),
 * Interest (`InterestResource` `seo_related_objects` + `ideas_pivots`), and Pinterest Trends
 * (`trends_cache` + `keyword_expansions`) on GitHub Actions runners (zero VPS egress).
 */

import { Semaphore } from '../../src/utils.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestInterestVolume,
  fetchPinterestTrends
} from '../../src/modules/keywords/trends-service.mjs';
import {
  persistTypeaheadExpansions,
  persistInterestExpansions
} from '../../src/modules/keywords/expansion-engine.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactKeyword, redactText } from '../../src/lib/ci-redaction.mjs';

export async function runStage0KeywordExpansions(
  sql,
  { keywords = [], workspaceId = null, folderId = null, country = 'US', force = false } = {}
) {
  const wid = Number.isSafeInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const fid = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';

  const summary = {
    enabled: true,
    typeahead_upserted: 0,
    interest_upserted: 0,
    trends_fetched: 0,
    trends_upserted: 0,
    total_upserted: 0,
    errors: []
  };

  if (!sql || typeof sql !== 'function' || wid === null) return summary;

  const cleanTargets = [];
  const seen = new Set();
  for (const raw of (Array.isArray(keywords) ? keywords : [])) {
    const kwText = String(typeof raw === 'string' ? raw : (raw?.keyword || '')).trim().toLowerCase();
    if (kwText.length < 2 || seen.has(kwText)) continue;
    seen.add(kwText);
    const idNum = typeof raw === 'object' && raw?.id != null && Number(raw.id) > 0 ? Number(raw.id) : null;
    cleanTargets.push({ id: idNum, keyword: kwText });
  }
  if (cleanTargets.length === 0) return summary;

  const sem = new Semaphore(3);
  await Promise.allSettled(cleanTargets.map((kw) => sem.run(async () => {
    try {
      const taRes = await fetchKeywordTypeahead(kw.keyword);
      if (taRes?.success && Array.isArray(taRes.suggestions) && taRes.suggestions.length > 0) {
        const up = await persistTypeaheadExpansions(sql, {
          workspaceId: wid,
          folderId: fid,
          seedKeywordId: kw.id,
          seedTerm: kw.keyword,
          suggestions: taRes.suggestions,
          country: safeCountry
        });
        summary.typeahead_upserted += Number(up?.upserted_count || 0);
      }
    } catch (err) {
      summary.errors.push(`typeahead:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }

    try {
      const intRes = await fetchPinterestInterestVolume(kw.keyword);
      if (
        intRes &&
        (Array.isArray(intRes.seo_related_objects) ||
          Array.isArray(intRes.seo_related_interests) ||
          Array.isArray(intRes.ideas_pivots))
      ) {
        const up = await persistInterestExpansions(sql, {
          workspaceId: wid,
          folderId: fid,
          seedKeywordId: kw.id,
          seedTerm: kw.keyword,
          relatedInterests: intRes.seo_related_objects || intRes.seo_related_interests || [],
          ideasPivots: (intRes.ideas_pivots || []).map((p) => ({
            name: p.full_name || p.label,
            id: p.id,
            url: p.url
          })),
          country: safeCountry
        });
        summary.interest_upserted += Number(up?.upserted_count || 0);
      }
    } catch (err) {
      summary.errors.push(`interest:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }

    try {
      const trRes = await fetchPinterestTrends(kw.keyword, safeCountry, Boolean(force), {
        sql,
        workspaceId: wid,
        folderId: fid,
        seedKeywordId: kw.id,
        includeCollage: false
      });
      if (trRes?.success) {
        summary.trends_fetched += 1;
        summary.trends_upserted += Number(trRes.expansions_upserted || 0);
      }
    } catch (err) {
      summary.errors.push(`trends:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }
  })));

  summary.total_upserted = summary.typeahead_upserted + summary.interest_upserted + summary.trends_upserted;
  return summary;
}
