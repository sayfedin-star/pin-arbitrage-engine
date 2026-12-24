/**
 * src/modules/creators/competitors-crud-helpers.mjs
 *
 * Extracted SQL filter/sort/surface builders, domain-enrichment, wire-formatting,
 * and formula-safe CSV row formatting helpers for `competitors-crud.mjs` & creators routes
 * (`<= 310 LOC`, 0 SCCs). Uses `profile_status` / `deleted_at` / `last_pin_at` columns
 * exclusively (Wire Diet 3a: raw `cp.metadata` stripped from list rows).
 */

import { Readable } from 'node:stream';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { resolveCreatorVerifiedDomains } from '../../domain/verified-domain-ownership.mjs';
import { isPinterestClampSentinel, sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { sanitizeCreatorProfileWire } from './competitors-seeds-and-admin.mjs';

const VALID_CREATOR_FILTERS = new Set(['all', 'surges', 'watchlisted']);
const VALID_CREATOR_SURFACES = new Set(['all', 'active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);
const CSV_PURE_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;
const CSV_FORMULA_PREFIX_RE = /^(?:[=+\-@\t\r\n]|[ \t\r\n]+[=+\-@])/;
const CREATORS_CSV_HEADERS = Object.freeze([
  'Creator', 'Total audience', '24h Gain', 'Impressions', '24h Delta',
  'Total Pins', 'Total Boards', 'Last Pin (UTC)', 'Domain'
]);

export const CREATORS_CSV_CHUNK_SIZE = 200;
export const CREATORS_CSV_MAX_ROWS = 10_000;

export function normalizeCreatorFilter(rawFilter) {
  const f = String(rawFilter || 'all').trim().toLowerCase();
  return VALID_CREATOR_FILTERS.has(f) ? f : 'all';
}

export function normalizeCreatorSurfaceFilter(rawSurface) {
  const s = String(rawSurface || 'all').trim().toLowerCase();
  return VALID_CREATOR_SURFACES.has(s) ? s : 'all';
}

export function normalizeCreatorRoleFilter(rawRole) {
  const r = String(rawRole || 'all').trim().toLowerCase();
  return (r === 'origin' || r === 'saved_by') ? r : 'all';
}

export function buildAliveCreatorPredSql(sql, alias = 'cp') {
  const p = alias ? `${alias}.` : '';
  return makeRawFrag(sql, `(
    COALESCE(${p}profile_status, 'active') <> 'personal'
    AND (
      ${p}last_synced_at IS NULL
      OR COALESCE(${p}profile_status, '') = 'removed_404'
      OR (
        (COALESCE(${p}monthly_reach, 0) > 0 OR COALESCE(${p}profile_views, 0) > 0)
        AND NOT (COALESCE(${p}monthly_reach, 0) = 1 AND COALESCE(${p}profile_views, 0) = 1)
      )
    )
  )`);
}

function buildSafeReachDeltaExpr(p) {
  return `CASE
      WHEN ${p}monthly_reach = 10000001
        OR ${p}monthly_reach = 10000000
        OR (COALESCE(${p}monthly_reach, 0) - COALESCE(${p}delta_reach_24h, 0)) IN (10000000, 10000001)
      THEN 0
      ELSE COALESCE(${p}delta_reach_24h, 0)
    END`;
}

export function buildCeilingSafeOrderBySql(sql, alias = 'cp', sort = 'gain_24h_desc') {
  const p = alias ? `${alias}.` : '';
  const safeReachDelta = buildSafeReachDeltaExpr(p);
  const safeViewsDelta = `CASE
      WHEN ${p}profile_views = 10000001
        OR ${p}profile_views = 10000000
        OR (COALESCE(${p}profile_views, 0) - COALESCE(${p}delta_views_24h, 0)) IN (10000000, 10000001)
      THEN 0
      ELSE COALESCE(${p}delta_views_24h, 0)
    END`;
  const normSort = String(sort || 'gain_24h_desc').trim().toLowerCase();
  if (normSort === 'boards_desc' || normSort === 'total_boards_desc') {
    return makeRawFrag(sql, `ORDER BY total_boards DESC NULLS LAST, ${p}monthly_reach DESC NULLS LAST, ${p}total_pins DESC NULLS LAST, ${p}id ASC`);
  }
  if (normSort === 'pins_desc' || normSort === 'total_pins_desc') {
    return makeRawFrag(sql, `ORDER BY ${p}total_pins DESC NULLS LAST, ${p}monthly_reach DESC NULLS LAST, ${p}id ASC`);
  }
  if (normSort === 'audience_desc' || normSort === 'reach_desc') {
    return makeRawFrag(sql, `ORDER BY ${p}monthly_reach DESC NULLS LAST, ${p}total_pins DESC NULLS LAST, ${p}id ASC`);
  }
  if (normSort === 'impressions_desc' || normSort === 'views_desc') {
    return makeRawFrag(sql, `ORDER BY ${p}profile_views DESC NULLS LAST, ${p}monthly_reach DESC NULLS LAST, ${p}id ASC`);
  }
  if (normSort === 'impressions_24h_desc' || normSort === 'delta_views_desc') {
    return makeRawFrag(sql, `ORDER BY ${safeViewsDelta} DESC NULLS LAST, ${p}profile_views DESC NULLS LAST, ${p}id ASC`);
  }
  if (normSort === 'last_pin_desc') {
    return makeRawFrag(sql, `ORDER BY ${p}last_pin_at DESC NULLS LAST, ${p}monthly_reach DESC NULLS LAST, ${p}id ASC`);
  }
  return makeRawFrag(sql, `ORDER BY
    ${safeReachDelta} DESC NULLS LAST,
    ${safeViewsDelta} DESC NULLS LAST,
    ${p}monthly_reach DESC NULLS LAST,
    ${p}id ASC`);
}

export function buildCompetitorFilterWhereSql(sql, { alias = 'cp', filter = 'all', hasWatchlistJoin = true } = {}) {
  const effFilter = normalizeCreatorFilter(filter);
  if (effFilter === 'all') return sql``;
  const p = alias ? `${alias}.` : '';
  if (effFilter === 'surges') {
    return makeRawFrag(sql, `AND (${buildSafeReachDeltaExpr(p)}) > 0`);
  }
  return hasWatchlistJoin ? makeRawFrag(sql, 'AND ww.id IS NOT NULL') : makeRawFrag(sql, 'AND FALSE');
}

export function buildCompetitorSurfaceRoleCtesSql(sql, { wid, fid = null, surface = 'all', role = 'all' } = {}) {
  const effSurface = normalizeCreatorSurfaceFilter(surface);
  const effRole = normalizeCreatorRoleFilter(role);
  if (wid === null || (effSurface === 'all' && effRole === 'all')) {
    return { cteSql: sql``, whereSql: sql`` };
  }
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const folderScopeCteSql = fid === null
    ? sql`ws_surface_folders AS (SELECT id FROM keyword_folders WHERE workspace_id = ${wid}),`
    : sql``;
  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    wid,
    ...(fid !== null ? { fid } : { scopedFoldersCte: 'ws_surface_folders' }),
    surface: effSurface,
    includeRelated: true,
    skipKwResolution: true
  });
  const cteSql = sql`
    ${folderScopeCteSql}
    surface_role_pins AS MATERIALIZED (
      WITH membership_union AS MATERIALIZED (${membershipUnionSql})
      SELECT DISTINCT
        cr_role.clean_username,
        cr_role.is_orig AS is_origin_creator,
        cr_role.is_saved AS is_saved_by_pinner
      FROM membership_union mu
      JOIN universal_master_pins ump ON ump.pin_id = mu.pin_id
      CROSS JOIN LATERAL (
        SELECT
          NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(NULLIF(BTRIM(ump.pinner_username), ''), NULLIF(BTRIM(ump.creator_username), ''), ''), '@', ''))), '') AS saved_h,
          NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.origin_creator_username, ''), '@', ''))), '') AS origin_h,
          NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))), '') AS creator_h
      ) ch
      CROSS JOIN LATERAL (
        SELECT
          role_row.clean_username,
          BOOL_OR(role_row.is_orig) AS is_orig,
          BOOL_OR(role_row.is_saved) AS is_saved
        FROM (
          SELECT ch.saved_h AS clean_username,
                 (ch.origin_h = ch.saved_h OR (ch.origin_h IS NULL AND NOT COALESCE(ump.is_repin, FALSE))) AS is_orig,
                 TRUE AS is_saved
          WHERE ch.saved_h IS NOT NULL
          UNION ALL
          SELECT ch.origin_h AS clean_username,
                 TRUE AS is_orig,
                 (ch.origin_h = ch.saved_h) AS is_saved
          WHERE ch.origin_h IS NOT NULL AND ch.origin_h <> COALESCE(ch.saved_h, '')
          UNION ALL
          SELECT ch.creator_h AS clean_username,
                 (ch.origin_h IS NULL AND NOT COALESCE(ump.is_repin, FALSE)) AS is_orig,
                 TRUE AS is_saved
          WHERE ch.creator_h IS NOT NULL
            AND ch.creator_h <> COALESCE(ch.saved_h, '')
            AND ch.creator_h <> COALESCE(ch.origin_h, '')
        ) role_row
        GROUP BY role_row.clean_username
      ) cr_role
      WHERE ${liveUmpSql}
        AND cr_role.clean_username IS NOT NULL AND cr_role.clean_username <> ''
    ),
    surface_role_creators AS MATERIALIZED (
      SELECT clean_username
      FROM surface_role_pins
      GROUP BY clean_username
      HAVING (${effRole} = 'all'
        OR (${effRole} = 'origin' AND BOOL_OR(is_origin_creator))
        OR (${effRole} = 'saved_by' AND BOOL_OR(is_saved_by_pinner)))
    ),`;
  return {
    cteSql,
    whereSql: sql`AND cp.username IN (SELECT clean_username FROM surface_role_creators)`
  };
}

function sanitizeCreatorCsvCell(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? `"${String(val)}"` : '""';
  }
  let str = String(val == null ? '' : val).replace(/[\r\n]+/g, ' ');
  if (CSV_PURE_NUMERIC_RE.test(str)) {
    return `"${str}"`;
  }
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

const CREATORS_CSV_HEADER_LINE = CREATORS_CSV_HEADERS.map(sanitizeCreatorCsvCell).join(',');

function formatCsvUtcDateTime(raw) {
  if (!raw || typeof raw === 'boolean') return '\u2014';
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(d.getTime())) return '\u2014';
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm} UTC`;
}

function extractCreatorCsvDomain(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.primary_verified_domain || row.website_domain || row.bio_domain || row.domain || row.website_url || '';
  return normalizeExternalDomain(String(raw || '')) || '';
}

function formatCreatorCsvLine(c) {
  const row = (c && typeof c === 'object') ? c : {};
  const cleanUser = String(row.username || '').replace(/^@+/, '').trim();
  const cells = [
    cleanUser ? `@${cleanUser}` : '',
    row.monthly_reach ?? 0,
    row.delta_reach_24h ?? row.delta_24h ?? '',
    row.profile_views ?? 0,
    row.delta_views_24h ?? '',
    row.total_pins != null ? row.total_pins : '\u2014',
    row.total_boards != null ? row.total_boards : '\u2014',
    formatCsvUtcDateTime(row.last_pin_at),
    extractCreatorCsvDomain(row)
  ];
  return cells.map(sanitizeCreatorCsvCell).join(',');
}

export function buildCreatorsCsvFilename({ folderId = null, now = new Date() } = {}) {
  const datePart = (now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()).toISOString().slice(0, 10);
  const fid = Number(folderId);
  if (Number.isInteger(fid) && fid > 0) return `campaign_${fid}_creators_${datePart}.csv`;
  return `creators_radar_${datePart}.csv`;
}

export function createCreatorsCsvReadable({
  firstRows = [],
  firstHasMore = false,
  fetchChunk,
  chunkSize = CREATORS_CSV_CHUNK_SIZE,
  maxRows = CREATORS_CSV_MAX_ROWS,
  isAborted = () => false
} = {}) {
  async function* generateChunks() {
    yield `${CREATORS_CSV_HEADER_LINE}\n`;
    if (firstRows.length > 0) yield `${firstRows.map(formatCreatorCsvLine).join('\n')}\n`;
    let exported = firstRows.length;
    let sqlOffset = Math.min(chunkSize, maxRows);
    let more = Boolean(firstHasMore) && exported > 0 && exported < maxRows;
    while (more && exported < maxRows && !isAborted()) {
      const lim = Math.min(chunkSize, maxRows - exported);
      const batch = await fetchChunk(sqlOffset, lim);
      const rows = Array.isArray(batch?.rows) ? batch.rows.slice(0, lim) : [];
      if (rows.length === 0) break;
      yield `${rows.map(formatCreatorCsvLine).join('\n')}\n`;
      exported += rows.length;
      sqlOffset += lim;
      more = Boolean(batch?.hasMore) && exported < maxRows;
    }
  }
  return Readable.from(generateChunks());
}

function suppressCreatorCeilingDelta(metricVal, deltaVal) {
  return sanitizeStoredCeilingDelta(metricVal, deltaVal);
}

function toIsoOrNull(raw) {
  if (raw == null || raw === '' || typeof raw === 'boolean') return null;
  const d = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export async function enrichAndFormatCompetitorRows(sql, rows, wid) {
  let wsByCreatorDomains = {};
  if (wid !== null) {
    const [ownerCache] = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(wid)} AND expires_at > NOW()
      LIMIT 1;
    `;
    const rawPay = ownerCache?.payload;
    const parsedPay = (rawPay && typeof rawPay === 'object' && !Array.isArray(rawPay)) ? rawPay : null;
    if (parsedPay?.by_creator && typeof parsedPay.by_creator === 'object') wsByCreatorDomains = parsedPay.by_creator;
  }

  const cleanedRows = rows.map((p) => {
    const clean = sanitizeCreatorProfileWire(p);
    const meta = (clean.metadata && typeof clean.metadata === 'object' && !Array.isArray(clean.metadata)) ? clean.metadata : {};
    const unameLower = String(p.username || '').trim().toLowerCase();
    const vd = resolveCreatorVerifiedDomains({
      username: unameLower,
      websiteUrl: clean.website_url || '',
      domainVerified: meta.domain_verified === true,
      isVerifiedMerchant: meta.is_verified_merchant === true,
      pinClaimedDomains: Array.isArray(wsByCreatorDomains[unameLower]) ? wsByCreatorDomains[unameLower] : []
    });
    const normDom = vd.primaryVerifiedDomain || vd.bioDomain || normalizeExternalDomain(clean.website_url || '') || null;
    return { p, clean, vd, normDom };
  });

  const candidateDomains = wid !== null
    ? Array.from(new Set(cleanedRows.map((x) => x.normDom).filter(Boolean)))
    : [];
  const dossierDomainSet = (wid !== null && candidateDomains.length > 0)
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();

  return cleanedRows.map(({ p, clean, vd, normDom }) => {
    const mReach = Number(p.monthly_reach || 0);
    const pViews = Number(p.profile_views || 0);
    const isWatchlisted = Boolean(p.is_watchlisted);
    const profStatus = String(p.profile_status || '').trim().toLowerCase();
    const isRemoved404 = profStatus === 'removed_404' || p.deleted_at != null;
    const rawCamps = Array.isArray(p.campaigns) ? p.campaigns : [];
    const campaigns = rawCamps
      .filter((c) => c && Number.isInteger(Number(c.folder_id)) && Number(c.folder_id) > 0)
      .map((c) => ({
        folder_id: Number(c.folder_id),
        name: decodeHtmlEntities(String(c.name || '')),
        tracking_mode: c.tracking_mode || 'metrics_only',
        source: c.source || 'manual'
      }));

    const row = {
      ...clean,
      competitor_id: Number(p.id),
      handle: `@${p.username}`,
      campaigns,
      verified_domain: vd.verifiedDomains.length > 0,
      verified_domains: vd.verifiedDomains,
      primary_verified_domain: vd.primaryVerifiedDomain,
      bio_domain: vd.bioDomain,
      is_bio_domain_verified: vd.isBioDomainVerified,
      is_bio_shared_host: vd.isBioSharedHost,
      is_verified_merchant: vd.isVerifiedMerchant,
      has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
      profile_status: isRemoved404 ? 'removed_404' : (profStatus === 'personal' ? 'personal' : 'active'),
      is_personal_account: profStatus === 'personal',
      is_removed_404: isRemoved404,
      has_creator_studio: Boolean(!isRemoved404 && profStatus !== 'personal'),
      removed_at: toIsoOrNull(p.deleted_at),
      last_pin_at: toIsoOrNull(p.last_pin_at),
      at_reach_cap: isPinterestClampSentinel(mReach),
      at_views_cap: isPinterestClampSentinel(pViews),
      has_full_sweep: Boolean(p.has_full_sweep ?? (p.tracking_mode === 'full_sweep')),
      is_watchlisted: isWatchlisted,
      watchlist_id: p.watchlist_id != null ? Number(p.watchlist_id) : null,
      watchlist_sweep_mode: p.watchlist_sweep_mode || null,
      watchlist_is_paused: Boolean(p.watchlist_is_paused),
      discovery_source: p.discovery_source || (isWatchlisted ? 'watchlist' : 'manual'),
      monthly_reach: mReach,
      delta_reach_24h: suppressCreatorCeilingDelta(mReach, p.delta_reach_24h),
      reach_delta_7d: suppressCreatorCeilingDelta(mReach, p.reach_delta_7d),
      profile_views: pViews,
      delta_views_24h: suppressCreatorCeilingDelta(pViews, p.delta_views_24h),
      views_delta_7d: suppressCreatorCeilingDelta(pViews, p.views_delta_7d),
      total_pins: Number(p.total_pins || 0),
      delta_pins_24h: Number(p.delta_pins_24h || 0),
      pins_delta_7d: Number(p.pins_delta_7d || 0),
      total_boards: Number(p.total_boards || 0),
      delta_boards_24h: Number(p.delta_boards_24h || 0),
      boards_delta_7d: Number(p.boards_delta_7d || 0),
      follower_count: Number(p.follower_count || 0)
    };
    delete row.metadata;
    delete row._total_count;
    return row;
  });
}
