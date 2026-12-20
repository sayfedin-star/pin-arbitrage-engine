/**
 * src/modules/keywords/intake-direct-expansion.mjs
 *
 * Direct (VPS) 4-source zero-cookie keyword expansion sub-phase extracted from
 * `intake-orchestrator.mjs`. Respects P1-6 per-keyword `expandKeywords` filtering so
 * cluster members are never redundantly re-expanded during mixed basket intake.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { Semaphore } from '../../utils.mjs';
import { fetchKeywordTypeahead } from './typeahead.mjs';
import {
  fetchPinterestInterestVolume,
  fetchPinterestTrends
} from './trends-service.mjs';
import {
  persistTypeaheadExpansions,
  persistInterestExpansions
} from './expansion-engine.mjs';

export async function executeDirectIntakeExpansion(sql, {
  runExpansion,
  useFleetDispatch,
  expansionBlockedByFolder,
  registeredKeywords = [],
  expandKeywords = null,
  wid,
  folderId,
  sourceClusterId,
  safeCountry,
  options = {}
}) {
  const expansionSummary = {
    enabled: runExpansion,
    execution_mode: useFleetDispatch ? 'fleet' : 'direct',
    typeahead_upserted: 0,
    interest_upserted: 0,
    trends_fetched: 0,
    trends_upserted: 0,
    total_upserted: 0,
    errors: []
  };

  if (useFleetDispatch || !runExpansion || registeredKeywords.length === 0) {
    return expansionSummary;
  }

  if (expansionBlockedByFolder) {
    expansionSummary.skipped = true;
    expansionSummary.reason = 'FOLDER_CRAWLING_PAUSED';
    return expansionSummary;
  }

  const expandSet = Array.isArray(expandKeywords)
    ? new Set(expandKeywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean))
    : null;
  const targets = expandSet
    ? registeredKeywords.filter((kw) => expandSet.has(String(kw?.keyword || '').trim().toLowerCase()))
    : registeredKeywords;
  if (targets.length === 0) return expansionSummary;

  const expSem = new Semaphore(3);
  const expansionOpts = typeof options.run_expansion === 'object' && options.run_expansion !== null
    ? options.run_expansion
    : {};
  const doTypeahead = expansionOpts.typeahead !== false;
  const doInterest = expansionOpts.interest !== false;
  const doTrends = expansionOpts.trends !== false;

  const settled = await Promise.allSettled(targets.map((kw) => expSem.run(async () => {
    if (doTypeahead) {
      try {
        const taRes = await fetchKeywordTypeahead(kw.keyword);
        if (taRes?.success && Array.isArray(taRes.suggestions) && taRes.suggestions.length > 0) {
          const up = await persistTypeaheadExpansions(sql, {
            workspaceId: wid,
            folderId,
            seedKeywordId: kw.id,
            seedTerm: kw.keyword,
            suggestions: taRes.suggestions,
            country: safeCountry
          });
          expansionSummary.typeahead_upserted += Number(up?.upserted_count || 0);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        expansionSummary.errors.push(`typeahead:${kw.keyword}:${err?.message || err}`);
      }
    }

    if (doInterest) {
      try {
        const intRes = await fetchPinterestInterestVolume(kw.keyword, {
          sql,
          workspaceId: wid,
          folderId,
          clusterId: sourceClusterId,
          seedKeywordId: kw.id,
          country: safeCountry,
          persistExpansions: false
        });
        if (intRes && (Array.isArray(intRes.seo_related_objects) || Array.isArray(intRes.seo_related_interests) || Array.isArray(intRes.ideas_pivots))) {
          const up = await persistInterestExpansions(sql, {
            workspaceId: wid,
            folderId,
            clusterId: sourceClusterId,
            seedKeywordId: kw.id,
            seedTerm: kw.keyword,
            relatedInterests: intRes.seo_related_objects || intRes.seo_related_interests || [],
            ideasPivots: (intRes.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
            country: safeCountry
          });
          expansionSummary.interest_upserted += Number(up?.upserted_count || 0);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        expansionSummary.errors.push(`interest:${kw.keyword}:${err?.message || err}`);
      }
    }

    if (doTrends) {
      try {
        const trRes = await fetchPinterestTrends(kw.keyword, safeCountry, Boolean(options.force), {
          sql,
          workspaceId: wid,
          folderId,
          seedKeywordId: kw.id
        });
        if (trRes?.success) {
          expansionSummary.trends_fetched += 1;
          expansionSummary.trends_upserted += Number(trRes.expansions_upserted || 0);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        expansionSummary.errors.push(`trends:${kw.keyword}:${err?.message || err}`);
      }
    }
  })));
  for (const res of settled) {
    if (res.status === 'rejected' && isFatalPgSqlError(res.reason)) throw res.reason;
  }

  expansionSummary.total_upserted =
    expansionSummary.typeahead_upserted +
    expansionSummary.interest_upserted +
    expansionSummary.trends_upserted;

  return expansionSummary;
}
