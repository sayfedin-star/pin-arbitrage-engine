#!/usr/bin/env node
/**
 * scripts/reconcile-v6-overhaul-dml.mjs
 *
 * Idempotent Zero-DDL Transactional DML Reconciliation Script (< 260 LOC):
 *  (a) Reconciles recoverable `destination_url` & clean external `domain` on `candidate_graph_nodes`
 *      from `universal_master_pins` and raw `cgn.destination_url`.
 *  (b) Backfills `cluster_seeds` from `candidate_graph_nodes` so every crawled seed has
 *      `last_crawled_at IS NOT NULL`.
 *  (c) Backfills `candidate_graph_nodes.daily_velocity` where `saves > 0`,
 *      `(age_days IS NOT NULL OR pin_created_at IS NOT NULL)`, and `COALESCE(daily_velocity, 0) = 0`.
 *  (d) Nulls verbatim duplicate `candidate_graph_nodes.ocr_text` where
 *      `LOWER(BTRIM(ocr_text)) = LOWER(BTRIM(title))`.
 *
 * Usage:
 *   node scripts/reconcile-v6-overhaul-dml.mjs [--dry-run]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';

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

async function runReconciliation(sql, { dryRun = false } = {}) {
  const execute = async (tx) => {
    const destCte = buildDestDomainCandidatesCteSql(tx);
    const velExpr = buildVelocityExprSql(tx);

    if (dryRun) {
      const [destRows, seedRows, velRows, ocrRows, settingsRows] = await Promise.all([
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
        `
      ]);
      return {
        dry_run: true,
        destination_domain_reconciled: 0,
        cluster_seeds_backfilled: 0,
        daily_velocity_backfilled: 0,
        duplicate_ocr_nulled: 0,
        settings_sync_limit_upgraded: 0,
        total_mutated: 0,
        candidates: {
          destination_domain: extractCount(destRows),
          cluster_seeds: extractCount(seedRows),
          daily_velocity: extractCount(velRows),
          duplicate_ocr: extractCount(ocrRows),
          settings_sync_limit: extractCount(settingsRows)
        }
      };
    }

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
    return {
      dry_run: false,
      destination_domain_reconciled: destinationDomainReconciled,
      cluster_seeds_backfilled: clusterSeedsBackfilled,
      daily_velocity_backfilled: dailyVelocityBackfilled,
      duplicate_ocr_nulled: duplicateOcrNulled,
      settings_sync_limit_upgraded: settingsSyncLimitUpgraded,
      total_mutated: destinationDomainReconciled + clusterSeedsBackfilled + dailyVelocityBackfilled + duplicateOcrNulled + settingsSyncLimitUpgraded
    };
  };

  return typeof sql.begin === 'function' ? await sql.begin(execute) : await execute(sql);
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  loadDotEnvIfPresent();
  const dryRun = process.argv.includes('--dry-run');
  const dsn = process.env.DATABASE_URL || '';
  if (!dsn) {
    console.error('[reconcile-v6-overhaul-dml] DATABASE_URL is required.');
    process.exit(1);
  }
  const sql = createSqlClient(dsn, { max: 2, applicationName: 'pae-reconcile-v6-overhaul-dml' });
  try {
    const summary = await runReconciliation(sql, { dryRun });
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error('[reconcile-v6-overhaul-dml] Failed:', err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => {});
  }
}
