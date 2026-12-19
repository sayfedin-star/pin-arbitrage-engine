/**
 * src/modules/keywords/taxonomy-knowledge-ssot.mjs
 *
 * Global keyword-knowledge SSOT (pure L2 leaf, `<= 280 NL`): read-through over
 * `public.pinterest_interest_taxonomy` + the global `public.tracked_keywords` dictionary,
 * write-through after definitive live Pinterest outcomes, and intake-tx reads of the
 * workspace-scoped `public.newborn_cluster_keywords` table. Imports ONLY src/db, src/domain, src/utils.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseJsonArray as toJsonArray, parseJsonObject, toTimestampMs } from '../../utils.mjs';

const DAY_MS = 86_400_000;
const INTEREST_ID_RE = /^[1-9]\d{0,29}$/;
const IDEA_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]{2,8}\/ideas\//i;

const normalizeTerm = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 255);
const normalizeCountry = (raw) => { const cc = String(raw || '').trim().toUpperCase(); return /^[A-Z]{2}$/.test(cc) ? cc : 'US'; };
const toPositiveInt = (raw) => { const n = Number(raw); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const toInterestId = (raw) => { const id = String(raw ?? '').trim().replace(/^0+(?=\d)/, ''); return INTEREST_ID_RE.test(id) ? id : null; };
const toFiniteOrNull = (raw) => (raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw));
const toVolume = (raw, hasExplicit = true) => { const n = toFiniteOrNull(raw); if (n === null || n < 0) return null; const r = Math.round(n); return r === 0 && hasExplicit === false ? null : r; };
const toDateOnly = (raw) => {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString().slice(0, 10) : null;
  const s = String(raw).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

function buildIdeaUrl(rawUrl, slug, interestId) {
  const clean = sanitizeHttpUrl(String(rawUrl || ''), { pinterestBase: true });
  if (clean && IDEA_URL_RE.test(clean)) return clean.endsWith('/') ? clean : `${clean}/`;
  if (!slug || !interestId) return null;
  return `https://www.pinterest.com/ideas/${encodeURIComponent(slug)}/${interestId}/`;
}

/** Canonical `tracked_keywords.seo_breadcrumbs` chain `[{ name, url, id }]`; `[]` for self-only crumbs. */
function buildBreadcrumbChain(rawLinks, rawNames, keyword) {
  const links = normalizeTaxonomyBreadcrumbLinks(toJsonArray(rawLinks), toJsonArray(rawNames));
  const kwSlug = slugifyInterestTerm(keyword || '');
  if (links.length === 0 || (links.length === 1 && kwSlug && slugifyInterestTerm(links[0].name) === kwSlug)) return [];
  return links.map((l) => ({ name: l.name, url: l.url || '', id: l.id || null }));
}

function isRecent(ts, refreshDays, nowMs) {
  const ms = toTimestampMs(ts);
  return Number.isFinite(ms) && (refreshDays === 0 || (nowMs - ms) < refreshDays * DAY_MS);
}

/**
 * Read-through: batch-reads global knowledge for keyword strings from
 * `pinterest_interest_taxonomy` (PK `(country, slug)`) and `tracked_keywords` (global dictionary).
 * Terms with no knowledge in either table are ABSENT from the returned map.
 *
 * @param {Function} sql - postgres.js tag (or `tx`)
 * @param {string[]} terms
 * @param {{ country?: string, refreshDays?: number }} [options]
 * @returns {Promise<Map<string, {
 *   keyword: string, slug: string, mapped: boolean, interest_id: string|null,
 *   search_volume: number|null, seo_breadcrumbs: Array<{name: string, url: string, id: string|null}>,
 *   canonical_url: string|null, taxonomy_checked_at: Date|string|null, fresh: boolean
 * }>>} keyed by normalized keyword (lower/trim). `fresh` = non-expired definitive knowledge
 *   newer than `refreshDays` (default 7; `0` = manual cadence, any non-expired knowledge is fresh).
 */
export async function hydrateTermsFromGlobalKnowledge(sql, terms, { country = 'US', refreshDays = 7 } = {}) {
  const out = new Map();
  if (typeof sql !== 'function' || !Array.isArray(terms) || terms.length === 0) return out;
  const pairs = new Map();
  for (const raw of terms) {
    const term = normalizeTerm(raw);
    const slug = term ? slugifyInterestTerm(term).slice(0, 255) : '';
    if (term && slug && !pairs.has(term)) pairs.set(term, slug);
  }
  if (pairs.size === 0) return out;
  const cc = normalizeCountry(country);
  const days = Number.isFinite(Number(refreshDays)) && Number(refreshDays) >= 0 ? Number(refreshDays) : 7;
  const termList = Array.from(pairs.keys()).sort();
  const slugList = termList.map((t) => pairs.get(t));
  let rows;
  try {
    rows = await sql`
      SELECT i.term, i.slug,
             pit.mapped, pit.interest_id AS pit_interest_id, pit.canonical_url,
             pit.search_volume AS pit_search_volume, pit.has_explicit_volume,
             pit.breadcrumbs, pit.expires_at, pit.updated_at AS pit_updated_at,
             tk.interest_id AS tk_interest_id, tk.search_volume AS tk_search_volume,
             tk.seo_breadcrumbs AS tk_seo_breadcrumbs, tk.taxonomy_checked_at
      FROM UNNEST(${termList}::text[], ${slugList}::text[]) AS i(term, slug)
      LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = i.slug
      LEFT JOIN LATERAL (
        SELECT t.interest_id, t.search_volume, t.seo_breadcrumbs, t.taxonomy_checked_at
        FROM tracked_keywords t WHERE LOWER(t.keyword) = i.term
        ORDER BY (t.interest_id IS NOT NULL) DESC, t.taxonomy_checked_at DESC NULLS LAST, t.id ASC LIMIT 1
      ) tk ON TRUE
      WHERE pit.slug IS NOT NULL OR tk.taxonomy_checked_at IS NOT NULL OR tk.interest_id IS NOT NULL;
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[taxonomy-knowledge] read-through failed (${cc}):`, String(err?.message || err).slice(0, 200));
    return out;
  }
  const nowMs = Date.now();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const term = normalizeTerm(row?.term);
    if (!term) continue;
    const slug = String(row.slug || pairs.get(term) || '');
    const hasPit = row.mapped === true || row.mapped === false;
    const pitId = row.mapped === true ? toInterestId(row.pit_interest_id) : null;
    const tkId = toInterestId(row.tk_interest_id);
    const mapped = hasPit ? Boolean(row.mapped === true && pitId) : Boolean(tkId);
    const interestId = hasPit ? (mapped ? pitId : null) : tkId;
    const pitChain = mapped && hasPit ? buildBreadcrumbChain(row.breadcrumbs, [], term) : [];
    const tkChain = mapped ? toJsonArray(row.tk_seo_breadcrumbs) : [];
    const pitVol = mapped && hasPit ? toVolume(row.pit_search_volume, row.has_explicit_volume === true) : null;
    const pitExpMs = hasPit ? toTimestampMs(row.expires_at) : NaN;
    const pitExpired = Number.isFinite(pitExpMs) && pitExpMs <= nowMs;
    const checkedAt = hasPit ? (row.pit_updated_at || row.taxonomy_checked_at || null) : (row.taxonomy_checked_at || null);
    out.set(term, {
      keyword: term, slug, mapped, interest_id: interestId,
      search_volume: mapped ? (pitVol ?? toVolume(row.tk_search_volume)) : null,
      seo_breadcrumbs: pitChain.length > 0 ? pitChain : tkChain,
      canonical_url: mapped ? buildIdeaUrl(row.canonical_url, slug, interestId) : null,
      taxonomy_checked_at: checkedAt,
      fresh: hasPit ? (!pitExpired && isRecent(row.pit_updated_at, days, nowMs)) : isRecent(row.taxonomy_checked_at, days, nowMs)
    });
  }
  return out;
}

/**
 * Write-through after a definitive live Pinterest outcome. Updates ONLY pre-existing global
 * `tracked_keywords` rows (never inserts or creates workspace rows) and, when `workspaceId` +
 * (`clusterId` | a folder whose `keyword_folders.source_cluster_id` is set) resolve a cluster,
 * updates matching `newborn_cluster_keywords` rows scoped by `(cluster_id, workspace_id)`.
 *
 * @param {Function} sql
 * @param {Array<{ keyword?: string, term?: string, name?: string, slug?: string, mapped?: boolean,
 *   interest_id?: string|null, search_volume?: number|null, has_explicit_volume?: boolean,
 *   seo_breadcrumbs?: Array, seo_breadcrumb_links?: Array, breadcrumbs?: Array,
 *   canonical_url?: string|null }>} entries
 * @param {{ country?: string, workspaceId?: number|null, folderId?: number|null, clusterId?: number|null }} [scope]
 * @returns {Promise<{ trackedUpdated: number, clusterKeywordsUpdated: number }>}
 */
export async function persistTermKnowledgeWriteThrough(sql, entries, {
  country = 'US', workspaceId = null, folderId = null, clusterId = null
} = {}) {
  const result = { trackedUpdated: 0, clusterKeywordsUpdated: 0 };
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return result;
  const byKeyword = new Map();
  for (const e of entries) {
    const keyword = normalizeTerm(e?.keyword ?? e?.term ?? e?.name);
    if (!keyword) continue;
    const slug = slugifyInterestTerm(e.slug || keyword).slice(0, 255) || null;
    const interestId = e.mapped === false ? null : toInterestId(e.interest_id ?? e.id);
    const hasExplicit = e.has_explicit_volume !== false;
    byKeyword.set(keyword, {
      keyword, slug, interest_id: interestId,
      search_volume: e.mapped === false ? null : toVolume(e.search_volume ?? e.internal_search_count, hasExplicit),
      seo_breadcrumbs: interestId ? buildBreadcrumbChain(e.seo_breadcrumb_links ?? e.breadcrumbs, e.seo_breadcrumbs, keyword) : [],
      idea_url: interestId ? buildIdeaUrl(e.canonical_url, slug, interestId) : null
    });
  }
  if (byKeyword.size === 0) return result;
  const rows = Array.from(byKeyword.values()).sort((a, b) => (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0));
  const cc = normalizeCountry(country);
  const wid = toPositiveInt(workspaceId);
  const cid = toPositiveInt(clusterId);
  const fid = toPositiveInt(folderId);
  try {
    const tkRes = await sql`
      WITH incoming AS (
        SELECT r.keyword, r.interest_id, r.search_volume, r.seo_breadcrumbs
        FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(keyword text, interest_id text, search_volume bigint, seo_breadcrumbs jsonb)
      )
      UPDATE tracked_keywords tk
      SET interest_id = COALESCE(inc.interest_id, tk.interest_id),
          search_volume = COALESCE(inc.search_volume, tk.search_volume),
          seo_breadcrumbs = CASE WHEN jsonb_typeof(inc.seo_breadcrumbs) = 'array' AND jsonb_array_length(inc.seo_breadcrumbs) > 0
            THEN inc.seo_breadcrumbs ELSE tk.seo_breadcrumbs END,
          taxonomy_checked_at = NOW(), updated_at = NOW()
      FROM incoming inc
      WHERE LOWER(tk.keyword) = inc.keyword
        AND (COALESCE(inc.interest_id, tk.interest_id) IS DISTINCT FROM tk.interest_id
          OR COALESCE(inc.search_volume, tk.search_volume) IS DISTINCT FROM tk.search_volume
          OR (jsonb_typeof(inc.seo_breadcrumbs) = 'array' AND jsonb_array_length(inc.seo_breadcrumbs) > 0 AND inc.seo_breadcrumbs IS DISTINCT FROM tk.seo_breadcrumbs)
          OR tk.taxonomy_checked_at IS NULL OR tk.taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
      RETURNING tk.id;
    `;
    result.trackedUpdated = Array.isArray(tkRes) ? tkRes.length : 0;
    if (wid && (cid || fid)) {
      const nckRes = await sql`
        WITH incoming AS (
          SELECT r.keyword, r.slug, r.interest_id, r.idea_url
          FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(keyword text, slug text, interest_id text, idea_url text)
        )
        UPDATE newborn_cluster_keywords nck
        SET interest_id = COALESCE(inc.interest_id, nck.interest_id),
            slug = COALESCE(inc.slug, nck.slug),
            idea_url = COALESCE(inc.idea_url, nck.idea_url),
            updated_at = NOW()
        FROM incoming inc
        WHERE nck.workspace_id = ${wid}
          AND nck.cluster_id = COALESCE(${cid}::bigint, (
            SELECT kf.source_cluster_id FROM keyword_folders kf WHERE kf.id = ${fid}::int AND kf.workspace_id = ${wid}
          ))
          AND nck.normalized_keyword = inc.keyword
          AND (COALESCE(inc.interest_id, nck.interest_id) IS DISTINCT FROM nck.interest_id
            OR COALESCE(inc.slug, nck.slug) IS DISTINCT FROM nck.slug
            OR COALESCE(inc.idea_url, nck.idea_url) IS DISTINCT FROM nck.idea_url)
        RETURNING nck.normalized_keyword;
      `;
      result.clusterKeywordsUpdated = Array.isArray(nckRes) ? nckRes.length : 0;
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[taxonomy-knowledge] write-through failed (${cc}):`, String(err?.message || err).slice(0, 200));
  }
  return result;
}

/**
 * Intake-tx read of `newborn_cluster_keywords` rows for `(cluster_id, workspace_id)` whose
 * `normalized_keyword` is in `terms`. Errors propagate (the caller's tx owns them).
 *
 * @param {Function} tx
 * @param {{ workspaceId: number, clusterId: number, terms: string[] }} params
 * @returns {Promise<Map<string, { keyword: string, slug: string|null, interest_id: string|null,
 *   idea_url: string|null, sources: Array, weekly_change: number|null, monthly_change: number|null,
 *   yearly_change: number|null, predicted_90d_growth: number|null, predicted_peak_date: string|null,
 *   sort_score: number, metadata: object }>>} keyed by `normalized_keyword`
 */
export async function loadClusterKeywordsForIntakeTx(tx, { workspaceId, clusterId, terms } = {}) {
  const out = new Map();
  const wid = toPositiveInt(workspaceId);
  const cid = toPositiveInt(clusterId);
  const termList = Array.from(new Set((Array.isArray(terms) ? terms : []).map(normalizeTerm).filter(Boolean))).sort();
  if (typeof tx !== 'function' || !wid || !cid || termList.length === 0) return out;
  const rows = await tx`
    SELECT normalized_keyword, keyword, slug, interest_id, idea_url, sources, weekly_change, monthly_change,
           yearly_change, predicted_90d_growth, predicted_peak_date, sort_score, metadata
    FROM newborn_cluster_keywords
    WHERE cluster_id = ${cid} AND workspace_id = ${wid} AND normalized_keyword = ANY(${termList}::text[])
    ORDER BY normalized_keyword ASC;
  `;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const nk = normalizeTerm(row?.normalized_keyword);
    if (!nk) continue;
    out.set(nk, {
      keyword: String(row.keyword || nk),
      slug: row.slug ? String(row.slug) : null,
      interest_id: toInterestId(row.interest_id),
      idea_url: row.idea_url ? (sanitizeHttpUrl(String(row.idea_url), { pinterestBase: true }) || null) : null,
      sources: toJsonArray(row.sources),
      weekly_change: toFiniteOrNull(row.weekly_change),
      monthly_change: toFiniteOrNull(row.monthly_change),
      yearly_change: toFiniteOrNull(row.yearly_change),
      predicted_90d_growth: toFiniteOrNull(row.predicted_90d_growth),
      predicted_peak_date: toDateOnly(row.predicted_peak_date),
      sort_score: toFiniteOrNull(row.sort_score) ?? 0,
      metadata: parseJsonObject(row.metadata, { fallback: {} })
    });
  }
  return out;
}
