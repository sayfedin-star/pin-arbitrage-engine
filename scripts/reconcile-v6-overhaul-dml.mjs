#!/usr/bin/env node
/**
 * scripts/reconcile-v6-overhaul-dml.mjs
 *
 * Idempotent Zero-DDL, Zero-Cookie Transactional DML & Catalog Hydration Reconciliation (`< 450 LOC`):
 *  Step A (Zero-Cookie Network Hydration unless `--skip-network`):
 *    Hydrates numeric `candidate_graph_nodes` pins missing from `universal_master_pins` or missing
 *    authentic human titles / annotations / creation_method / created_at_pinterest via 50-pin Pidgets +
 *    bounded concurrent PinResource (0 cookies used!).
 *  Step B (Explicit `runInTx` Transactional Zero-DDL DML + Cookie Vault MD5 Parity Guard):
 *    - Preserves all safe catalog reconciliations (AI captions, dest/domain, UMP backfill, SEO dedup,
 *      `cluster_seeds`, `daily_velocity`, duplicate `ocr_text`, `settings_sync_limit`).
 *    - Executes & logs pre/post row counts for all 5 authorized Wave 4 Zero-DDL DML cleanups:
 *      (1) Purge redundant `source_type = 'search'` organic-search clones from `campaign_tracked_pins`;
 *      (2) Purge blank `NULL`-metric rows from `pins_daily_metrics`;
 *      (3) Strip legacy `'seed:'` prefixes + backfill missing active `campaign_pin_graph_seeds`;
 *      (4) Heal `domain_facts` rows marked resolved while missing `domain_created_at`;
 *      (5) Prune dead `(0,0)` / `(1,1)` synced creator tracking entries & unowned orphan profiles
 *          while preserving 100% of pins in `universal_master_pins`, `keyword_serp_positions`,
 *          and `workspace_newborn_pins` and asserting `workspace_settings.pinterest_cookie_enc` MD5 parity.
 *
 * Usage:
 *   node scripts/reconcile-v6-overhaul-dml.mjs [--dry-run] [--skip-network]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqlClient, runInTx } from '../src/db/client.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';
import {
  hydrateGraphCandidatesZeroCookie,
  upsertMasterCatalogNonDestructiveTx,
  purgeAiVisionCaptionsTx,
  cleanRedundantSeoDescriptionsTx
} from './lib/reconcile-v6-hydration.mjs';
import {
  backfillHydratedRecordsToCgnTx,
  backfillAllNumericCgnIntoUmpTx
} from './lib/reconcile-v6-cgn-backfill.mjs';
import {
  captureCookieVaultMd5SnapshotTx,
  assertCookieVaultMd5Parity,
  capturePreservedPinCountsTx,
  assertPreservedPinCounts,
  runWave4CleanupsTx
} from './lib/reconcile-v6-wave4-dml.mjs';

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

export async function runReconciliation(sql, {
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

  return await runInTx(sql, async (tx) => {
    const cookieBefore = await captureCookieVaultMd5SnapshotTx(tx);
    const pinsBefore = await capturePreservedPinCountsTx(tx);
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
      const wave4Dml = await runWave4CleanupsTx(tx, { dryRun: true });
      const cookieAfter = await captureCookieVaultMd5SnapshotTx(tx);
      const pinsAfter = await capturePreservedPinCountsTx(tx);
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
        wave4_dml: wave4Dml,
        cookie_vault_md5_parity: assertCookieVaultMd5Parity(cookieBefore, cookieAfter),
        pin_preservation: assertPreservedPinCounts(pinsBefore, pinsAfter),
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
          wnp_seo_redundant: seoRes.candidates?.wnp_seo_redundant || 0,
          wave4_organic_search_clones: wave4Dml.organic_search_clones.pre_count,
          wave4_null_daily_metrics: wave4Dml.null_daily_metrics.pre_count,
          wave4_legacy_seed_prefixes: wave4Dml.graph_seeds_and_prefixes.pre_legacy_prefix_count,
          wave4_missing_graph_seeds: wave4Dml.graph_seeds_and_prefixes.pre_missing_seeds_count,
          wave4_stale_domain_whois: wave4Dml.stale_domain_whois.pre_count,
          wave4_dead_creator_links: wave4Dml.dead_and_orphan_creators.pre_counts
        }
      };
    }

    const aiRes = await purgeAiVisionCaptionsTx(tx, hydratedById, { dryRun: false });
    const cgnHydratedBackfilled = await backfillHydratedRecordsToCgnTx(tx, hydration.hydrated_records);
    const umpHydratedUpserted = await upsertMasterCatalogNonDestructiveTx(tx, hydration.hydrated_records, { dryRun: false });
    const umpMissingRes = await backfillAllNumericCgnIntoUmpTx(tx, { dryRun: false });
    const seoRes = await cleanRedundantSeoDescriptionsTx(tx, { dryRun: false });
    const wave4Dml = await runWave4CleanupsTx(tx, { dryRun: false });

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

    const cookieAfter = await captureCookieVaultMd5SnapshotTx(tx);
    const cookieParity = assertCookieVaultMd5Parity(cookieBefore, cookieAfter);
    const pinsAfter = await capturePreservedPinCountsTx(tx);
    const pinPreservation = assertPreservedPinCounts(pinsBefore, pinsAfter);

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
      wave4_dml: wave4Dml,
      cookie_vault_md5_parity: cookieParity,
      pin_preservation: pinPreservation,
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
        (seoRes.wnp_seo_cleaned || 0) +
        wave4Dml.total_mutated
    };
  });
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
