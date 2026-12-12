/**
 * src/modules/domains/rollup-domain-norm-sql.mjs
 *
 * Pure Layer-L3 Domain Normalization, Parameterized SQL Fragment Composer (`sqlFrag`,
 * `execComposedSql`), Workspace Delta Metric Builder, and Pure-C URL Slug SQL Builders
 * (`< 210 LOC`, 0 SCCs) extracted from `rollup-workspace-scope.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs';
import {
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from './domain-constants.mjs';
import { buildNotDismissedInFolderSql } from '../newborn/provenance-sql-helpers.mjs';

const SQL_FRAG_SYMBOL = Symbol('pae.sqlFrag');
const SQL_JSONB_WRAPPER_SYMBOL = Symbol('pae.sqlJsonbParam');

/**
 * Pure parameterized SQL fragment container tagged with `SQL_FRAG_SYMBOL` that flattens cleanly into
 * a single `TemplateStringsArray` + bound `values` call on both `postgres.js` and unit-test SQL mocks.
 */
export function sqlFrag(strings, ...values) {
  return Object.freeze({
    [SQL_FRAG_SYMBOL]: true,
    strings: Object.freeze(Array.from(strings)),
    values: Object.freeze(values)
  });
}

export function execComposedSql(sql, strings, ...values) {
  const outStrings = [''];
  const outValues = [];
  const appendPart = (strs, vals) => {
    outStrings[outStrings.length - 1] += strs[0];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && v[SQL_FRAG_SYMBOL] === true) {
        appendPart(v.strings, v.values);
        outStrings[outStrings.length - 1] += strs[i + 1];
      } else if (v && typeof v === 'object' && v[SQL_JSONB_WRAPPER_SYMBOL] === true) {
        outValues.push(jsonbParam(sql, v.value));
        outStrings.push(strs[i + 1]);
      } else {
        outValues.push(v);
        outStrings.push(strs[i + 1]);
      }
    }
  };
  appendPart(strings, values);
  const tpl = Object.freeze(Object.assign(outStrings, { raw: [...outStrings] }));
  return sql(tpl, ...outValues);
}

export const fragSqlAdapter = Object.assign(
  (strings, ...values) => sqlFrag(strings, ...values),
  {
    unsafe: (text) => sqlFrag([String(text)]),
    json: (value) => Object.freeze({ [SQL_JSONB_WRAPPER_SYMBOL]: true, value })
  }
);

/**
 * Emits a `sqlFrag`-tagged folder-dismissed newborn exclusion predicate wrapping
 * `buildNotDismissedInFolderSql` with live `jsonbParam(sql, ...)` binding on execution.
 */
export function buildNotDismissedInFolderFrag(fid, wnpAlias = 'wnp') {
  return buildNotDismissedInFolderSql(fragSqlAdapter, fid, wnpAlias);
}

/**
 * Normalizes domain type filter (`'all' | 'external' | 'linkless'`).
 */
export function normalizeDomainType(rawValue) {
  const clean = String(rawValue || 'all').trim().toLowerCase();
  if (clean === 'external' || clean === 'linkless') return clean;
  return 'all';
}

/**
 * Builds a workspace-anchored rolling delta/gain SQL expression (`gains_5d..15d`).
 */
export function buildWorkspaceDeltaMetricExprSql(anchorExpr, rawColFrag, minDays = 1) {
  const safeMinDays = Math.max(1, Math.round(Number(minDays) || 1));
  return sqlFrag`
    CASE
      WHEN ${anchorExpr} IS NOT NULL
        AND ((NOW() AT TIME ZONE 'UTC')::date - ((${anchorExpr}) AT TIME ZONE 'UTC')::date) < ${safeMinDays}::int THEN NULL::bigint
      WHEN COALESCE(ump.save_count, 0) >= 10000001
        OR (ump.save_count IS NOT NULL AND ${rawColFrag} IS NOT NULL AND (ump.save_count - COALESCE(${rawColFrag}, 0)) >= 10000001)
        THEN 0::bigint
      WHEN ${anchorExpr} IS NOT NULL
        AND (
          ump.first_discovered_at IS NULL
          OR ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date
        ) THEN (
          SELECT CASE
            WHEN lat.cur_date IS NULL OR base.base_date IS NULL THEN NULL::bigint
            WHEN lat.cur_saves >= 10000001 OR base.base_saves >= 10000001 THEN 0::bigint
            WHEN (base.base_saves = 0 AND COALESCE(base.base_is_hydrated, FALSE) = FALSE)
              OR (base.base_saves = 0 AND lat.cur_saves >= 100)
              THEN 0::bigint
            ELSE GREATEST(0::bigint, (lat.cur_saves - base.base_saves)::bigint)
          END
          FROM (
            SELECT pdm_c.recorded_date AS cur_date, pdm_c.save_count AS cur_saves
            FROM pins_daily_metrics pdm_c
            WHERE pdm_c.pin_id = ump.pin_id
              AND pdm_c.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_c.save_count IS NOT NULL
            ORDER BY pdm_c.recorded_date DESC
            LIMIT 1
          ) lat
          LEFT JOIN LATERAL (
            SELECT pdm_b.recorded_date AS base_date, pdm_b.save_count AS base_saves, pdm_b.is_hydrated AS base_is_hydrated
            FROM pins_daily_metrics pdm_b
            WHERE pdm_b.pin_id = ump.pin_id
              AND pdm_b.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_b.recorded_date <= (lat.cur_date - ${safeMinDays}::int)
              AND pdm_b.save_count IS NOT NULL
            ORDER BY pdm_b.recorded_date DESC
            LIMIT 1
          ) base ON TRUE
        )
      ELSE ${rawColFrag}::bigint
    END
  `;
}

/**
 * Fast-path canonical external domain SQL expression avoiding full regex normalization
 * when the column already matches a clean lowercase non-`www.` dotted FQDN.
 */
export function buildFastCanonicalDomainSqlExpr(colExpr = 'd.raw_clean_domain') {
  const col = assertSafeSqlColumn(colExpr);
  const fullCanon = canonicalExternalDomainSqlExpr(col);
  return `CASE WHEN ${col} IS NOT NULL AND ${col} <> '' AND LEFT(${col}, 4) <> 'www.' AND ${col} ~ '^[a-z0-9-]+(\\.[a-z0-9-]+)+$' THEN ${col}::text ELSE ${fullCanon} END`;
}

/**
 * Delegates to canonical external FQDN + IDN punycode eligibility predicate.
 */
export function buildEligibleRollupDomainSqlExpr(colExpr = 'ed.domain') {
  return eligibleExternalDomainWhereSql(colExpr);
}

/**
 * Pure-C `SPLIT_PART`/`SUBSTRING` scheme & query/fragment stripper for destination URLs
 * (zero regex calls; pairs with `buildPureUrlSlugFromNoSchemeSqlExpr`).
 */
export function buildUrlNoSchemeSqlExpr(colExpr = 'ump.destination_url') {
  const col = assertSafeSqlColumn(colExpr);
  const clean = `SPLIT_PART(SPLIT_PART(LOWER(BTRIM(COALESCE(${col}, ''))), '?', 1), '#', 1)`;
  return `CASE WHEN LEFT(${clean}, 8) = 'https://' THEN SUBSTRING(${clean} FROM 9) WHEN LEFT(${clean}, 7) = 'http://' THEN SUBSTRING(${clean} FROM 8) ELSE ${clean} END`;
}

/**
 * Pure-C path extractor (`SPLIT_PART`/`STRPOS`/`SUBSTRING`/`RTRIM`) producing 100%
 * identical normalized `url_slug` output to the legacy 3-regex pipeline.
 */
export function buildPureUrlSlugFromNoSchemeSqlExpr(colExpr = 'su.url_no_scheme') {
  const col = assertSafeSqlColumn(colExpr);
  return `COALESCE(NULLIF(RTRIM(CASE WHEN STRPOS(${col}, '/') > 0 THEN SUBSTRING(${col} FROM STRPOS(${col}, '/')) ELSE '' END, '/'), ''), '/')`;
}
