/**
 * Keyword Folders Crossover Matrix & Title/Tag Synthesis Engine
 * Extracted from src/modules/keywords/folders-service.mjs
 */

import {
  normalizeAnnotationTag,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle,
  normalizeCleanDomain
} from '../../domain/pin-intelligence.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { requestContextStorage } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/service.mjs';
import { buildFolderCrossoverMatrix, synthesizeSpokeTitle } from './folders-crossover-builders.mjs';
export { buildFolderCrossoverMatrix, synthesizeSpokeTitle };

export const FOLDER_TRENDS_CACHE_MAX = 100;
export const folderTrendsCache = new TtlSingleflightCache({
  maxEntries: FOLDER_TRENDS_CACHE_MAX,
  defaultTtlMs: 60 * 60 * 1000
});

export function cacheFolderTrends(term, data) {
  if (!term || typeof term !== 'string') return;
  const cleanTerm = term.trim().toLowerCase();
  if (cleanTerm) {
    folderTrendsCache.set(cleanTerm, data);
  }
}

const CROSSOVER_TTL_MS = 10 * 60 * 1000; // 10 minutes TTL
const CROSSOVER_CACHE_MAX = 50;
const crossoverCache = new TtlSingleflightCache({
  maxEntries: CROSSOVER_CACHE_MAX,
  defaultTtlMs: CROSSOVER_TTL_MS
});

export const FOLDER_FORCE_REFRESH_COOLDOWN_MS = 15 * 1000; // 15-second per-folder cooldown on forced ?refresh=true
export const folderForceRefreshCooldown = new TtlSingleflightCache({
  maxEntries: 200,
  defaultTtlMs: FOLDER_FORCE_REFRESH_COOLDOWN_MS
});

export function normalizeFolderMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '""' || trimmed === "''") return {};
    try {
      let parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) {}
      }
      return (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function buildFolderCacheKey(folderId, workspaceId = null) {
  const fid = Number(folderId);
  const storeWs = requestContextStorage?.getStore?.()?.workspaceId;
  const parsedWs = Number(workspaceId ?? storeWs ?? DEFAULT_WORKSPACE_ID);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : DEFAULT_WORKSPACE_ID;
  return `ws:${wid}:folder:${fid}`;
}

/**
 * Invalidate in-memory crossover cache for a folder or all folders
 */
export function invalidateFolderCache(folderId, workspaceId = null) {
  const parsedWs = parsePositiveWorkspaceId(workspaceId);
  if (folderId) {
    const fid = Number(folderId);
    if (parsedWs !== null) {
      const scopedKey = buildFolderCacheKey(fid, parsedWs);
      crossoverCache.delete(scopedKey);
      folderForceRefreshCooldown.delete(scopedKey);
    } else {
      const storeWs = parsePositiveWorkspaceId(requestContextStorage?.getStore?.()?.workspaceId);
      if (storeWs !== null) {
        const ctxKey = buildFolderCacheKey(fid, storeWs);
        crossoverCache.delete(ctxKey);
        folderForceRefreshCooldown.delete(ctxKey);
      }
      const suffix = `:folder:${fid}`;
      const matchesFolder = (k) => k === String(fid) || k.endsWith(suffix);
      crossoverCache.deleteKeysMatching(matchesFolder);
      folderForceRefreshCooldown.deleteKeysMatching(matchesFolder);
    }
  } else if (parsedWs !== null) {
    const wsPrefix = `ws:${parsedWs}:folder:`;
    const matchesWs = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    crossoverCache.deleteKeysMatching(matchesWs);
    folderForceRefreshCooldown.deleteKeysMatching(matchesWs);
  } else {
    crossoverCache.invalidate();
    folderForceRefreshCooldown.invalidate();
  }
  folderTrendsCache.invalidate();
}

/**
 * Detects whether a pin title is empty, generic, or a synthesized "<Keyword> Inspiration" fallback
 * Canonical implementation delegates to isSyntheticGarbageTitle from src/domain/pin-intelligence.mjs
 */
export function isSyntheticPinTitle(title) {
  if (!title || typeof title !== 'string') return true;
  return isSyntheticGarbageTitle(title);
}

/**
 * Intelligent Pin Title Fallback Derivation
 * Delegates to canonical resolveCanonicalPinTitle from src/domain/pin-intelligence.mjs
 */
export function derivePinTitle(title, destinationUrl = '', keyword = '', boardName = '', visualAnnotations = [], description = '', altText = '', seoTitle = '') {
  return resolveCanonicalPinTitle({
    title,
    destination_url: destinationUrl,
    keyword,
    board_name: boardName,
    visual_annotations: visualAnnotations,
    description,
    alt_text: altText,
    metadata: { seo_title: seoTitle }
  });
}

/**
 * Robust English Lemmatizer / Stemmer for Pinterest Visual Tags & Search Capsules
 * Delegates to canonical normalizeAnnotationTag from src/domain/pin-intelligence.mjs
 */
export function normalizeTagLemma(tag) {
  if (!tag) return '';
  return normalizeAnnotationTag(tag, { lemmatize: true });
}

/**
 * Comprehensive NLP Stopwords Dictionary
 * Excludes pronouns, auxiliaries, numbers, conversational fluff, and generic category headers
 */
export const STOPWORDS = new Set([
  // Grammar, Pronouns & Determiners
  'the', 'a', 'an', 'and', 'or', 'nor', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'into', 'about', 'against', 'between', 'through', 'during', 'before', 'after', 'above', 'below',
  'under', 'up', 'down', 'out', 'off', 'over', 'then', 'once', 'here', 'there', 'when', 'where',
  'why', 'how', 'all', 'both', 'half', 'no', 'not', 'only', 'own', 'same', 'so', 'than', 'too',
  'very', 'can', 'will', 'just', 'should', 'now', 'this', 'that', 'these', 'those', 'such',
  'i', 'me', 'my', 'myself', 'we', 'our', 'ours', 'ourselves', 'us',
  'you', 'your', 'yours', 'yourself', 'yourselves',
  'he', 'him', 'his', 'himself', 'she', 'her', 'hers', 'herself',
  'it', 'its', 'itself', 'they', 'them', 'their', 'theirs', 'themselves',
  'what', 'which', 'who', 'whom', 'whose', 'whatever', 'whoever',

  // Numbers & Quantifiers
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'first', 'second', 'third', 'single', 'double', 'triple', 'many', 'much', 'some', 'few',
  'any', 'every', 'each', 'other', 'another', 'several', 'lot', 'lots', 'couple', 'full', 'quarter',

  // Conversational Verbs & Auxiliaries
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'having',
  'do', 'does', 'did', 'doing', 'would', 'shall', 'could', 'may', 'might', 'must',
  'make', 'makes', 'making', 'made', 'cook', 'cooks', 'cooking', 'cooked',
  'eat', 'eats', 'eating', 'ate', 'try', 'tries', 'trying', 'tried',
  'want', 'wants', 'need', 'needs', 'get', 'gets', 'getting', 'got',
  'like', 'likes', 'liked', 'love', 'loves', 'loving', 'loved',
  'see', 'look', 'watch', 'show', 'shows', 'enjoy', 'serve', 'serves',
  'prep', 'prepare', 'use', 'uses', 'using', 'used', 'let', 'keep', 'start',

  // Subjective / Evaluative / Clickbait Adjectives
  'delicious', 'deliciou', 'delish', 'yummy', 'amazing', 'awesome', 'incredible', 'fantastic',
  'great', 'good', 'best', 'better', 'easy', 'simple', 'quick', 'fast', 'slow', 'super',
  'real', 'true', 'ultimate', 'perfect', 'favorite', 'favourite', 'popular', 'crazy', 'insane',
  'tasty', 'fresh', 'hot', 'cold', 'warm', 'new', 'clean', 'budget', 'cheap', 'top', 'busy',
  'homemade', 'special', 'secret', 'classic', 'must', 'ever',

  // Generic Media, Publishing & Pinterest Metadata
  'pin', 'pins', 'click', 'link', 'bio', 'website', 'post', 'posts', 'video', 'videos',
  'photo', 'photos', 'image', 'images', 'pic', 'pics', 'picture', 'pictures', 'untitled',
  'board', 'boards', 'guide', 'guides', 'blueprint', 'blueprints', 'idea', 'ideas',
  'step', 'steps', 'way', 'ways', 'hack', 'hacks', 'tip', 'tips', 'thing', 'things',
  'item', 'items', 'stuff', 'something', 'recipe', 'recipes',

  // Time & Frequency
  'minute', 'minutes', 'hour', 'hours', 'day', 'days', 'week', 'weeks', 'month', 'months',
  'year', 'years', 'night', 'nights', 'morning', 'mornings', 'tonight', 'today', 'tomorrow',
  'time', 'times', 'season', 'seasons', 'weeknight', 'weeknights',

  // Broad Umbrella Containers (Non-Specific Culinary Fillers)
  'food', 'meal', 'meals', 'dish', 'dishes', 'dinner', 'dinners', 'lunch', 'lunches',
  'breakfast', 'friend', 'friends', 'family', 'kid', 'kids', 'crowd', 'potluck'
]);

/**
 * Commercial Domain Sanitizer
 * Thin option-preset alias delegating to canonical `normalizeCleanDomain` SSOT.
 */
export function cleanExternalDomain(domainStr) {
  return normalizeCleanDomain(domainStr, {
    strictFqdn: true,
    preserveOrganic: false,
    excludeInternal: true
  });
}

/**
 * Canonical case-insensitive Linkless Vacuum domain check.
 * Treats empty/blank domains, 'uploaded by user', 'uploaded-by-user', and 'organic' as linkless.
 */
export function isLinklessVacuumDomain(domainStr) {
  const d = String(domainStr || '').trim().toLowerCase();
  return !d || d === 'uploaded by user' || d === 'uploaded-by-user' || d === 'organic';
}

/**
 * Helper to extract title entities / stopword-filtered n-grams
 */
export function extractTitleKeywords(title = '') {
  if (!title) return [];
  const tokens = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !STOPWORDS.has(t))
    .map(t => normalizeTagLemma(t))
    .filter(t => t.length >= 3 && !STOPWORDS.has(t));

  return [...new Set(tokens)];
}

/**
 * Extracts authentic database rolling-window gains without fake extrapolation.
 */
export function extractAuthenticRowGains(row, safeNum) {
  const raw24h = row?.gains_24h ?? row?.delta_saves_24h;
  return {
    gains_5d: safeNum(row.gains_5d, null),
    // [INVARIANT-LOCK: DO NOT REMOVE - ENFORCED BY verify_regression_locks.mjs] Lock 4: Authentic Multi-Window Gains
    gains_7d: safeNum(row.gains_7d, null),
    gains_10d: safeNum(row.gains_10d, null),
    gains_15d: safeNum(row.gains_15d, null),
    gains_24h: (raw24h != null && Number.isFinite(Number(raw24h))) ? Number(raw24h) : null
  };
}

/**
 * Deep Algorithmic Crossover Matrix Engine
 * Calculates multi-dimensional overlaps across all keywords in a folder:
 * 1. Multi-Ranking Super-Pins (pins occupying rank positions in >= 2 keywords across Active + Vault)
 * 2. Universal Tag Bridges (CV annotations & tags shared across multiple keywords)
 * 3. Shared Guided Pivots (Search capsules that act as semantic connectors)
 * 4. Creator & Domain Monopoly Index (who owns authority across this niche)
 * 5. Composite 52-Week Seasonality Wave & Optimal Launch Calendar (when trends exist)
 * 6. Fast edge caching (10m TTL) with ?refresh=true bypass, 15s cooldown notice, and inflight coalescing
 */
export async function calculateFolderCrossover(sql, folderId, { refresh = false, workspaceId = null } = {}) {
  const fid = Number(folderId);
  if (!Number.isInteger(fid) || fid <= 0) {
    const err = new Error('Invalid folder ID');
    err.status = 400;
    throw err;
  }

  const parsedWid = parsePositiveWorkspaceId(workspaceId);
  if (parsedWid === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const key = buildFolderCacheKey(fid, parsedWid);
  let effectiveRefresh = Boolean(refresh);
  let cooldownServed = false;

  // [INVARIANT: FOLDER-FORCE-REFRESH-COOLDOWN]
  // 15-second per-folder in-memory cooldown on forced ?refresh=true requests
  if (effectiveRefresh && folderForceRefreshCooldown.has(key)) {
    effectiveRefresh = false;
    cooldownServed = true;
  }

  if (!effectiveRefresh) {
    const cached = crossoverCache.get(key);
    if (cached && cached._crossover_schema_v === 7) {
      return cooldownServed ? { ...cached, cooldown_cached: true } : cached;
    }
  }

  if (effectiveRefresh) {
    folderForceRefreshCooldown.set(key, Date.now());
  }

  try {
    return await crossoverCache.getOrFetch(
      key,
      async () => await _executeFolderCrossover(sql, fid, parsedWid),
      {
        ttlMs: CROSSOVER_TTL_MS,
        forceRefresh: effectiveRefresh,
        shouldCache: (val) => Boolean(val && val._crossover_schema_v === 7)
      }
    );
  } catch (err) {
    if (effectiveRefresh) {
      folderForceRefreshCooldown.delete(key);
    }
    throw err;
  }
}

function isMissingFirstSeenColumnError(err) {
  const code = err?.code || err?.cause?.code;
  const msg = String(err?.message || err?.cause?.message || '');
  return code === '42703' && /first_seen_at/i.test(msg);
}

async function queryAggregatedFolderPins(sql, fid, wid) {
  const runFullWithFirstSeen = () => sql`
    WITH folder_positions AS (
      SELECT
        c.pin_id,
        c.keyword_id,
        tk.keyword AS keyword_text,
        CASE
          WHEN c.is_displaced IS TRUE THEN COALESCE(c.last_known_rank, c.rank_position)
          ELSE c.rank_position
        END AS rank_position,
        COALESCE(c.is_displaced, FALSE) AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        c.first_seen_at AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions c ON c.keyword_id = i.keyword_id
      WHERE i.folder_id = ${fid}
        AND (
          (c.is_displaced IS FALSE AND c.rank_position IS NOT NULL AND c.rank_position >= 1)
          OR c.is_displaced IS TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
        )
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    ),
    tracked_agg AS (
      SELECT
        ctp.pin_id,
        ARRAY_AGG(DISTINCT ctp.source_type ORDER BY ctp.source_type) AS tracked_sources,
        BOOL_OR(ctp.source_type = 'newborn') AS is_newborn_tracked,
        MAX(COALESCE(NULLIF(TRIM(ctp.seed_query), ''), NULLIF(TRIM(nc.seed_query), ''))) FILTER (WHERE ctp.source_type = 'newborn') AS newborn_seed_query,
        MAX(NULLIF(TRIM(ctp.source_ref), '')) FILTER (WHERE ctp.source_type = 'creator') AS creator_source_ref,
        MAX(NULLIF(TRIM(ctp.source_ref), '')) FILTER (WHERE ctp.source_type = 'related') AS related_source_ref,
        MIN(ctp.added_at) AS tracked_added_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN newborn_candidates nc
        ON nc.pin_id = ctp.pin_id
       AND nc.workspace_id = ctp.workspace_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
      GROUP BY ctp.pin_id
    ),
    combined_pins AS (
      SELECT
        COALESCE(pa.pin_id, ta.pin_id) AS pin_id,
        COALESCE(pa.has_active_rank, FALSE) AS has_active_rank,
        COALESCE(pa.has_vault_rank, FALSE) AS has_vault_rank,
        COALESCE(pa.pin_first_seen_at, ta.tracked_added_at) AS pin_first_seen_at,
        COALESCE(pa.folder_added_at, ta.tracked_added_at) AS folder_added_at,
        COALESCE(pa.crawled_at, ta.tracked_added_at) AS crawled_at,
        COALESCE(pa.snapshot_date, ta.tracked_added_at) AS snapshot_date,
        COALESCE(pa.rankings, '[]'::jsonb) AS rankings,
        (ta.pin_id IS NOT NULL) AS is_tracked_pin,
        COALESCE(ta.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        COALESCE(ta.is_newborn_tracked, FALSE) AS is_newborn_tracked,
        ta.newborn_seed_query,
        ta.creator_source_ref,
        ta.related_source_ref
      FROM pin_agg pa
      FULL OUTER JOIN tracked_agg ta ON ta.pin_id = pa.pin_id
    )
    SELECT
      cp.pin_id,
      cp.has_active_rank,
      cp.has_vault_rank,
      cp.pin_first_seen_at,
      cp.folder_added_at,
      cp.crawled_at,
      cp.snapshot_date,
      cp.rankings,
      cp.is_tracked_pin,
      cp.tracked_sources,
      cp.is_newborn_tracked,
      cp.newborn_seed_query,
      cp.creator_source_ref,
      cp.related_source_ref,
      ump.title,
      COALESCE(ump.clean_domain, '') AS domain,
      ump.destination_url,
      ump.image_url,
      ump.creator_username,
      ump.board_name,
      ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method,
      ump.save_count,
      ump.repin_count,
      ump.comment_count,
      ump.daily_save_velocity,
      ump.daily_repin_velocity,
      ump.delta_saves_24h,
      ump.delta_repins_24h,
      ump.gains_5d,
      ump.gains_7d,
      ump.gains_10d,
      ump.gains_15d,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM combined_pins cp
    JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;

  const runWithoutFirstSeen = () => sql`
    WITH folder_positions AS (
      SELECT
        c.pin_id,
        c.keyword_id,
        tk.keyword AS keyword_text,
        CASE
          WHEN c.is_displaced IS TRUE THEN COALESCE(c.last_known_rank, c.rank_position)
          ELSE c.rank_position
        END AS rank_position,
        COALESCE(c.is_displaced, FALSE) AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        NULL::timestamptz AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions c ON c.keyword_id = i.keyword_id
      WHERE i.folder_id = ${fid}
        AND (
          (c.is_displaced IS FALSE AND c.rank_position IS NOT NULL AND c.rank_position >= 1)
          OR c.is_displaced IS TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
        )
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    ),
    tracked_agg AS (
      SELECT
        ctp.pin_id,
        ARRAY_AGG(DISTINCT ctp.source_type ORDER BY ctp.source_type) AS tracked_sources,
        BOOL_OR(ctp.source_type = 'newborn') AS is_newborn_tracked,
        MAX(COALESCE(NULLIF(TRIM(ctp.seed_query), ''), NULLIF(TRIM(nc.seed_query), ''))) FILTER (WHERE ctp.source_type = 'newborn') AS newborn_seed_query,
        MAX(NULLIF(TRIM(ctp.source_ref), '')) FILTER (WHERE ctp.source_type = 'creator') AS creator_source_ref,
        MAX(NULLIF(TRIM(ctp.source_ref), '')) FILTER (WHERE ctp.source_type = 'related') AS related_source_ref,
        MIN(ctp.added_at) AS tracked_added_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN newborn_candidates nc
        ON nc.pin_id = ctp.pin_id
       AND nc.workspace_id = ctp.workspace_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
      GROUP BY ctp.pin_id
    ),
    combined_pins AS (
      SELECT
        COALESCE(pa.pin_id, ta.pin_id) AS pin_id,
        COALESCE(pa.has_active_rank, FALSE) AS has_active_rank,
        COALESCE(pa.has_vault_rank, FALSE) AS has_vault_rank,
        COALESCE(pa.pin_first_seen_at, ta.tracked_added_at) AS pin_first_seen_at,
        COALESCE(pa.folder_added_at, ta.tracked_added_at) AS folder_added_at,
        COALESCE(pa.crawled_at, ta.tracked_added_at) AS crawled_at,
        COALESCE(pa.snapshot_date, ta.tracked_added_at) AS snapshot_date,
        COALESCE(pa.rankings, '[]'::jsonb) AS rankings,
        (ta.pin_id IS NOT NULL) AS is_tracked_pin,
        COALESCE(ta.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        COALESCE(ta.is_newborn_tracked, FALSE) AS is_newborn_tracked,
        ta.newborn_seed_query,
        ta.creator_source_ref,
        ta.related_source_ref
      FROM pin_agg pa
      FULL OUTER JOIN tracked_agg ta ON ta.pin_id = pa.pin_id
    )
    SELECT
      cp.pin_id,
      cp.has_active_rank,
      cp.has_vault_rank,
      cp.pin_first_seen_at,
      cp.folder_added_at,
      cp.crawled_at,
      cp.snapshot_date,
      cp.rankings,
      cp.is_tracked_pin,
      cp.tracked_sources,
      cp.is_newborn_tracked,
      cp.newborn_seed_query,
      cp.creator_source_ref,
      cp.related_source_ref,
      ump.title,
      COALESCE(ump.clean_domain, '') AS domain,
      ump.destination_url,
      ump.image_url,
      ump.creator_username,
      ump.board_name,
      ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method,
      ump.save_count,
      ump.repin_count,
      ump.comment_count,
      ump.daily_save_velocity,
      ump.daily_repin_velocity,
      ump.delta_saves_24h,
      ump.delta_repins_24h,
      ump.gains_5d,
      ump.gains_7d,
      ump.gains_10d,
      ump.gains_15d,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM combined_pins cp
    JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;

  const runSerpOnlyFallback = () => sql`
    WITH folder_positions AS (
      SELECT
        c.pin_id,
        c.keyword_id,
        tk.keyword AS keyword_text,
        CASE
          WHEN c.is_displaced IS TRUE THEN COALESCE(c.last_known_rank, c.rank_position)
          ELSE c.rank_position
        END AS rank_position,
        COALESCE(c.is_displaced, FALSE) AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        NULL::timestamptz AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions c ON c.keyword_id = i.keyword_id
      WHERE i.folder_id = ${fid}
        AND (
          (c.is_displaced IS FALSE AND c.rank_position IS NOT NULL AND c.rank_position >= 1)
          OR c.is_displaced IS TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
        )
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    )
    SELECT
      pa.pin_id,
      pa.has_active_rank,
      pa.has_vault_rank,
      pa.pin_first_seen_at,
      pa.folder_added_at,
      pa.crawled_at,
      pa.snapshot_date,
      pa.rankings,
      FALSE AS is_tracked_pin,
      ARRAY[]::text[] AS tracked_sources,
      FALSE AS is_newborn_tracked,
      NULL::text AS newborn_seed_query,
      NULL::text AS creator_source_ref,
      NULL::text AS related_source_ref,
      ump.title,
      COALESCE(ump.clean_domain, '') AS domain,
      ump.destination_url,
      ump.image_url,
      ump.creator_username,
      ump.board_name,
      ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method,
      ump.save_count,
      ump.repin_count,
      ump.comment_count,
      ump.daily_save_velocity,
      ump.daily_repin_velocity,
      ump.delta_saves_24h,
      ump.delta_repins_24h,
      ump.gains_5d,
      ump.gains_7d,
      ump.gains_10d,
      ump.gains_15d,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM pin_agg pa
    JOIN universal_master_pins ump ON ump.pin_id = pa.pin_id
    ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;

  try {
    return await runFullWithFirstSeen();
  } catch (err) {
    const code = String(err?.code || err?.cause?.code || '');
    if (isMissingFirstSeenColumnError(err) || code === '42703') {
      try {
        return await runWithoutFirstSeen();
      } catch (innerErr) {
        const innerCode = String(innerErr?.code || innerErr?.cause?.code || '');
        if (innerCode === '42P01' || innerCode === '42703') {
          return await runSerpOnlyFallback();
        }
        throw innerErr;
      }
    }
    if (code === '42P01') {
      return await runSerpOnlyFallback();
    }
    throw err;
  }
}

async function _executeFolderCrossover(sql, fid, wid) {
  // 1. Fetch Folder & Member Keywords (strictly scoped to caller's workspace)
  const [folder] = await sql`
    SELECT * FROM keyword_folders
    WHERE id = ${fid}
      AND workspace_id = ${wid}
    LIMIT 1;
  `;
  if (!folder) {
    const err = new Error('Folder not found');
    err.status = 404;
    throw err;
  }

  const folderKeywords = await sql`
    SELECT 
      tk.id,
      tk.keyword,
      tk.category,
      tk.target_pin_count,
      tk.avg_daily_velocity,
      tk.top_pin_id,
      tk.top_pin_title,
      tk.top_pin_image,
      tk.last_crawled_at,
      tk.metadata
    FROM keyword_folder_items i
    JOIN tracked_keywords tk ON tk.id = i.keyword_id
    WHERE i.folder_id = ${fid}
    ORDER BY tk.avg_daily_velocity DESC, tk.keyword ASC;
  `;

  const totalKeywords = folderKeywords.length;
  const keywordIds = folderKeywords.map(k => k.id);

  let activeTrackedPinsCount = 0;
  if (totalKeywords === 0) {
    try {
      const [cntRow] = await sql`
        SELECT COUNT(*)::int AS cnt
        FROM campaign_tracked_pins
        WHERE folder_id = ${fid}
          AND workspace_id = ${wid}
          AND is_active = TRUE;
      `;
      activeTrackedPinsCount = Number(cntRow?.cnt || 0);
    } catch (_) {
      activeTrackedPinsCount = 0;
    }
  }

  if (totalKeywords === 0 && activeTrackedPinsCount === 0) {
    return {
      _crossover_schema_v: 7,
      folder,
      summary: {
        total_keywords: 0,
        total_unique_pins: 0,
        active_pins_count: 0,
        vault_pins_count: 0,
        tracked_only_pins_count: 0,
        super_pins_count: 0,
        newborn_pins_count: 0,
        creator_pins_count: 0,
        related_pins_count: 0,
        tracked_pins_count: 0,
        vacuum_pins_count: 0,
        breakout_baby_domains_count: 0,
        universal_tags_count: 0,
        shared_pivots_count: 0,
        monopoly_domain_count: 0,
        competitor_audience_gains: { '24h': 0, '7d': 0, 'all': 0, matched_creators_count: 0 }
      },
      super_pins: [],
      all_pins: [],
      tag_bridges: [],
      guided_pivots: [],
      dominant_colors: [],
      top_creators: [],
      seasonality: {
        status: 'insufficient_data',
        composite_wave: [],
        rolling_months: [],
        peak_months: [],
        recommended_launch_window: 'Add keywords to see launch window',
        trends_loaded_count: 0
      },
      topic_cluster_blueprint: null
    };
  }

  // 2. Query aggregated unique pins (active + vault + campaign tracked, zero LIMIT truncation), capsules, and per-pin rolling repin gains in parallel
  // [INVARIANT: TARGETED-JSONB-PROJECTION]
  let repinWindowDegraded = false;
  let [pinRows, capsuleRows, repinWindowRows] = await Promise.all([
    queryAggregatedFolderPins(sql, fid, wid),
    keywordIds.length > 0
      ? sql`
          SELECT 
            c.id,
            c.keyword_id,
            c.term,
            c.display_label,
            c.score,
            c.dominant_color,
            c.display_order,
            tk.keyword as keyword_text
          FROM keyword_guided_capsules c
          JOIN tracked_keywords tk ON tk.id = c.keyword_id
          WHERE c.keyword_id = ANY(${keywordIds})
          ORDER BY c.score DESC, c.display_order ASC;
        `
      : Promise.resolve([]),
    sql`
      WITH folder_pins AS (
        SELECT DISTINCT c.pin_id
        FROM keyword_folder_items i
        JOIN keyword_serp_positions c ON c.keyword_id = i.keyword_id
        WHERE i.folder_id = ${fid}
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
          )
        UNION
        SELECT DISTINCT ctp.pin_id
        FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${fid}
          AND ctp.workspace_id = ${wid}
          AND ctp.is_active = TRUE
      ),
      pin_metrics AS (
        SELECT
          pdm.pin_id,
          pdm.recorded_date,
          pdm.repin_count,
          COALESCE(pdm.save_count, 0) AS save_count,
          FIRST_VALUE(pdm.repin_count) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_repins,
          FIRST_VALUE(COALESCE(pdm.save_count, 0)) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_saves,
          FIRST_VALUE(pdm.recorded_date) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_date
        FROM pins_daily_metrics pdm
        JOIN folder_pins fp ON fp.pin_id = pdm.pin_id
        WHERE pdm.recorded_date >= (NOW() AT TIME ZONE 'UTC')::date - INTERVAL '45 days'
          AND pdm.repin_count IS NOT NULL
      ),
      pin_baselines AS (
        SELECT
          pm.pin_id,
          pm.latest_repins,
          pm.latest_saves,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '5 days'))[1] AS base_repins_5d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '5 days'))[1] AS base_saves_5d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '7 days'))[1] AS base_repins_7d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '7 days'))[1] AS base_saves_7d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '10 days'))[1] AS base_repins_10d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '10 days'))[1] AS base_saves_10d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '15 days'))[1] AS base_repins_15d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '15 days'))[1] AS base_saves_15d
        FROM pin_metrics pm
        GROUP BY pm.pin_id, pm.latest_repins, pm.latest_saves, pm.latest_date
      )
      SELECT
        pb.pin_id,
        CASE
          WHEN pb.base_repins_5d IS NULL THEN NULL
          WHEN pb.base_repins_5d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_5d > 0 AND pb.base_repins_5d < 100
            AND (pb.latest_repins - pb.base_repins_5d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_5d) < (pb.latest_repins - pb.base_repins_5d) * 0.25 THEN 0
          WHEN pb.base_repins_5d > 0
            AND pb.latest_repins >= pb.base_repins_5d * 4
            AND (pb.latest_repins - pb.base_repins_5d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_5d) < (pb.latest_repins - pb.base_repins_5d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_5d)
        END AS repins_5d,
        CASE
          WHEN pb.base_repins_7d IS NULL THEN NULL
          WHEN pb.base_repins_7d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_7d > 0 AND pb.base_repins_7d < 100
            AND (pb.latest_repins - pb.base_repins_7d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_7d) < (pb.latest_repins - pb.base_repins_7d) * 0.25 THEN 0
          WHEN pb.base_repins_7d > 0
            AND pb.latest_repins >= pb.base_repins_7d * 4
            AND (pb.latest_repins - pb.base_repins_7d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_7d) < (pb.latest_repins - pb.base_repins_7d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_7d)
        END AS repins_7d,
        CASE
          WHEN pb.base_repins_10d IS NULL THEN NULL
          WHEN pb.base_repins_10d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_10d > 0 AND pb.base_repins_10d < 100
            AND (pb.latest_repins - pb.base_repins_10d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_10d) < (pb.latest_repins - pb.base_repins_10d) * 0.25 THEN 0
          WHEN pb.base_repins_10d > 0
            AND pb.latest_repins >= pb.base_repins_10d * 4
            AND (pb.latest_repins - pb.base_repins_10d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_10d) < (pb.latest_repins - pb.base_repins_10d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_10d)
        END AS repins_10d,
        CASE
          WHEN pb.base_repins_15d IS NULL THEN NULL
          WHEN pb.base_repins_15d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_15d > 0 AND pb.base_repins_15d < 100
            AND (pb.latest_repins - pb.base_repins_15d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_15d) < (pb.latest_repins - pb.base_repins_15d) * 0.25 THEN 0
          WHEN pb.base_repins_15d > 0
            AND pb.latest_repins >= pb.base_repins_15d * 4
            AND (pb.latest_repins - pb.base_repins_15d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_15d) < (pb.latest_repins - pb.base_repins_15d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_15d)
        END AS repins_15d
      FROM pin_baselines pb;
    `.catch((err) => {
      repinWindowDegraded = true;
      console.warn(`[calculateFolderCrossover] Rolling repin window query warning for folder ${fid}:`, err?.message || err);
      return [];
    })
  ]);

  if (!pinRows) pinRows = [];
  if (!capsuleRows) capsuleRows = [];
  if (!repinWindowRows) repinWindowRows = [];

  const matrix = await buildFolderCrossoverMatrix({
    sql,
    folder,
    folderKeywords,
    totalKeywords,
    pinRows,
    displacedRows: [],
    capsuleRows,
    repinWindowRows,
    workspaceId: wid
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  return matrix;
}
