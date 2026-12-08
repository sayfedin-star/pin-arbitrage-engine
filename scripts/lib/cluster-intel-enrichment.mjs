/**
 * scripts/lib/cluster-intel-enrichment.mjs
 *
 * Stage 1 (50-pin Pidgets batch) & Stage 2 (bounded PinResource fallback)
 * candidate metric & authentic-title enrichment for `candidate_graph_nodes`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import {
  sleep,
  randomJitterMs,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets
} from '../../src/core/pinterest/index.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../src/domain/pin-title-engine.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';

function resolveEnrichedTitle(candidate, enriched) {
  const existingEval = extractAuthenticPinTitle(
    { pin_id: candidate?.candidate_pin_id, title: candidate?.title || '' },
    { allowSlugFallback: false, allowTagFallback: false, decodeEntities: true }
  );
  const rawOcr = typeof candidate?.ocr_text === 'string' ? candidate.ocr_text.trim() : '';
  const cleanOcr = rawOcr && !isAiVisionCaptionTitle(rawOcr) ? rawOcr : '';
  const incomingEval = extractAuthenticPinTitle(
    {
      ...(enriched && typeof enriched === 'object' ? enriched : {}),
      pin_id: candidate?.candidate_pin_id,
      ocr_text: cleanOcr,
      destination_url: enriched?.destination_url || enriched?.link || candidate?.destination_url || ''
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );
  if (incomingEval.title && incomingEval.title_tier > existingEval.title_tier) {
    return incomingEval.title;
  }
  return null;
}

async function fetchPinDetails(pinId, _baseHeaders, options = {}) {
  try {
    const formatted = await fetchPinFromPinResource(pinId, {
      ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (formatted) {
      const rawRepins = formatted.repin_count ?? formatted.repins ?? null;
      const repinNum = (rawRepins !== null && rawRepins !== undefined && rawRepins !== '') ? Number(rawRepins) : NaN;
      const repins = Number.isFinite(repinNum) ? Math.max(0, repinNum) : null;

      const rawSaves = formatted.save_count ?? formatted.saves ?? null;
      const saveNum = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '') ? Number(rawSaves) : NaN;
      const saves = Number.isFinite(saveNum) ? Math.max(0, saveNum) : null;

      const reactions = (formatted.reactions && typeof formatted.reactions === 'object' && !Array.isArray(formatted.reactions))
        ? formatted.reactions
        : ((formatted.reaction_counts && typeof formatted.reaction_counts === 'object' && !Array.isArray(formatted.reaction_counts))
          ? formatted.reaction_counts
          : {});
      const rawReactionCount = formatted.reaction_count;
      const reactionCount = (rawReactionCount !== null && rawReactionCount !== undefined && Number.isFinite(Number(rawReactionCount)))
        ? Math.max(0, Math.round(Number(rawReactionCount)))
        : Object.values(reactions).reduce((acc, v) => acc + (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0), 0);

      const titleInfo = extractAuthenticPinTitle(formatted, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
      return {
        id: String(formatted.pin_id || formatted.id),
        title: titleInfo.title || null,
        title_tier: titleInfo.title_tier,
        auto_alt_text: titleInfo.auto_alt_text || null,
        description: formatted.description || '',
        destination_url: formatted.link || '',
        repins,
        saves,
        reactions,
        reaction_count: reactionCount
      };
    }
  } catch (err) {
    console.warn(`[!] fetchPinDetails(${pinId}) warning: ${redactSecrets(err?.message || String(err))}`);
  }
  return null;
}

/**
 * Automated Deep Candidate Enrichment Pipeline:
 * Stage 1: 50-pin Pidgets batch pre-pass (skips transient chunk errors to prevent fallback storms).
 * Stage 2: Selective PinResource fallback capped at `maxFallbackCalls` (default 40).
 */
export async function enrichCandidatesWithPinMetrics(seedPinId, baseHeaders, candidatesOverride = null, options = {}) {
  const dbSql = options.sql;
  const signal = options.signal || null;
  const dispatcher = options.dispatcher;
  const rawMaxFallback = options.maxFallbackCalls;
  const maxFallbackCalls = (rawMaxFallback !== undefined && rawMaxFallback !== null && Number.isFinite(Number(rawMaxFallback)))
    ? Math.max(0, Math.round(Number(rawMaxFallback)))
    : 40;
  const maxPidgetsCandidates = Math.max(50, Math.min(1000, Math.round(Number(options.maxPidgetsCandidates) || 500)));
  const batchPidgetsFn = typeof options.fetchPinsBatchFromPidgets === 'function'
    ? options.fetchPinsBatchFromPidgets
    : fetchPinsBatchFromPidgets;
  const fallbackDetailsFn = typeof options.fetchPinDetails === 'function'
    ? options.fetchPinDetails
    : fetchPinDetails;

  try {
    let candidatesNeedingEnrichment = Array.isArray(candidatesOverride) ? candidatesOverride : null;
    if (!candidatesNeedingEnrichment) {
      candidatesNeedingEnrichment = await dbSql`
        SELECT
          candidate_pin_id,
          title,
          ocr_text,
          destination_url,
          saves,
          daily_velocity,
          pin_created_at,
          CASE WHEN pin_created_at IS NOT NULL THEN age_days ELSE NULL END AS age_days
        FROM candidate_graph_nodes
        WHERE seed_pin_id = ${seedPinId}
          AND (repins IS NULL OR saves IS NULL)
        ORDER BY
          saves DESC NULLS LAST,
          pin_created_at DESC NULLS LAST,
          extracted_at DESC NULLS LAST
        LIMIT ${maxPidgetsCandidates};
      `;
    }

    if (candidatesNeedingEnrichment.length === 0) {
      console.log(`[+] All candidate nodes for seed ${seedPinId} already have authentic metrics.`);
      return { total: 0, pidgetsHits: 0, fallbackCalls: 0, enriched: 0, enrichedRows: [] };
    }

    console.log(`[*] Auto-enriching ${candidatesNeedingEnrichment.length} candidates (Stage 1: 50x Pidgets batch, Stage 2: selective PinResource)...`);

    const enrichedBatch = [];
    const fallbackCandidates = [];
    let pidgetsHits = 0;

    let pidgetsMap = new Map();
    try {
      const candidateIds = candidatesNeedingEnrichment.map((c) => String(c.candidate_pin_id));
      const res = await batchPidgetsFn(candidateIds, {
        ...(dispatcher ? { dispatcher } : {}),
        ...(signal ? { signal } : {})
      });
      if (res instanceof Map) pidgetsMap = res;
    } catch (pidgetsErr) {
      console.warn(`[!] Stage 1 Pidgets pre-pass warning for seed ${seedPinId}: ${redactSecrets(pidgetsErr?.message || String(pidgetsErr))}`);
    }

    const pushEnriched = (candidate, repinsVal, savesVal, sourceObj = null) => {
      const repins = Number(repinsVal || 0);
      const currentSaves = (savesVal !== null && savesVal !== undefined && Number.isFinite(Number(savesVal)) && Number(savesVal) >= 0)
        ? Number(savesVal)
        : (candidate.saves !== null && candidate.saves !== undefined && Number.isFinite(Number(candidate.saves)) ? Number(candidate.saves) : null);
      const saveRate = (currentSaves !== null && currentSaves > 0)
        ? Number(((repins / currentSaves) * 100).toFixed(2))
        : 0.00;
      const hasVerifiedAge = !('pin_created_at' in candidate) || Boolean(candidate.pin_created_at);
      const explicitAgeDays = (hasVerifiedAge && candidate.age_days !== null && candidate.age_days !== undefined && Number.isFinite(Number(candidate.age_days)) && Number(candidate.age_days) > 0)
        ? Math.max(1, Number(candidate.age_days))
        : null;
      const updatedVelocity = (currentSaves !== null && currentSaves > 0 && explicitAgeDays !== null)
        ? Math.min(1000.0, Number((currentSaves / explicitAgeDays).toFixed(2)) || Number(candidate.daily_velocity || 0))
        : Number(candidate.daily_velocity || 0);
      const healedTitle = resolveEnrichedTitle(candidate, sourceObj);

      enrichedBatch.push({
        seed_pin_id: String(seedPinId),
        candidate_pin_id: String(candidate.candidate_pin_id),
        repins,
        saves: currentSaves,
        save_rate: saveRate,
        daily_velocity: updatedVelocity,
        title: healedTitle
      });
    };

    for (const candidate of candidatesNeedingEnrichment) {
      const cid = String(candidate.candidate_pin_id);
      const p = pidgetsMap.get(cid);
      if (p?.is_transient_error === true) continue;
      const hasValidRepins = Boolean(p && !p.is_missing && p.repins !== undefined && p.repins !== null);
      if (hasValidRepins && options.requireDeepFields !== true) {
        pidgetsHits++;
        pushEnriched(candidate, p.repins, p.saves, p);
      } else if (maxFallbackCalls > 0 && fallbackCandidates.length < maxFallbackCalls) {
        fallbackCandidates.push(candidate);
      }
    }

    const concurrency = 4;
    let fallbackCalls = 0;

    for (let i = 0; i < fallbackCandidates.length; i += concurrency) {
      if (signal?.aborted) break;
      const chunk = fallbackCandidates.slice(i, i + concurrency);

      await Promise.all(chunk.map(async (candidate) => {
        if (signal?.aborted) return;
        try {
          fallbackCalls++;
          const pinData = await fallbackDetailsFn(candidate.candidate_pin_id, baseHeaders, { signal, dispatcher });
          if (pinData && pinData.repins !== undefined && pinData.repins !== null) {
            pushEnriched(candidate, pinData.repins, pinData.saves, pinData);
          }
        } catch (pinErr) {
          console.warn(`[!] Stage 2 fallback error for candidate ${candidate.candidate_pin_id}: ${redactSecrets(pinErr?.message || String(pinErr))}`);
        }
      }));

      if (i + concurrency < fallbackCandidates.length && !signal?.aborted) {
        await sleep(randomJitterMs(300, 550));
      }
    }

    if (enrichedBatch.length > 0 && dbSql) {
      enrichedBatch.sort((a, b) => String(a.candidate_pin_id).localeCompare(String(b.candidate_pin_id)));
      await dbSql`
        UPDATE candidate_graph_nodes cgn
        SET
          repins = x.repins,
          saves = x.saves,
          save_rate = x.save_rate,
          daily_velocity = x.daily_velocity,
          title = COALESCE(NULLIF(BTRIM(x.title), ''), cgn.title)
        FROM jsonb_to_recordset(${jsonbParam(dbSql, enrichedBatch)}) AS x(
          seed_pin_id text, candidate_pin_id text, repins bigint, saves bigint, save_rate numeric, daily_velocity numeric, title text
        )
        WHERE cgn.seed_pin_id = x.seed_pin_id
          AND cgn.candidate_pin_id = x.candidate_pin_id;
      `;
    }

    console.log(`[+] Successfully enriched ${enrichedBatch.length}/${candidatesNeedingEnrichment.length} candidates with authentic Pinterest repin counts.`);
    return { total: candidatesNeedingEnrichment.length, pidgetsHits, fallbackCalls, enriched: enrichedBatch.length, enrichedRows: enrichedBatch };
  } catch (err) {
    console.warn(`[!] Deep enrichment encountered non-fatal error: ${redactSecrets(err?.message || String(err))}`);
    return { total: 0, pidgetsHits: 0, fallbackCalls: 0, enriched: 0, enrichedRows: [], error: err.message };
  }
}
