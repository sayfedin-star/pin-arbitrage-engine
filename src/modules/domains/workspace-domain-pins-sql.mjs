/**
 * src/modules/domains/workspace-domain-pins-sql.mjs
 *
 * Canonical inverted workspace-admitted pin-ID & external-domain CTE foundation (`< 180 LOC`).
 * Resolves `ws_owned_keywords`, `ws_owned_creators`, and `ws_admitted_pins` across the 5 indexed
 * discovery-only workspace tables FIRST, then joins `universal_master_pins` strictly by PK (`pin_id`)
 * so workspace domain eligibility & dossier checks never scan unowned master catalog rows.
 */

import { assertSafeTableAlias, makeRawSqlFragment as makeRawFragment } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  canonicalExternalDomainSql,
  eligibleExternalDomainSql
} from '../../domain/pin-intelligence-domain.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';

function normalizedAdmittedPinDomainSql(sql, umpAlias = 'ump') {
  const a = assertSafeTableAlias(umpAlias);
  const rawFallback = `COALESCE(NULLIF(BTRIM(${a}.clean_domain), ''), ${a}.domain, '')`;
  const canonFallback = `REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(BTRIM(${rawFallback}, E' \\t\\r\\n\\f')), '^https?://', ''), '[/?#].*$', ''), '^.*@', ''), ':[0-9]*$', ''), '\\.+$', ''), '^www\\.', '')`;
  const expr = `CASE WHEN ${a}.clean_domain IS NOT NULL AND ${a}.clean_domain <> '' AND LEFT(${a}.clean_domain, 4) <> 'www.' AND RIGHT(${a}.clean_domain, 1) <> '.' AND TRANSLATE(${a}.clean_domain, 'abcdefghijklmnopqrstuvwxyz0123456789.-', '') = '' THEN ${a}.clean_domain::text ELSE ${canonFallback} END`;
  return makeRawFragment(sql, expr);
}

/**
 * Emits comma-separated CTE definitions (`ws_owned_keywords`, `ws_owned_creators`, `ws_admitted_pins`)
 * without a leading `WITH`, ready to compose inside any `WITH ...` statement.
 */
export function buildWorkspaceAdmittedPinsCtesSql(sql, wid) {
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const notRemovedSql = creatorNotRemoved404StatusSql(sql, 'cp');
  return sql`
    ws_owned_keywords AS (
      SELECT wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
      UNION
      SELECT kfi.keyword_id
      FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid}
    ),
    ws_owned_creators AS (
      SELECT fci.competitor_id
      FROM folder_competitor_items fci
      WHERE fci.workspace_id = ${wid}
        AND fci.is_active = TRUE
      UNION
      SELECT cp.id AS competitor_id
      FROM workspace_watchlist ww
      JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww.entity_key)
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
        AND ${notPersonalSql}
        AND ${notRemovedSql}
        AND cp.deleted_at IS NULL
    ),
    ws_admitted_pins AS MATERIALIZED (
      SELECT ww_p.entity_key AS pin_id
      FROM workspace_watchlist ww_p
      WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin'
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION
      SELECT ksp.pin_id
      FROM ws_owned_keywords wok
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wok.keyword_id
      WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${wid}
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      )
      UNION
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION
      SELECT wctp.pin_id
      FROM ws_owned_creators woc
      JOIN workspace_creator_tracked_pins wctp
        ON wctp.workspace_id = ${wid} AND wctp.competitor_id = woc.competitor_id
      WHERE wctp.is_active = TRUE
    )`;
}

/**
 * Emits the UNION body resolving all eligible external domains owned by `wid` across:
 * 1. `workspace_watchlist` (`entity_type = 'domain'`)
 * 2. `folder_pinned_domains`
 * 3. `ws_admitted_pins wp JOIN universal_master_pins ump ON ump.pin_id = wp.pin_id` (PK join,
 *    non-repin, non-linkless, live-pin predicate, canonical external host filter).
 */
export function buildWorkspaceOwnedExternalDomainsUnionSql(sql, wid) {
  const canonWwSql = canonicalExternalDomainSql(sql, 'ww.entity_key');
  const canonFpdSql = canonicalExternalDomainSql(sql, 'fpd.domain');
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const normPinDomSql = normalizedAdmittedPinDomainSql(sql, 'ump');
  const eligibleDomSql = eligibleExternalDomainSql(sql, 'ed.domain');

  return sql`
    SELECT ed.domain
    FROM workspace_watchlist ww
    -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing regex evaluation below joins or duplicating canonical domain scalar subqueries.
    CROSS JOIN LATERAL (SELECT (${canonWwSql}) AS domain OFFSET 0) ed
    WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL
      AND ${eligibleDomSql}
    UNION
    SELECT ed.domain
    FROM folder_pinned_domains fpd
    JOIN keyword_folders kf ON kf.id = fpd.folder_id
    -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing regex evaluation below joins or duplicating canonical domain scalar subqueries.
    CROSS JOIN LATERAL (SELECT (${canonFpdSql}) AS domain OFFSET 0) ed
    WHERE kf.workspace_id = ${wid} AND fpd.domain IS NOT NULL
      AND ${eligibleDomSql}
    UNION
    SELECT ed.domain
    FROM ws_admitted_pins wp
    CROSS JOIN LATERAL (
      SELECT (${normPinDomSql}) AS domain
      FROM universal_master_pins ump
      WHERE ump.pin_id = wp.pin_id
        AND COALESCE(ump.is_linkless, FALSE) = FALSE
        AND ${livePinSql}
        AND ump.deleted_at IS NULL
        AND COALESCE(ump.clean_domain, ump.domain, '') <> ''
      -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing regex normalization below DISTINCT aggregation or duplicating scalar subqueries.
      OFFSET 0
    ) ed
    WHERE ${eligibleDomSql}`;
}
