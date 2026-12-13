/**
 * scripts/lib/cluster-intel-enrichment.mjs
 *
 * Stage 1 (50-pin Pidgets batch) & Stage 2 (bounded PinResource fallback)
 * candidate metric & authentic-title enrichment for `candidate_graph_nodes`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import {
  liveMasterPinPredicateSql,
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import {
  sleep,
  randomJitterMs,
  fetchPinsBatchFromPidgets
} from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { isStage1AnnotationCheckSatisfied } from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  upsertMasterCatalogNonDestructiveTx,
  displaceTombstonedSerpPositionsTx,
  resolveCanonicalDeletedStatus
} from '../../src/modules/pins/catalog-hydration.mjs';
import {
  fetchPinDetails,
  isConfirmedDeletedPinResponse,
  lacksAuthenticHumanTitle,
  buildEnrichedCandidateRecords
} from './cluster-intel-enrichment-helpers.mjs';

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
    : 200;
  const emptyAnnotationRetryEnabled = Boolean(options.emptyAnnotationRetryEnabled ?? true);
  const safeRetryDays = Math.max(1, Math.min(365, Math.round(Number(options.emptyAnnotationRetryDays ?? 7) || 7)));
  const maxPidgetsCandidates = Math.max(50, Math.min(1000, Math.round(Number(options.maxPidgetsCandidates) || 500)));
  const rawWIdx = options.workerIndex ?? options.shardIdx ?? null;
  const rawWTot = options.workerTotal ?? options.shardTotal ?? null;
  const hasCandidateShard = rawWIdx !== null && rawWIdx !== undefined && Number.isInteger(Number(rawWIdx)) && Number(rawWIdx) >= 0 && Number.isInteger(Number(rawWTot)) && Number(rawWTot) > 1;
  const candShardSql = hasCandidateShard
    ? shardModSql(dbSql, 'cgn.candidate_pin_id', Number(rawWIdx), Number(rawWTot))
    : null;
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
          cgn.candidate_pin_id,
          cgn.title,
          cgn.ocr_text,
          cgn.image_url,
          cgn.dominant_color,
          cgn.is_product,
          cgn.is_video,
          cgn.creator_username,
          cgn.domain,
          cgn.destination_url,
          cgn.saves,
          cgn.repins,
          cgn.daily_velocity,
          COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
          CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
          ump.visual_annotations AS ump_visual_annotations,
          ump.creation_method AS ump_creation_method,
          ump.metadata AS ump_metadata
        FROM candidate_graph_nodes cgn
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        WHERE cgn.seed_pin_id = ${seedPinId}
          ${candShardSql ? dbSql`AND ${candShardSql}` : dbSql``}
          AND ${liveMasterPinPredicateSql(dbSql, 'ump')}
          AND (
            cgn.repins IS NULL
            OR cgn.saves IS NULL
            OR COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NULL
            OR COALESCE(BTRIM(ump.creation_method), '') IN ('', 'unhydrated_stub')
            OR (
              jsonb_array_length(COALESCE(ump.visual_annotations, '[]'::jsonb)) = 0
              AND (
                (CASE
                  WHEN (ump.metadata->>'deep_dna_checked_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
                  THEN (ump.metadata->>'deep_dna_checked_at')::timestamptz
                  ELSE NULL
                END) IS NULL
                OR (
                  ${emptyAnnotationRetryEnabled}::boolean = TRUE
                  AND NULLIF(BTRIM(COALESCE(ump.metadata->>'empty_annotation_retried_at', '')), '') IS NULL
                  AND (CASE
                    WHEN (ump.metadata->>'deep_dna_checked_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
                    THEN (ump.metadata->>'deep_dna_checked_at')::timestamptz
                    ELSE NULL
                  END) < NOW() - make_interval(days => ${safeRetryDays}::int)
                )
              )
            )
            OR (
              COALESCE(BTRIM(cgn.destination_url), '') = ''
              AND (
                COALESCE(BTRIM(cgn.domain), '') = ''
                OR LOWER(BTRIM(cgn.domain)) IN ('uploaded by user', 'uploaded-by-user', 'organic')
                OR LOWER(BTRIM(cgn.domain)) ~* '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
              )
            )
          )
        ORDER BY
          cgn.saves DESC NULLS LAST,
          COALESCE(ump.created_at_pinterest, cgn.pin_created_at) DESC NULLS LAST,
          cgn.extracted_at DESC NULLS LAST
        LIMIT ${maxPidgetsCandidates};
      `;
    } else {
      candidatesNeedingEnrichment = candidatesNeedingEnrichment.filter((c) => !isPinTombstoned(c) && !isPinTombstoned(c?.ump_metadata));
    }

    if (candidatesNeedingEnrichment.length === 0) {
      console.log(`[+] All candidate nodes for seed ${seedPinId} already have authentic metrics.`);
      return { total: 0, pidgetsHits: 0, fallbackCalls: 0, enriched: 0, catalogUpserted: 0, archived404: 0, archived404PinIds: [], enrichedRows: [] };
    }

    console.log(`[*] Auto-enriching ${candidatesNeedingEnrichment.length} candidates (Stage 1: 50x Pidgets batch, Stage 2: selective PinResource)...`);

    const enrichedBatch = [];
    const catalogBatch = [];
    const stage1CheckPatches = [];
    const archived404Map = new Map();
    const fallbackCandidates = [];
    let pidgetsHits = 0;

    const recordArchived404 = (pinId, source = null) => {
      const pid = String(pinId || '').trim();
      if (!pid || archived404Map.has(pid)) return;
      archived404Map.set(pid, {
        pin_id: pid,
        meta_patch: buildCanonicalTombstoneMetadata({}, new Date().toISOString(), {
          deletedStatus: resolveCanonicalDeletedStatus(source)
        })
      });
    };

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

    const pushEnriched = (candidate, repinsVal, savesVal, sourceObj = null, { pinResourceChecked = false } = {}) => {
      const { enrichedRow, catalogRow, stage1Patch } = buildEnrichedCandidateRecords({
        seedPinId,
        candidate,
        repinsVal,
        savesVal,
        sourceObj,
        pinResourceChecked
      });
      enrichedBatch.push(enrichedRow);
      catalogBatch.push(catalogRow);
      if (stage1Patch) stage1CheckPatches.push(stage1Patch);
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
      const stage1Satisfied = Boolean(
        candidate.pin_created_at &&
        candidate.ump_creation_method &&
        candidate.ump_creation_method !== 'unhydrated_stub' &&
        isStage1AnnotationCheckSatisfied({
          visualAnnotations: candidate.ump_visual_annotations,
          metadata: candidate.ump_metadata,
          retryEnabled: emptyAnnotationRetryEnabled,
          retryDays: safeRetryDays
        })
      );
      const needsDeep = Boolean(
        options.requireDeepFields === true ||
        options.hydrateMasterCatalog === true ||
        !stage1Satisfied ||
        lacksAuthenticHumanTitle(candidate, p)
      );
      const canQueueFallback = maxFallbackCalls > 0 && fallbackCandidates.length < maxFallbackCalls;
      if (hasValidPidgets && (!needsDeep || !canQueueFallback)) {
        pidgetsHits++;
        pushEnriched(candidate, p.repins ?? candidate.repins, p.saves ?? candidate.saves, p, { pinResourceChecked: false });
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
          if (isConfirmedDeletedPinResponse(pinData)) {
            recordArchived404(candidate.candidate_pin_id, pinData);
            return;
          }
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
            pushEnriched(candidate, mergedSource.repins ?? candidate.repins, mergedSource.saves ?? candidate.saves, mergedSource, {
              pinResourceChecked: pinData?.pin_resource_checked !== false
            });
          } else if (pidgets) {
            pidgetsHits++;
            pushEnriched(candidate, pidgets.repins ?? candidate.repins, pidgets.saves ?? candidate.saves, pidgets, { pinResourceChecked: false });
          }
        } catch (pinErr) {
          if (isConfirmedDeletedPinResponse(null, pinErr)) {
            recordArchived404(candidate.candidate_pin_id, pinErr);
            return;
          }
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
          pin_created_at = COALESCE(x.pin_created_at, cgn.pin_created_at),
          age_days = COALESCE(x.age_days, cgn.age_days),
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
          daily_velocity numeric, pin_created_at timestamptz, age_days numeric,
          destination_url text, domain text, title text
        )
        WHERE cgn.seed_pin_id = x.seed_pin_id
          AND cgn.candidate_pin_id = x.candidate_pin_id;
      `;
      if (catalogBatch.length > 0) {
        catalogUpserted = await upsertMasterCatalogNonDestructiveTx(dbSql, catalogBatch).catch((catErr) => {
          if (isFatalPgSqlError(catErr)) throw catErr;
          console.warn(`[!] Master catalog non-destructive upsert warning: ${redactSecrets(catErr?.message || String(catErr))}`);
          return 0;
        });
      }
      if (stage1CheckPatches.length > 0) {
        const sortedPatches = stage1CheckPatches.slice().sort((a, b) => a.pin_id.localeCompare(b.pin_id));
        await dbSql`
          UPDATE universal_master_pins ump
          SET metadata = COALESCE(ump.metadata, '{}'::jsonb) || x.meta_patch,
              updated_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(dbSql, sortedPatches)}) AS x(pin_id text, meta_patch jsonb)
          WHERE ump.pin_id = x.pin_id
            AND (
              (x.meta_patch ? 'deep_dna_checked_at' AND ump.metadata->>'deep_dna_checked_at' IS DISTINCT FROM x.meta_patch->>'deep_dna_checked_at')
              OR (x.meta_patch ? 'empty_annotation_retried_at' AND ump.metadata->>'empty_annotation_retried_at' IS DISTINCT FROM x.meta_patch->>'empty_annotation_retried_at')
            );
        `.catch((patchErr) => {
          if (isFatalPgSqlError(patchErr)) throw patchErr;
          console.warn(`[!] Stage-1 metadata check-timestamp update warning: ${redactSecrets(patchErr?.message || String(patchErr))}`);
        });
      }
    }

    const archived404Patches = Array.from(archived404Map.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    const archived404PinIds = archived404Patches.map((p) => p.pin_id);
    if (archived404Patches.length > 0 && dbSql) {
      // Rule A (S2-1): Stamp tombstone + clear live velocities ONLY on already-cataloged UMP rows
      // (never mint ghost 0-save is_linkless stubs for uncataloged graph candidates), then prune dead edges.
      await dbSql`
        UPDATE universal_master_pins ump
        SET
          daily_save_velocity = NULL,
          daily_repin_velocity = NULL,
          delta_saves_24h = NULL,
          delta_repins_24h = NULL,
          gains_5d = NULL,
          gains_7d = NULL,
          gains_10d = NULL,
          gains_15d = NULL,
          metadata = (CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata ELSE '{}'::jsonb END)
            || x.meta_patch
            || CASE
                 WHEN jsonb_typeof(ump.metadata) = 'object' AND NULLIF(BTRIM(ump.metadata->>'deleted_at'), '') IS NOT NULL
                   THEN jsonb_build_object('deleted_at', ump.metadata->>'deleted_at')
                 ELSE '{}'::jsonb
               END,
          last_scraped_at = NOW(),
          updated_at = NOW()
        FROM jsonb_to_recordset(${jsonbParam(dbSql, archived404Patches)}) AS x(pin_id text, meta_patch jsonb)
        WHERE ump.pin_id = x.pin_id
          AND x.pin_id ~ '^[0-9]{10,30}$'
          AND jsonb_typeof(COALESCE(x.meta_patch, '{}'::jsonb)) = 'object';
      `.catch((archiveErr) => {
        if (isFatalPgSqlError(archiveErr)) throw archiveErr;
        console.warn(`[!] Stage-2 404 archival metadata update warning: ${redactSecrets(archiveErr?.message || String(archiveErr))}`);
      });

      await displaceTombstonedSerpPositionsTx(dbSql, archived404PinIds).catch((dispErr) => {
        if (isFatalPgSqlError(dispErr)) throw dispErr;
        console.warn(`[!] Stage-2 404 SERP displacement warning: ${redactSecrets(dispErr?.message || String(dispErr))}`);
      });

      await dbSql`
        DELETE FROM candidate_graph_nodes
        WHERE candidate_pin_id = ANY(${archived404PinIds}::text[]);
      `.catch((pruneErr) => {
        if (isFatalPgSqlError(pruneErr)) throw pruneErr;
        console.warn(`[!] Stage-2 404 candidate graph prune warning: ${redactSecrets(pruneErr?.message || String(pruneErr))}`);
      });
    }

    console.log(`[+] Successfully enriched ${enrichedBatch.length}/${candidatesNeedingEnrichment.length} candidates with authentic Pinterest repin counts.`);
    return { total: candidatesNeedingEnrichment.length, pidgetsHits, fallbackCalls, enriched: enrichedBatch.length, catalogUpserted, archived404: archived404Patches.length, archived404PinIds, enrichedRows: enrichedBatch };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const safeErrMsg = redactSecrets(err?.message || String(err));
    console.warn(`[!] Deep enrichment encountered non-fatal error: ${safeErrMsg}`);
    return { total: 0, pidgetsHits: 0, fallbackCalls: 0, enriched: 0, catalogUpserted: 0, archived404: 0, archived404PinIds: [], enrichedRows: [], error: safeErrMsg };
  }
}
