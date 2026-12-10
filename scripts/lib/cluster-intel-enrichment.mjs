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
import { normalizeCleanDomain } from '../../src/domain/pin-intelligence.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../src/domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl } from '../../src/domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  normalizePinResourceDetails,
  upsertMasterCatalogNonDestructiveTx
} from './reconcile-v6-hydration.mjs';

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
      return normalizePinResourceDetails(formatted);
    }
  } catch (err) {
    console.warn(`[!] fetchPinDetails(${pinId}) warning: ${redactSecrets(err?.message || String(err))}`);
  }
  return null;
}

function lacksAuthenticHumanTitle(candidate, pidgetsPin = null) {
  const titleEval = extractAuthenticPinTitle(
    { pin_id: candidate?.candidate_pin_id, title: pidgetsPin?.title || candidate?.title || '' },
    { allowSlugFallback: false, allowTagFallback: false, decodeEntities: true }
  );
  return !titleEval.title || titleEval.title_tier < 3;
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
          image_url,
          dominant_color,
          is_product,
          is_video,
          creator_username,
          domain,
          destination_url,
          saves,
          repins,
          daily_velocity,
          pin_created_at,
          CASE WHEN pin_created_at IS NOT NULL THEN age_days ELSE NULL END AS age_days
        FROM candidate_graph_nodes
        WHERE seed_pin_id = ${seedPinId}
          AND (
            repins IS NULL
            OR saves IS NULL
            OR (
              COALESCE(BTRIM(destination_url), '') = ''
              AND (
                COALESCE(BTRIM(domain), '') = ''
                OR LOWER(BTRIM(domain)) IN ('uploaded by user', 'uploaded-by-user', 'organic')
                OR LOWER(BTRIM(domain)) ~* '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
              )
            )
          )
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
    const catalogBatch = [];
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
      const hasRepinsVal = repinsVal !== null && repinsVal !== undefined && Number.isFinite(Number(repinsVal));
      const repins = hasRepinsVal
        ? Math.max(0, Math.round(Number(repinsVal)))
        : (candidate.repins !== null && candidate.repins !== undefined && Number.isFinite(Number(candidate.repins))
          ? Math.max(0, Math.round(Number(candidate.repins)))
          : null);
      const currentSaves = (savesVal !== null && savesVal !== undefined && Number.isFinite(Number(savesVal)) && Number(savesVal) >= 0)
        ? Number(savesVal)
        : (candidate.saves !== null && candidate.saves !== undefined && Number.isFinite(Number(candidate.saves)) ? Number(candidate.saves) : null);
      const saveRate = (currentSaves !== null && currentSaves > 0 && repins !== null)
        ? Number(((repins / currentSaves) * 100).toFixed(2))
        : 0.00;
      const resolvedCreatedAt = candidate.pin_created_at || sourceObj?.pin_created_at || null;
      const hasVerifiedAge = !('pin_created_at' in candidate) || Boolean(resolvedCreatedAt);
      let explicitAgeDays = (hasVerifiedAge && candidate.age_days !== null && candidate.age_days !== undefined && Number.isFinite(Number(candidate.age_days)) && Number(candidate.age_days) > 0)
        ? Math.max(1, Number(candidate.age_days))
        : null;
      if (explicitAgeDays === null && resolvedCreatedAt) {
        const createdMs = Date.parse(String(resolvedCreatedAt));
        if (Number.isFinite(createdMs) && createdMs > 0) {
          explicitAgeDays = Math.max(1, (Date.now() - createdMs) / 86_400_000);
        }
      }
      const updatedVelocity = (currentSaves !== null && currentSaves > 0 && explicitAgeDays !== null)
        ? Math.min(1000.0, Number((currentSaves / explicitAgeDays).toFixed(2)) || Number(candidate.daily_velocity || 0))
        : Number(candidate.daily_velocity || 0);
      const healedTitle = resolveEnrichedTitle(candidate, sourceObj);
      const destinationUrl = sanitizeDestinationUrl(sourceObj?.destination_url || sourceObj?.link || candidate.destination_url || '') || '';
      const cleanDomain = normalizeCleanDomain(sourceObj?.clean_domain || sourceObj?.domain || candidate.domain || '', {
        strictFqdn: true,
        excludeInternal: true,
        fallbackUrl: destinationUrl
      }) || '';

      enrichedBatch.push({
        seed_pin_id: String(seedPinId),
        candidate_pin_id: String(candidate.candidate_pin_id),
        repins,
        saves: currentSaves,
        save_rate: saveRate,
        daily_velocity: updatedVelocity,
        destination_url: destinationUrl,
        domain: cleanDomain,
        title: healedTitle
      });
      catalogBatch.push({
        ...(sourceObj && typeof sourceObj === 'object' ? sourceObj : {}),
        pin_id: String(candidate.candidate_pin_id),
        title: healedTitle || (candidate.title && !isAiVisionCaptionTitle(candidate.title) ? candidate.title : null),
        destination_url: destinationUrl || null,
        domain: cleanDomain || null,
        clean_domain: cleanDomain || null,
        save_count: currentSaves,
        repin_count: repins,
        created_at_pinterest: resolvedCreatedAt || null,
        image_url: sourceObj?.image_url || candidate.image_url || null,
        dominant_color: sourceObj?.dominant_color || candidate.dominant_color || '#888888',
        creator_username: sourceObj?.creator_username || candidate.creator_username || null,
        is_product: Boolean(sourceObj?.is_product ?? candidate.is_product),
        is_video: Boolean(sourceObj?.is_video ?? candidate.is_video)
      });
    };

    for (const candidate of candidatesNeedingEnrichment) {
      const cid = String(candidate.candidate_pin_id);
      const p = pidgetsMap.get(cid);
      if (p?.is_transient_error === true) continue;
      const hasValidPidgets = Boolean(
        p && !p.is_missing && (
          (p.repins !== undefined && p.repins !== null) ||
          Boolean(p.destination_url || p.link || p.domain)
        )
      );
      const needsDeep = Boolean(
        options.requireDeepFields === true ||
        options.hydrateMasterCatalog === true ||
        lacksAuthenticHumanTitle(candidate, p)
      );
      const canQueueFallback = maxFallbackCalls > 0 && fallbackCandidates.length < maxFallbackCalls;
      if (hasValidPidgets && (!needsDeep || !canQueueFallback)) {
        pidgetsHits++;
        pushEnriched(candidate, p.repins ?? candidate.repins, p.saves ?? candidate.saves, p);
      } else if (canQueueFallback) {
        fallbackCandidates.push({ candidate, pidgets: hasValidPidgets ? p : null });
      }
    }

    const concurrency = 4;
    let fallbackCalls = 0;

    for (let i = 0; i < fallbackCandidates.length; i += concurrency) {
      if (signal?.aborted) break;
      const chunk = fallbackCandidates.slice(i, i + concurrency);

      await Promise.all(chunk.map(async ({ candidate, pidgets }) => {
        if (signal?.aborted) return;
        try {
          fallbackCalls++;
          const pinData = await fallbackDetailsFn(candidate.candidate_pin_id, baseHeaders, { signal, dispatcher });
          const hasUsefulPinData = Boolean(
            pinData && (
              Boolean(pinData.title) ||
              Boolean(pinData.description) ||
              (pinData.saves !== undefined && pinData.saves !== null) ||
              (pinData.repins !== undefined && pinData.repins !== null) ||
              Boolean(pinData.destination_url || pinData.domain) ||
              (Array.isArray(pinData.annotations) && pinData.annotations.length > 0)
            )
          );
          if (hasUsefulPinData) {
            const mergedSource = pidgets ? { ...pidgets, ...pinData } : pinData;
            pushEnriched(candidate, mergedSource.repins ?? candidate.repins, mergedSource.saves ?? candidate.saves, mergedSource);
          } else if (pidgets) {
            pidgetsHits++;
            pushEnriched(candidate, pidgets.repins ?? candidate.repins, pidgets.saves ?? candidate.saves, pidgets);
          }
        } catch (pinErr) {
          console.warn(`[!] Stage 2 fallback error for candidate ${candidate.candidate_pin_id}: ${redactSecrets(pinErr?.message || String(pinErr))}`);
          if (pidgets) {
            pidgetsHits++;
            pushEnriched(candidate, pidgets.repins ?? candidate.repins, pidgets.saves ?? candidate.saves, pidgets);
          }
        }
      }));

      if (i + concurrency < fallbackCandidates.length && !signal?.aborted) {
        await sleep(randomJitterMs(300, 550));
      }
    }

    let catalogUpserted = 0;
    if (enrichedBatch.length > 0 && dbSql) {
      enrichedBatch.sort((a, b) => String(a.candidate_pin_id).localeCompare(String(b.candidate_pin_id)));
      await dbSql`
        UPDATE candidate_graph_nodes cgn
        SET
          repins = COALESCE(x.repins, cgn.repins),
          saves = COALESCE(x.saves, cgn.saves),
          save_rate = COALESCE(x.save_rate, cgn.save_rate),
          daily_velocity = CASE
            WHEN x.daily_velocity IS NOT NULL AND x.daily_velocity > 0 THEN x.daily_velocity
            ELSE COALESCE(cgn.daily_velocity, 0)
          END,
          destination_url = COALESCE(NULLIF(BTRIM(x.destination_url), ''), cgn.destination_url),
          domain = CASE
            WHEN NULLIF(BTRIM(x.domain), '') IS NOT NULL THEN BTRIM(x.domain)
            WHEN LOWER(BTRIM(COALESCE(cgn.domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
              OR LOWER(BTRIM(COALESCE(cgn.domain, ''))) ~* '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
            THEN NULL
            ELSE cgn.domain
          END,
          title = COALESCE(NULLIF(BTRIM(x.title), ''), cgn.title)
        FROM jsonb_to_recordset(${jsonbParam(dbSql, enrichedBatch)}) AS x(
          seed_pin_id text, candidate_pin_id text, repins bigint, saves bigint, save_rate numeric,
          daily_velocity numeric, destination_url text, domain text, title text
        )
        WHERE cgn.seed_pin_id = x.seed_pin_id
          AND cgn.candidate_pin_id = x.candidate_pin_id;
      `;
      if (catalogBatch.length > 0) {
        catalogUpserted = await upsertMasterCatalogNonDestructiveTx(dbSql, catalogBatch).catch((catErr) => {
          console.warn(`[!] Master catalog non-destructive upsert warning: ${redactSecrets(catErr?.message || String(catErr))}`);
          return 0;
        });
      }
    }

    console.log(`[+] Successfully enriched ${enrichedBatch.length}/${candidatesNeedingEnrichment.length} candidates with authentic Pinterest repin counts.`);
    return { total: candidatesNeedingEnrichment.length, pidgetsHits, fallbackCalls, enriched: enrichedBatch.length, catalogUpserted, enrichedRows: enrichedBatch };
  } catch (err) {
    console.warn(`[!] Deep enrichment encountered non-fatal error: ${redactSecrets(err?.message || String(err))}`);
    return { total: 0, pidgetsHits: 0, fallbackCalls: 0, enriched: 0, enrichedRows: [], error: err.message };
  }
}
