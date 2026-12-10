#!/usr/bin/env node
/**
 * scripts/hygiene-pin-formats-and-taxonomy.mjs
 *
 * Idempotent Zero-DDL PostgreSQL 16 Data Hygiene Script (`< 150 LOC`):
 * 1. Repairs `universal_master_pins` rows misclassified with stale `metadata.format = 'IDEA PIN'`
 *    (or stale `idea_pin`/`story_pin` method) despite having an outbound link or external domain.
 * 2. Normalizes legacy `trends_cache` (`cache_kind = 'interest_taxonomy'`) rows where
 *    `search_volume = 0` without `has_explicit_volume = true` back to JSON `null`.
 *
 * Usage:
 *   node scripts/hygiene-pin-formats-and-taxonomy.mjs [--dry-run]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';

function extractCount(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const first = rows[0];
  if (first && typeof first === 'object' && first.cnt !== undefined && first.cnt !== null) {
    const n = Number(first.cnt);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  }
  return rows.length;
}

const PINTEREST_INTERNAL_HOST_RE = '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$';
const HTTP_URL_RE = '^https?://';
const URL_HOST_EXTRACT_RE = '^https?://(?:www\\.)?([^/?#:\\s]+)';
const TRAILING_DOTS_RE = '\\.+$';
const LEADING_WWW_RE = '^www\\.';

function buildMisclassifiedIdeaWhereSql(tx) {
  const extractedHost = tx`REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(SUBSTRING(LOWER(BTRIM(destination_url)) FROM ${URL_HOST_EXTRACT_RE}), ''), ${TRAILING_DOTS_RE}, ''), ${LEADING_WWW_RE}, '')`;
  return tx`
    (
      UPPER(COALESCE(metadata->>'format', '')) = 'IDEA PIN'
      OR LOWER(COALESCE(creation_method, '')) IN ('idea_pin', 'story_pin')
    )
    AND (
      is_linkless = FALSE
      OR (
        BTRIM(COALESCE(clean_domain, '')) <> ''
        AND LOWER(BTRIM(clean_domain)) !~* ${PINTEREST_INTERNAL_HOST_RE}
      )
      OR (
        LOWER(COALESCE(metadata->>'is_go_linkless', 'false')) <> 'true'
        AND BTRIM(COALESCE(destination_url, '')) ~* ${HTTP_URL_RE}
        AND NULLIF(${extractedHost}, '') IS NOT NULL
        AND ${extractedHost} !~* ${PINTEREST_INTERNAL_HOST_RE}
      )
    )
  `;
}

function buildUnverifiedZeroVolumeWhereSql(tx) {
  return tx`
    cache_kind = 'interest_taxonomy'
    AND (
      (payload->>'search_volume') = '0'
      OR (payload->>'internal_search_count') = '0'
    )
    AND LOWER(COALESCE(payload->>'has_explicit_volume', 'false')) <> 'true'
  `;
}

/**
 * Idempotently repairs misclassified outbound `IDEA PIN` rows in `universal_master_pins`
 * and normalizes unverified legacy zero-volume rows in `trends_cache` (`interest_taxonomy`).
 */
export async function runPinFormatAndTaxonomyDataHygiene(sql, { dryRun = false } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('A valid PostgreSQL sql client is required.');
  }

  const execute = async (tx) => {
    const ideaWhereSql = buildMisclassifiedIdeaWhereSql(tx);
    const zeroVolWhereSql = buildUnverifiedZeroVolumeWhereSql(tx);
    if (dryRun) {
      const ideaRows = await tx`
        SELECT COUNT(*)::int AS cnt
        FROM universal_master_pins
        WHERE ${ideaWhereSql};
      `;

      const zeroVolRows = await tx`
        SELECT COUNT(*)::int AS cnt
        FROM trends_cache
        WHERE ${zeroVolWhereSql};
      `;

      return {
        dryRun: true,
        repairedIdeaPinRows: 0,
        candidateIdeaPinRows: extractCount(ideaRows),
        normalizedZeroVolumeRows: 0,
        candidateZeroVolumeRows: extractCount(zeroVolRows)
      };
    }

    const repairedIdeaRes = await tx`
      WITH updated AS (
        UPDATE universal_master_pins
        SET
          metadata = CASE
            WHEN UPPER(COALESCE(metadata->>'format', '')) = 'IDEA PIN'
              THEN jsonb_set(
                COALESCE(metadata, '{}'::jsonb) - 'is_idea_pin',
                '{format}',
                to_jsonb(
                  CASE
                    WHEN is_video = TRUE THEN 'VIDEO PIN'::text
                    WHEN is_product = TRUE THEN 'PRODUCT PIN'::text
                    WHEN is_carousel = TRUE THEN 'CAROUSEL'::text
                    ELSE 'STANDARD IMAGE'::text
                  END
                ),
                true
              )
            ELSE COALESCE(metadata, '{}'::jsonb) - 'is_idea_pin'
          END,
          creation_method = CASE
            WHEN LOWER(COALESCE(creation_method, '')) IN ('idea_pin', 'story_pin')
              THEN CASE WHEN is_video = TRUE THEN 'video' ELSE 'pinterest_platform' END
            ELSE creation_method
          END,
          updated_at = NOW()
        WHERE ${ideaWhereSql}
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const normalizedVolRes = await tx`
      WITH updated AS (
        UPDATE trends_cache
        SET
          payload = payload || CASE
            WHEN (payload->>'internal_search_count') = '0'
              THEN jsonb_build_object('search_volume', NULL, 'internal_search_count', NULL)
            ELSE jsonb_build_object('search_volume', NULL)
          END,
          updated_at = NOW()
        WHERE ${zeroVolWhereSql}
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;

    const repairedIdeaPinRows = extractCount(repairedIdeaRes);
    const normalizedZeroVolumeRows = extractCount(normalizedVolRes);
    return {
      dryRun: false,
      repairedIdeaPinRows,
      candidateIdeaPinRows: repairedIdeaPinRows,
      normalizedZeroVolumeRows,
      candidateZeroVolumeRows: normalizedZeroVolumeRows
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
    console.error('[hygiene-pin-formats-and-taxonomy] DATABASE_URL is required.');
    process.exit(1);
  }
  const sql = createSqlClient(dsn, { max: 2, applicationName: 'pae-hygiene-pin-formats' });
  try {
    const summary = await runPinFormatAndTaxonomyDataHygiene(sql, { dryRun });
    console.log(
      `[hygiene-pin-formats-and-taxonomy] Done (dryRun=${summary.dryRun}): ` +
      `repairedIdeaPinRows=${summary.repairedIdeaPinRows} (candidates=${summary.candidateIdeaPinRows}), ` +
      `normalizedZeroVolumeRows=${summary.normalizedZeroVolumeRows} (candidates=${summary.candidateZeroVolumeRows})`
    );
  } catch (err) {
    console.error('[hygiene-pin-formats-and-taxonomy] Failed:', err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => {});
  }
}
