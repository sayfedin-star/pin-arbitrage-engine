/**
 * src/modules/search/autocomplete-service.mjs
 *
 * Instant Multi-Entity Live Search Service (`Cmd+K`)
 * Parallel workspace-scoped PostgreSQL search across:
 * 1. Keywords (`tracked_keywords` + `workspace_keywords` + real `search_volume`)
 * 2. Creators & Accounts (`competitor_profiles`: username + display_name, excluding dead 0/0 & 1/1 accounts)
 * 3. Campaign Folders (`keyword_folders` + keyword count)
 * 4. Domains (`domain_intelligence_rollup` + live SERP / Newborn / full_sweep Creator parity with `/api/domains`)
 * 5. Pins (workspace-scoped server-side `pin_id`, `title`, and `clean_domain` search)
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { toCanonicalKeywordSlug, buildCanonicalKeywordUrl } from '../../domain/keyword-slug.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { normalizeRollupVelocity } from '../../domain/domain-velocity-sentinel.mjs';
import { searchAutocompleteCache } from '../../lib/cache-registry.mjs';
import {
  MIN_NUMERIC_PREFIX_DIGITS,
  AUTOCOMPLETE_CANDIDATE_PIN_LIMIT,
  queryAutocompleteKeywords,
  queryAutocompleteCreators,
  queryAutocompleteFolders,
  queryAutocompleteDomains,
  queryAutocompletePins
} from './autocomplete-queries.mjs';

const sqlClientIds = new WeakMap();
let nextSqlClientId = 0;

function getSqlClientTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return '0';
  let id = sqlClientIds.get(sql);
  if (!id) {
    id = ++nextSqlClientId;
    sqlClientIds.set(sql, id);
  }
  return String(id);
}

const AUTOCOMPLETE_MIN_CHARS = 2;
const AUTOCOMPLETE_MAX_QUERY_LEN = 80;
export const AUTOCOMPLETE_DEFAULT_LIMIT = 5;
export const AUTOCOMPLETE_MAX_LIMIT = 10;

const VALID_ENTITY_TYPES = new Set(['keywords', 'creators', 'folders', 'domains', 'pins']);

/**
 * Normalize and sanitize incoming search query into prefix & substring LIKE patterns.
 */
export function normalizeAutocompleteQuery(rawQuery) {
  const raw = String(rawQuery || '').replace(/\s+/g, ' ').trim().slice(0, AUTOCOMPLETE_MAX_QUERY_LEN);
  const lower = raw.toLowerCase();
  const creatorLower = lower.replace(/^@+/, '').trim();
  const effectiveLen = Math.max(lower.length, creatorLower.length);
  const tooShort = lower.length < AUTOCOMPLETE_MIN_CHARS || (raw.startsWith('@') && creatorLower.length < AUTOCOMPLETE_MIN_CHARS);
  const isShortPrefix = lower.length === AUTOCOMPLETE_MIN_CHARS;
  const escapedLower = escapeSqlWildcards(lower);
  const escapedCreatorLower = escapeSqlWildcards(creatorLower);

  const prefixPattern = `${escapedLower}%`;
  const matchPattern = isShortPrefix ? prefixPattern : `%${escapedLower}%`;

  const creatorPrefixPattern = `${escapedCreatorLower}%`;
  const creatorMatchPattern = creatorLower.length <= AUTOCOMPLETE_MIN_CHARS
    ? creatorPrefixPattern
    : `%${escapedCreatorLower}%`;
  const isNumericQuery = /^\d+$/.test(raw);
  const isNumericPrefixEligible = isNumericQuery && raw.length >= MIN_NUMERIC_PREFIX_DIGITS;

  return {
    raw,
    lower,
    creatorLower,
    effectiveLen,
    tooShort,
    isShortPrefix,
    isNumericQuery,
    isNumericPrefixEligible,
    prefixPattern,
    matchPattern,
    creatorPrefixPattern,
    creatorMatchPattern
  };
}

/**
 * Resolve canonical URL for a tracked keyword row (matching `src/routes/pages.mjs`).
 */
function resolveKeywordUrl(row) {
  return buildCanonicalKeywordUrl(row);
}

/**
 * Resolve canonical URL for a creator username (matching `src/routes/pages.mjs` `/creators/:username`).
 */
function resolveCreatorUrl(username) {
  const clean = String(username || '').replace(/^@+/, '').trim();
  if (!clean) return '/creators';
  return `/creators/@${encodeURIComponent(clean)}`;
}

/**
 * Parse requested entity types CSV into a Set of valid entity keys.
 */
function parseRequestedTypes(rawTypes) {
  if (!rawTypes || typeof rawTypes !== 'string') {
    return new Set(VALID_ENTITY_TYPES);
  }
  const parsed = new Set(
    rawTypes
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => VALID_ENTITY_TYPES.has(s))
  );
  return parsed.size > 0 ? parsed : new Set(VALID_ENTITY_TYPES);
}

/**
 * Execute parallel multi-entity PostgreSQL search across Keywords, Creators, Folders, Domains, and Pins.
 */
export async function searchMultiEntityAutocomplete(sql, {
  query = '',
  limit = AUTOCOMPLETE_DEFAULT_LIMIT,
  types = null,
  projectId = 'default',
  workspaceId = 1,
  forceRefresh = false
} = {}) {
  const startMs = Date.now();
  const parsedLimit = Number(limit);
  const lim = Math.max(1, Math.min(isNaN(parsedLimit) ? AUTOCOMPLETE_DEFAULT_LIMIT : Math.floor(parsedLimit), AUTOCOMPLETE_MAX_LIMIT));
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const norm = normalizeAutocompleteQuery(query);
  const activeTypes = types instanceof Set ? types : parseRequestedTypes(types);

  if (!sql || norm.tooShort) {
    return {
      success: true,
      source: 'min_chars',
      query: norm.raw,
      min_chars_required: AUTOCOMPLETE_MIN_CHARS,
      took_ms: 0,
      counts: { keywords: 0, creators: 0, folders: 0, domains: 0, pins: 0, total: 0 },
      entities: { keywords: [], creators: [], folders: [], domains: [], pins: [] }
    };
  }

  const typesKey = Array.from(activeTypes).sort().join(',');
  const cacheKey = `ws:${wid}:autocomplete:${getSqlClientTag(sql)}:${lim}:${typesKey}:${projectId}:${norm.lower}`;
  return await searchAutocompleteCache.getOrFetch(
    cacheKey,
    async () => {
      const runKeywords = activeTypes.has('keywords') && !norm.raw.startsWith('@');
      const runCreators = activeTypes.has('creators') && norm.creatorLower.length >= AUTOCOMPLETE_MIN_CHARS;
      const runFolders = activeTypes.has('folders') && !norm.raw.startsWith('@');
      const runDomains = activeTypes.has('domains') && !norm.raw.startsWith('@');
      const runPins = activeTypes.has('pins') && !norm.raw.startsWith('@');

      const [kwRows, cpRows, kfRows, domRows, pinRows] = await Promise.all([
        runKeywords ? queryAutocompleteKeywords(sql, { wid, norm, lim }) : Promise.resolve([]),
        runCreators ? queryAutocompleteCreators(sql, { wid, norm, lim }) : Promise.resolve([]),
        runFolders ? queryAutocompleteFolders(sql, { wid, projectId, norm, lim }) : Promise.resolve([]),
        runDomains ? queryAutocompleteDomains(sql, { wid, norm, lim }) : Promise.resolve([]),
        runPins
          ? queryAutocompletePins(sql, { wid, norm, lim, candidateLimit: AUTOCOMPLETE_CANDIDATE_PIN_LIMIT })
          : Promise.resolve([])
      ]);

      const keywords = (kwRows || []).map((r) => {
        const decodedKeyword = decodeHtmlEntities(r.keyword || '');
        const decodedCanonical = r.canonical_keyword ? decodeHtmlEntities(r.canonical_keyword) : '';
        const slug = toCanonicalKeywordSlug(decodedCanonical || decodedKeyword);
        const url = resolveKeywordUrl({ ...r, keyword: decodedKeyword, canonical_keyword: decodedCanonical || slug });
        const activePins = Number(r.active_pin_count || 0);
        const parsedVol = r.search_volume != null && String(r.search_volume).trim() !== '' ? Number(r.search_volume) : null;
        const searchVolume = (parsedVol !== null && Number.isFinite(parsedVol)) ? parsedVol : null;
        return {
          type: 'keyword',
          id: Number(r.id),
          label: decodedKeyword,
          keyword: decodedKeyword,
          slug,
          category: decodeHtmlEntities(r.category || 'General'),
          is_active: r.is_active !== false,
          active_pin_count: activePins,
          search_volume: searchVolume,
          url
        };
      });

      const creators = (cpRows || []).map((r) => ({
        type: 'creator',
        id: Number(r.id),
        username: r.username,
        display_name: decodeHtmlEntities(r.display_name || r.username || ''),
        avatar_url: sanitizeHttpUrl(String(r.avatar_url || ''), { allowRelative: false }) || '',
        monthly_reach: Number(r.monthly_reach || 0),
        follower_count: Number(r.follower_count || 0),
        total_pins: Number(r.total_pins || 0),
        url: resolveCreatorUrl(r.username)
      }));

      const folders = (kfRows || []).map((r) => ({
        type: 'folder',
        id: Number(r.id),
        name: decodeHtmlEntities(r.name || ''),
        description: decodeHtmlEntities(r.description || ''),
        color: r.color || '#64748b',
        icon: r.icon || 'folder',
        keyword_count: Number(r.keyword_count || 0),
        url: `/campaigns/${encodeURIComponent(String(r.id))}`
      }));

      const domains = (domRows || []).map((r) => {
        const displayDomain = r.is_linkless === true ? 'uploaded by user' : r.domain;
        return {
          type: 'domain',
          domain: displayDomain,
          total_pins: Number(r.total_pins || 0),
          active_serp_pins: Number(r.active_serp_pins || 0),
          total_saves: toNullableNumber(r.total_saves),
          avg_velocity: normalizeRollupVelocity(r.avg_velocity),
          ad_network: r.ad_network || 'unchecked',
          age_years: r.age_years != null ? Number(r.age_years) : null,
          url: `/domains/${encodeURIComponent(String(displayDomain))}`
        };
      });

      const pins = (pinRows || []).map((r) => {
        const pinId = String(r.pin_id);
        const decodedTitle = decodeHtmlEntities(r.title || '').trim();
        const cleanDom = r.clean_domain != null && String(r.clean_domain).trim()
          ? String(r.clean_domain).trim().toLowerCase()
          : (r.is_linkless === true && r.is_hydrated === true ? 'uploaded by user' : '');
        const isDeleted = Boolean(r.is_deleted === true || isPinTombstoned(r));
        const rawSaves = (r.save_count !== null && r.save_count !== undefined && String(r.save_count).trim() !== '' && Number.isFinite(Number(r.save_count)))
          ? Number(r.save_count)
          : null;
        const rawVel = (r.daily_save_velocity !== null && r.daily_save_velocity !== undefined && String(r.daily_save_velocity).trim() !== '' && Number.isFinite(Number(r.daily_save_velocity)))
          ? Number(r.daily_save_velocity)
          : null;
        return {
          type: 'pin',
          pin_id: pinId,
          title: decodedTitle || `Pin #${pinId}`,
          domain: cleanDom,
          image_url: sanitizeHttpUrl(String(r.image_url || ''), { allowRelative: false }) || '',
          creator_username: r.creator_username || '',
          save_count: rawSaves,
          daily_save_velocity: isDeleted ? null : rawVel,
          is_deleted: isDeleted,
          deleted_status: r.deleted_status || (isDeleted ? 'archived_404' : null),
          url: `/pin/${encodeURIComponent(pinId)}`
        };
      });

      const total = keywords.length + creators.length + folders.length + domains.length + pins.length;

      return {
        success: true,
        source: 'unified_postgres',
        query: norm.raw,
        took_ms: Math.max(0, Date.now() - startMs),
        counts: {
          keywords: keywords.length,
          creators: creators.length,
          folders: folders.length,
          domains: domains.length,
          pins: pins.length,
          total
        },
        entities: {
          keywords,
          creators,
          folders,
          domains,
          pins
        }
      };
    },
    { forceRefresh: Boolean(forceRefresh), shouldCache: (val) => Boolean(val?.success) }
  );
}
