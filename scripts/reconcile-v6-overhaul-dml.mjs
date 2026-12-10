#!/usr/bin/env node
/**
 * scripts/reconcile-v6-overhaul-dml.mjs
 *
 * Idempotent Zero-DDL, Zero-Cookie Transactional DML & Catalog Hydration Reconciliation (`< 380 LOC`):
 *  Step A (Zero-Cookie Network Hydration unless `--skip-network`):
 *    Hydrates numeric `candidate_graph_nodes` pins missing from `universal_master_pins` or missing
 *    authentic human titles / annotations / creation_method / created_at_pinterest via 50-pin Pidgets +
 *    bounded concurrent PinResource (0 cookies used!).
 *  Step B (Idempotent Zero-DDL Transactional DML):
 *    (1) Purges passive "... is/are shown in/on ..." & AI vision captions from `candidate_graph_nodes` & `universal_master_pins`.
 *    (2) Backfills hydrated fields & reconciles clean external domains/destination URLs on `candidate_graph_nodes`.
 *    (3) Non-destructively upserts ALL numeric `candidate_graph_nodes` candidates into `universal_master_pins`
 *        (`first_discovered_pillar = 'related'`; 0 `campaign_tracked_pins` or `workspace_watchlist` inserts).
 *    (4) Cleans redundant/truncated `metadata->>'seo_description'` across `universal_master_pins` & `workspace_newborn_pins`.
 *    (5) Preserves idempotent `cluster_seeds`, `daily_velocity`, duplicate `ocr_text`, and `settings_sync_limit` reconciliations.
 *
 * Usage:
 *   node scripts/reconcile-v6-overhaul-dml.mjs [--dry-run] [--skip-network]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqlClient, jsonbParam } from '../src/db/client.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';
import {
  hydrateGraphCandidatesZeroCookie,
  upsertMasterCatalogNonDestructiveTx,
  purgeAiVisionCaptionsTx,
  cleanRedundantSeoDescriptionsTx
} from './lib/reconcile-v6-hydration.mjs';

const INTERNAL_OR_BLOCKED_HOST_RE =
  '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it|local|internal|lan|home|corp|test|example|invalid|arpa|onion|localhost)$';
const VALID_FQDN_RE = '^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$';
const HTTP_URL_RE = '^https?://';
const URL_HOST_EXTRACT_RE = '^https?://(?:www\\.)?([^/?#:\\s]+)';
const DIRTY_DOMAIN_PREFIX_RE = '^(?:https?://|www\\.)';
const PLACEHOLDER_OR_INTERNAL_DOMAIN_RE =
  '^(?:uploaded[[:space:]_-]+by[[:space:]_-]+user|organic)$|(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$';

function extractCount(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const n = Number(rows[0]?.cnt ?? rows.length);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function buildDestDomainCandidatesCteSql(tx) {
  return tx`
    SELECT
      cgn.id, cgn.destination_url, cgn.domain,
      COALESCE(
        NULLIF(BTRIM(cgn.destination_url), ''),
        CASE WHEN ump.destination_url IS NOT NULL AND BTRIM(ump.destination_url) ~* ${HTTP_URL_RE} THEN BTRIM(ump.destination_url) ELSE NULL END
      ) AS next_dest,
      COALESCE(
        CASE
          WHEN NULLIF(BTRIM(cgn.domain), '') IS NOT NULL
           AND LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(cgn.domain), '^www\\.', '', 'i'), '\\.+$', '')) ~ ${VALID_FQDN_RE}
           AND LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(cgn.domain), '^www\\.', '', 'i'), '\\.+$', '')) !~* ${INTERNAL_OR_BLOCKED_HOST_RE}
          THEN LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(cgn.domain), '^www\\.', '', 'i'), '\\.+$', ''))
          ELSE NULL
        END,
        CASE
          WHEN NULLIF(BTRIM(ump.clean_domain), '') IS NOT NULL
           AND COALESCE(ump.is_linkless, FALSE) = FALSE
           AND LOWER(BTRIM(ump.clean_domain)) !~* ${INTERNAL_OR_BLOCKED_HOST_RE}
          THEN LOWER(BTRIM(ump.clean_domain))
          ELSE NULL
        END,
        NULLIF(CASE WHEN ext.host_from_url ~ ${VALID_FQDN_RE} AND ext.host_from_url !~* ${INTERNAL_OR_BLOCKED_HOST_RE} THEN ext.host_from_url ELSE '' END, '')
      ) AS next_domain,
      (
        cgn.domain IS NOT NULL
        AND (
          BTRIM(cgn.domain) = ''
          OR LOWER(BTRIM(cgn.domain)) ~* ${PLACEHOLDER_OR_INTERNAL_DOMAIN_RE}
        )
      ) AS is_dirty_domain
    FROM candidate_graph_nodes cgn
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
    CROSS JOIN LATERAL (
      SELECT REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(SUBSTRING(LOWER(BTRIM(COALESCE(NULLIF(BTRIM(cgn.destination_url), ''), NULLIF(BTRIM(ump.destination_url), ''), ''))) FROM ${URL_HOST_EXTRACT_RE}), ''), '\\.+$', ''), '^www\\.', '') AS host_from_url
    ) ext
    WHERE NULLIF(BTRIM(COALESCE(cgn.destination_url, '')), '') IS NULL
       OR NULLIF(BTRIM(COALESCE(cgn.domain, '')), '') IS NULL
       OR BTRIM(COALESCE(cgn.domain, '')) ~* ${DIRTY_DOMAIN_PREFIX_RE}
       OR LOWER(BTRIM(COALESCE(cgn.domain, ''))) ~* ${PLACEHOLDER_OR_INTERNAL_DOMAIN_RE}
  `;
}

function buildVelocityExprSql(tx) {
  return tx`ROUND(cgn.saves::numeric / GREATEST(1.0, COALESCE(NULLIF(cgn.age_days, 0), CASE WHEN cgn.pin_created_at IS NOT NULL THEN EXTRACT(EPOCH FROM (NOW() - cgn.pin_created_at)) / 86400.0 ELSE 1.0 END)), 2)`;
}

async function backfillHydratedRecordsToCgnTx(tx, hydratedRecords = []) {
  if (!Array.isArray(hydratedRecords) || hydratedRecords.length === 0) return 0;
  const rows = hydratedRecords.map((r) => {
    const createdMs = r.pin_created_at ? Date.parse(String(r.pin_created_at)) : NaN;
    const ageDays = Number.isFinite(createdMs) && createdMs > 0
      ? Math.max(1, Math.round(((Date.now() - createdMs) / 86_400_000) * 10) / 10)
      : null;
    const dailyVel = (r.saves !== null && r.saves > 0 && ageDays !== null)
      ? Math.min(1000.0, Math.round((r.saves / Math.max(1, ageDays)) * 100) / 100)
      : null;
    return {
      candidate_pin_id: String(r.pin_id),
      title: r.title || null,
      destination_url: r.is_linkless ? null : (r.destination_url || null),
      domain: r.is_linkless ? null : (r.clean_domain || r.domain || null),
      is_linkless: Boolean(r.is_linkless),
      saves: r.saves,
      repins: r.repins,
      pin_created_at: r.pin_created_at || null,
      age_days: ageDays,
      daily_velocity: dailyVel,
      image_url: r.image_url || null,
      creator_username: r.creator_username || null
    };
  }).sort((a, b) => a.candidate_pin_id.localeCompare(b.candidate_pin_id));

  let totalUpdated = 0;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const res = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes cgn
        SET
          title = COALESCE(NULLIF(BTRIM(x.title), ''), cgn.title),
          destination_url = CASE WHEN x.is_linkless THEN NULL ELSE COALESCE(NULLIF(BTRIM(x.destination_url), ''), cgn.destination_url) END,
          domain = CASE WHEN x.is_linkless THEN NULL ELSE COALESCE(NULLIF(BTRIM(x.domain), ''), cgn.domain) END,
          saves = COALESCE(x.saves, cgn.saves),
          repins = COALESCE(x.repins, cgn.repins),
          pin_created_at = COALESCE(NULLIF(BTRIM(x.pin_created_at), '')::timestamptz, cgn.pin_created_at),
          age_days = COALESCE(cgn.age_days, x.age_days),
          daily_velocity = CASE WHEN COALESCE(cgn.daily_velocity, 0) = 0 AND x.daily_velocity IS NOT NULL AND x.daily_velocity > 0 THEN x.daily_velocity ELSE cgn.daily_velocity END,
          image_url = COALESCE(NULLIF(BTRIM(cgn.image_url), ''), x.image_url),
          creator_username = COALESCE(NULLIF(BTRIM(cgn.creator_username), ''), x.creator_username)
        FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
          candidate_pin_id text, title text, destination_url text, domain text, is_linkless boolean,
          saves bigint, repins bigint, pin_created_at text, age_days numeric, daily_velocity numeric,
          image_url text, creator_username text
        )
        WHERE cgn.candidate_pin_id = x.candidate_pin_id
          AND (
            (NULLIF(BTRIM(x.title), '') IS NOT NULL AND cgn.title IS DISTINCT FROM x.title)
            OR (x.is_linkless AND (cgn.destination_url IS NOT NULL OR cgn.domain IS NOT NULL))
            OR (NOT x.is_linkless AND NULLIF(BTRIM(x.destination_url), '') IS NOT NULL AND cgn.destination_url IS DISTINCT FROM x.destination_url)
            OR (NOT x.is_linkless AND NULLIF(BTRIM(x.domain), '') IS NOT NULL AND cgn.domain IS DISTINCT FROM x.domain)
            OR (x.saves IS NOT NULL AND cgn.saves IS DISTINCT FROM x.saves)
            OR (x.repins IS NOT NULL AND cgn.repins IS DISTINCT FROM x.repins)
            OR (NULLIF(BTRIM(x.pin_created_at), '') IS NOT NULL AND cgn.pin_created_at IS NULL)
            OR (cgn.age_days IS NULL AND x.age_days IS NOT NULL)
            OR (COALESCE(cgn.daily_velocity, 0) = 0 AND x.daily_velocity IS NOT NULL AND x.daily_velocity > 0)
            OR (NULLIF(BTRIM(cgn.image_url), '') IS NULL AND NULLIF(BTRIM(x.image_url), '') IS NOT NULL)
            OR (NULLIF(BTRIM(cgn.creator_username), '') IS NULL AND NULLIF(BTRIM(x.creator_username), '') IS NOT NULL)
          )
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    totalUpdated += extractCount(res);
  }
  return totalUpdated;
}

async function backfillAllNumericCgnIntoUmpTx(tx, { dryRun = false } = {}) {
  const missingRows = await tx`
    SELECT DISTINCT ON (cgn.candidate_pin_id)
      cgn.candidate_pin_id AS pin_id,
      cgn.title,
      cgn.saves AS save_count,
      cgn.repins AS repin_count,
      cgn.pin_created_at AS created_at_pinterest,
      cgn.domain AS clean_domain,
      cgn.destination_url,
      cgn.image_url,
      cgn.dominant_color,
      cgn.creator_username,
      cgn.is_video,
      cgn.is_product
    FROM candidate_graph_nodes cgn
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
    WHERE cgn.candidate_pin_id ~ '^[0-9]{10,30}$'
      AND ump.pin_id IS NULL
    ORDER BY cgn.candidate_pin_id ASC, cgn.saves DESC NULLS LAST, cgn.extracted_at DESC NULLS LAST;
  `;
  const list = Array.isArray(missingRows) ? missingRows : [];
  if (dryRun) return { upserted: 0, missing_candidates: list.length };
  const upserted = list.length > 0 ? await upsertMasterCatalogNonDestructiveTx(tx, list, { dryRun: false }) : 0;
  return { upserted, missing_candidates: list.length };
}

async function runReconciliation(sql, {
  dryRun = false,
  skipNetwork = false,
  maxHydratePins = 1000,
  fetchBatchPidgets = undefined,
  fetchPinResource = undefined
} = {}) {
  const hydration = await hydrateGraphCandidatesZeroCookie(sql, {
    dryRun,
    skipNetwork,
    maxPins: maxHydratePins,
    ...(fetchBatchPidgets ? { fetchBatchPidgets } : {}),
    ...(fetchPinResource ? { fetchPinResource } : {})
  });
  const hydratedById = new Map((hydration.hydrated_records || []).map((r) => [String(r.pin_id), r]));

  const execute = async (tx) => {
    const destCte = buildDestDomainCandidatesCteSql(tx);
    const velExpr = buildVelocityExprSql(tx);

    if (dryRun) {
      const [destRows, seedRows, velRows, ocrRows, settingsRows, aiRes, umpMissing, seoRes] = await Promise.all([
        tx`
          WITH candidates AS (${destCte})
          SELECT COUNT(*)::int AS cnt FROM candidates
          WHERE (next_dest IS NOT NULL AND next_dest IS DISTINCT FROM destination_url)
             OR (next_domain IS NOT NULL AND next_domain IS DISTINCT FROM domain)
             OR (is_dirty_domain AND next_domain IS NULL AND domain IS NOT NULL);
        `,
        tx`
          SELECT COUNT(DISTINCT cgn.seed_pin_id)::int AS cnt
          FROM candidate_graph_nodes cgn
          LEFT JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          WHERE NULLIF(BTRIM(cgn.seed_pin_id), '') IS NOT NULL
            AND cs.last_crawled_at IS NULL;
        `,
        tx`
          SELECT COUNT(*)::int AS cnt
          FROM candidate_graph_nodes cgn
          WHERE cgn.saves IS NOT NULL AND cgn.saves > 0
            AND (cgn.age_days IS NOT NULL OR cgn.pin_created_at IS NOT NULL)
            AND COALESCE(cgn.daily_velocity, 0) = 0
            AND (${velExpr}) > 0;
        `,
        tx`
          SELECT COUNT(*)::int AS cnt
          FROM candidate_graph_nodes
          WHERE ocr_text IS NOT NULL AND BTRIM(ocr_text) <> ''
            AND title IS NOT NULL AND LOWER(BTRIM(ocr_text)) = LOWER(BTRIM(title));
        `,
        tx`
          SELECT COUNT(*)::int AS cnt
          FROM workspace_settings
          WHERE extraction_targets IS NOT NULL
            AND extraction_targets->>'taxonomy_interactive_sync_limit' = '500';
        `,
        purgeAiVisionCaptionsTx(tx, hydratedById, { dryRun: true }),
        backfillAllNumericCgnIntoUmpTx(tx, { dryRun: true }),
        cleanRedundantSeoDescriptionsTx(tx, { dryRun: true })
      ]);
      return {
        dry_run: true,
        skip_network: skipNetwork,
        hydration: { skipped: hydration.skipped, scanned: hydration.scanned, pidgets_hits: 0, pin_resource_hits: 0 },
        destination_domain_reconciled: 0,
        cluster_seeds_backfilled: 0,
        daily_velocity_backfilled: 0,
        duplicate_ocr_nulled: 0,
        settings_sync_limit_upgraded: 0,
        cgn_ai_vision_purged: 0,
        ump_ai_vision_purged: 0,
        cgn_hydrated_backfilled: 0,
        ump_catalog_upserted: 0,
        ump_seo_cleaned: 0,
        wnp_seo_cleaned: 0,
        total_mutated: 0,
        candidates: {
          destination_domain: extractCount(destRows),
          cluster_seeds: extractCount(seedRows),
          daily_velocity: extractCount(velRows),
          duplicate_ocr: extractCount(ocrRows),
          settings_sync_limit: extractCount(settingsRows),
          cgn_ai_vision: aiRes.candidates?.cgn_ai_vision || 0,
          ump_ai_vision: aiRes.candidates?.ump_ai_vision || 0,
          ump_missing_from_cgn: umpMissing.missing_candidates || 0,
          ump_seo_redundant: seoRes.candidates?.ump_seo_redundant || 0,
          wnp_seo_redundant: seoRes.candidates?.wnp_seo_redundant || 0
        }
      };
    }

    const aiRes = await purgeAiVisionCaptionsTx(tx, hydratedById, { dryRun: false });
    const cgnHydratedBackfilled = await backfillHydratedRecordsToCgnTx(tx, hydration.hydrated_records);
    const umpHydratedUpserted = await upsertMasterCatalogNonDestructiveTx(tx, hydration.hydrated_records, { dryRun: false });
    const umpMissingRes = await backfillAllNumericCgnIntoUmpTx(tx, { dryRun: false });
    const seoRes = await cleanRedundantSeoDescriptionsTx(tx, { dryRun: false });

    const destRes = await tx`
      WITH candidates AS (${destCte}),
      updated AS (
        UPDATE candidate_graph_nodes cgn
        SET
          destination_url = COALESCE(c.next_dest, cgn.destination_url),
          domain = CASE
            WHEN c.next_domain IS NOT NULL THEN c.next_domain
            WHEN c.is_dirty_domain THEN NULL
            ELSE cgn.domain
          END
        FROM candidates c
        WHERE cgn.id = c.id
          AND (
            (c.next_dest IS NOT NULL AND c.next_dest IS DISTINCT FROM cgn.destination_url)
            OR (c.next_domain IS NOT NULL AND c.next_domain IS DISTINCT FROM cgn.domain)
            OR (c.is_dirty_domain AND c.next_domain IS NULL AND cgn.domain IS NOT NULL)
          )
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const seedRes = await tx`
      WITH seed_agg AS (
        SELECT
          cgn.seed_pin_id AS pin_id,
          COALESCE(MAX(cgn.extracted_at), NOW()) AS last_crawled_at,
          COALESCE(MIN(cgn.extracted_at), NOW()) AS created_at
        FROM candidate_graph_nodes cgn
        WHERE NULLIF(BTRIM(cgn.seed_pin_id), '') IS NOT NULL
        GROUP BY cgn.seed_pin_id
        ORDER BY cgn.seed_pin_id ASC
      ),
      upserted AS (
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at, created_at)
        SELECT sa.pin_id, COALESCE(NULLIF(BTRIM(ump.title), ''), 'Pin ' || sa.pin_id), FALSE, 0, sa.last_crawled_at, sa.created_at
        FROM seed_agg sa
        LEFT JOIN universal_master_pins ump ON ump.pin_id = sa.pin_id
        ORDER BY sa.pin_id ASC
        ON CONFLICT (pin_id) DO UPDATE SET
          last_crawled_at = COALESCE(cluster_seeds.last_crawled_at, EXCLUDED.last_crawled_at)
        WHERE cluster_seeds.last_crawled_at IS NULL
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM upserted;
    `;

    const velRes = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes cgn
        SET daily_velocity = LEAST(1000.0, ${buildVelocityExprSql(tx)})
        WHERE cgn.saves IS NOT NULL
          AND cgn.saves > 0
          AND (cgn.age_days IS NOT NULL OR cgn.pin_created_at IS NOT NULL)
          AND COALESCE(cgn.daily_velocity, 0) = 0
          AND (${velExpr}) > 0
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const ocrRes = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes
        SET ocr_text = NULL
        WHERE ocr_text IS NOT NULL
          AND BTRIM(ocr_text) <> ''
          AND title IS NOT NULL
          AND LOWER(BTRIM(ocr_text)) = LOWER(BTRIM(title))
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const settingsRes = await tx`
      WITH updated AS (
        UPDATE workspace_settings
        SET extraction_targets = jsonb_set(extraction_targets, '{taxonomy_interactive_sync_limit}', to_jsonb(5000), true)
        WHERE extraction_targets IS NOT NULL
          AND extraction_targets->>'taxonomy_interactive_sync_limit' = '500'
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const destinationDomainReconciled = extractCount(destRes);
    const clusterSeedsBackfilled = extractCount(seedRes);
    const dailyVelocityBackfilled = extractCount(velRes);
    const duplicateOcrNulled = extractCount(ocrRes);
    const settingsSyncLimitUpgraded = extractCount(settingsRes);
    const umpCatalogUpserted = umpHydratedUpserted + (umpMissingRes.upserted || 0);
    return {
      dry_run: false,
      skip_network: skipNetwork,
      hydration: {
        skipped: hydration.skipped,
        scanned: hydration.scanned,
        pidgets_hits: hydration.pidgets_hits,
        pin_resource_hits: hydration.pin_resource_hits
      },
      destination_domain_reconciled: destinationDomainReconciled,
      cluster_seeds_backfilled: clusterSeedsBackfilled,
      daily_velocity_backfilled: dailyVelocityBackfilled,
      duplicate_ocr_nulled: duplicateOcrNulled,
      settings_sync_limit_upgraded: settingsSyncLimitUpgraded,
      cgn_ai_vision_purged: aiRes.cgn_ai_vision_purged || 0,
      ump_ai_vision_purged: aiRes.ump_ai_vision_purged || 0,
      cgn_hydrated_backfilled: cgnHydratedBackfilled,
      ump_catalog_upserted: umpCatalogUpserted,
      ump_seo_cleaned: seoRes.ump_seo_cleaned || 0,
      wnp_seo_cleaned: seoRes.wnp_seo_cleaned || 0,
      total_mutated:
        destinationDomainReconciled +
        clusterSeedsBackfilled +
        dailyVelocityBackfilled +
        duplicateOcrNulled +
        settingsSyncLimitUpgraded +
        (aiRes.cgn_ai_vision_purged || 0) +
        (aiRes.ump_ai_vision_purged || 0) +
        cgnHydratedBackfilled +
        umpCatalogUpserted +
        (seoRes.ump_seo_cleaned || 0) +
        (seoRes.wnp_seo_cleaned || 0)
    };
  };

  return typeof sql.begin === 'function' ? await sql.begin(execute) : await execute(sql);
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  loadDotEnvIfPresent();
  const dryRun = process.argv.includes('--dry-run');
  const skipNetwork = process.argv.includes('--skip-network');
  const dsn = process.env.DATABASE_URL || '';
  if (!dsn) {
    console.error('[reconcile-v6-overhaul-dml] DATABASE_URL is required.');
    process.exit(1);
  }
  const sql = createSqlClient(dsn, { max: 2, applicationName: 'pae-reconcile-v6-overhaul-dml' });
  try {
    const summary = await runReconciliation(sql, { dryRun, skipNetwork });
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error('[reconcile-v6-overhaul-dml] Failed:', err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => {});
  }
}
