/**
 * Pure Folder Crossover & Title/Domain Helpers (`src/modules/keywords/folders-crossover-helpers.mjs`)
 *
 * Layer-2 pure helper leaf extracted from `folders-crossover.mjs` to break the
 * `folders-crossover.mjs <-> folders-crossover-builders.mjs` mutual cycle and decouple
 * `serp-crawler.mjs`, `serp-dossier-service.mjs`, `folders-crud.mjs`, and `routes/keywords.mjs`.
 */

import { parseJsonObject } from '../../utils.mjs';
import { trendsCache } from '../../lib/cache-registry.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  normalizeAnnotationTag,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle
} from '../../domain/pin-intelligence-titles.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import {
  accumulateSeriesIntoWeeklyWave,
  computeCompositeSeasonalitySummary
} from './folders-crossover-seasonality-math.mjs';

export function normalizeFolderMetadata(raw) {
  return sanitizeWireMetadata(parseJsonObject(raw, { fallback: {}, unwrapDoubleEncoded: true }), { fallback: {} });
}

/**
 * Detects whether a pin title is empty, generic, or a synthesized "<Keyword> Inspiration" fallback.
 */
export function isSyntheticPinTitle(title) {
  if (!title || typeof title !== 'string') return true;
  return isSyntheticGarbageTitle(title);
}

/**
 * Intelligent Pin Title Fallback Derivation delegating to `resolveCanonicalPinTitle` SSOT.
 */
export function derivePinTitle(
  title,
  destinationUrl = '',
  keyword = '',
  boardName = '',
  visualAnnotations = [],
  description = '',
  altText = '',
  seoTitle = ''
) {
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
 * Robust English Lemmatizer / Stemmer for Pinterest Visual Tags & Search Capsules.
 */
export function normalizeTagLemma(tag) {
  if (!tag) return '';
  return normalizeAnnotationTag(tag, { lemmatize: true });
}

/**
 * Comprehensive NLP Stopwords Dictionary.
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
 * Commercial Domain Sanitizer delegating to canonical `normalizeCleanDomain` SSOT.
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

const PINTEREST_CEILING_VALUE = 10000001;

function parseNullableNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function suppressCeilingMetric(val, totalCount) {
  const v = parseNullableNum(val);
  if (v === null) return null;
  if (v >= PINTEREST_CEILING_VALUE) return 0;
  const c = parseNullableNum(totalCount);
  if (c !== null && (c >= PINTEREST_CEILING_VALUE || (c - v) >= PINTEREST_CEILING_VALUE)) {
    return 0;
  }
  return v;
}

/**
 * Extracts authentic database rolling-window gains without fake extrapolation,
 * suppressing `>= 10,000,001` (`10M+`) ceiling spikes to `0` while preserving `null`.
 */
export function extractAuthenticRowGains(row, safeNum) {
  const raw24h = row?.gains_24h ?? row?.delta_saves_24h;
  const curSaves = parseNullableNum(row?.save_count ?? row?.metadata?.raw_saves);
  return {
    gains_3d: suppressCeilingMetric(safeNum(row.gains_3d, null), curSaves),
    gains_5d: suppressCeilingMetric(safeNum(row.gains_5d, null), curSaves),
    gains_7d: suppressCeilingMetric(safeNum(row.gains_7d, null), curSaves),
    gains_10d: suppressCeilingMetric(safeNum(row.gains_10d, null), curSaves),
    gains_15d: suppressCeilingMetric(safeNum(row.gains_15d, null), curSaves),
    gains_24h: suppressCeilingMetric((raw24h != null && Number.isFinite(Number(raw24h))) ? Number(raw24h) : null, curSaves)
  };
}

export function parseUtcDateStr(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function diffUtcDays(laterDateStr, earlierDateStr) {
  const t1 = Date.parse(`${laterDateStr}T00:00:00.000Z`);
  const t0 = Date.parse(`${earlierDateStr}T00:00:00.000Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t0)) return null;
  return Math.floor((t1 - t0) / 86_400_000);
}

export function resolveCanonicalMediaFormat(row, meta) {
  return resolveCanonicalPinFormat(
    { ...(row || {}), ...(meta && typeof meta === 'object' ? { metadata: meta } : {}) },
    { style: 'title' }
  );
}

export function applyFailClosedPinAnchoring(p, { rr, repinWindowDegraded, todayStr, safeNum }) {
  const anchorDate = parseUtcDateStr(p._ws_anchor_date || p.pin_first_seen_at);
  const umpDiscoveredDate = parseUtcDateStr(p._first_discovered_at);
  const isTombstoned = Boolean(p.is_deleted === true || rr?.is_tombstoned === true || isPinTombstoned(p));
  const isDay1 = Boolean(anchorDate && anchorDate >= todayStr);
  const isSharedEarlier = Boolean(!umpDiscoveredDate || (anchorDate && umpDiscoveredDate < anchorDate));
  const elapsedDays = anchorDate ? diffUtcDays(todayStr, anchorDate) : null;
  const postAnchorDays = rr && rr.distinct_post_anchor_days != null ? Number(rr.distinct_post_anchor_days) : null;
  const saveDays = rr && rr.distinct_save_days != null ? Number(rr.distinct_save_days) : postAnchorDays;
  const repinDays = rr && rr.distinct_repin_days != null ? Number(rr.distinct_repin_days) : postAnchorDays;
  const postAnchorSpan = rr && rr.post_anchor_span_days != null ? Number(rr.post_anchor_span_days) : null;
  const saveSpan = rr && rr.save_span_days != null ? Number(rr.save_span_days) : postAnchorSpan;
  const repinSpan = rr && rr.repin_span_days != null ? Number(rr.repin_span_days) : postAnchorSpan;

  const nullSaves24h = () => {
    p.daily_save_velocity = null;
    p.effective_velocity = null;
    p.delta_saves_24h = null;
  };
  const nullRepins24h = () => {
    p.daily_repin_velocity = null;
    p.delta_repins_24h = null;
  };
  const nullAll24h = () => {
    nullSaves24h();
    nullRepins24h();
  };
  const nullAllRolling = () => {
    for (const w of [3, 5, 7, 10, 15]) {
      p[`gains_${w}d`] = null;
      p[`repins_gains_${w}d`] = null;
    }
  };

  if (isTombstoned) {
    p.is_deleted = true;
    nullAll24h();
    nullAllRolling();
  } else if (isDay1 || (isSharedEarlier && (repinWindowDegraded || !rr))) {
    nullAll24h();
    nullAllRolling();
  } else if (isSharedEarlier) {
    if (saveDays === null || saveDays < 2) {
      nullSaves24h();
    } else {
      const wsVel = safeNum(rr.ws_daily_save_velocity, null);
      p.daily_save_velocity = wsVel;
      p.effective_velocity = wsVel;
      p.delta_saves_24h = safeNum(rr.ws_delta_saves_24h, wsVel);
    }
    if (repinDays === null || repinDays < 2) {
      nullRepins24h();
    } else {
      p.daily_repin_velocity = safeNum(rr.ws_daily_repin_velocity, null);
      p.delta_repins_24h = safeNum(rr.ws_delta_repins_24h, null);
    }
    for (const w of [3]) {
      const saveElig = (elapsedDays === null || elapsedDays >= w) && saveSpan !== null && saveSpan >= w;
      const repinElig = (elapsedDays === null || elapsedDays >= w) && repinSpan !== null && repinSpan >= w;
      p[`gains_${w}d`] = saveElig ? safeNum(rr[`ws_gains_${w}d`], null) : null;
      p[`repins_gains_${w}d`] = repinElig ? safeNum(rr[`repins_${w}d`], null) : null;
    }
    for (const w of [5, 7, 10, 15]) {
      p[`gains_${w}d`] = null;
      p[`repins_gains_${w}d`] = null;
    }
  } else {
    if (saveDays !== null && saveDays < 2) {
      nullSaves24h();
    } else if (rr?.has_save_ceiling_24h === true) {
      if (p.daily_save_velocity != null) p.daily_save_velocity = 0;
      if (p.effective_velocity != null) p.effective_velocity = 0;
      if (p.delta_saves_24h != null) p.delta_saves_24h = 0;
    }
    if (repinDays !== null && repinDays < 2) {
      nullRepins24h();
    } else if (rr?.has_repin_ceiling_24h === true) {
      if (p.daily_repin_velocity != null) p.daily_repin_velocity = 0;
      if (p.delta_repins_24h != null) p.delta_repins_24h = 0;
    }
    for (const w of [3]) {
      const saveBlocked = (elapsedDays !== null && elapsedDays < w) || (saveSpan !== null && saveSpan < w);
      const repinBlocked = (elapsedDays !== null && elapsedDays < w) || (repinSpan !== null && repinSpan < w);
      if (saveBlocked) {
        p[`gains_${w}d`] = null;
      } else if (rr) {
        if (rr[`has_save_ceiling_${w}d`] === true) {
          p[`gains_${w}d`] = 0;
        } else if (rr[`ws_gains_${w}d`] !== undefined) {
          p[`gains_${w}d`] = safeNum(rr[`ws_gains_${w}d`], null);
        }
      }
      if (repinBlocked) {
        p[`repins_gains_${w}d`] = null;
      } else if (rr) {
        p[`repins_gains_${w}d`] = rr[`has_repin_ceiling_${w}d`] === true ? 0 : safeNum(rr[`repins_${w}d`], null);
      }
    }
  }

  const curSaves = parseNullableNum(p.save_count);
  const curRepins = parseNullableNum(p.repin_count);
  p.daily_save_velocity = suppressCeilingMetric(p.daily_save_velocity, curSaves);
  p.effective_velocity = suppressCeilingMetric(p.effective_velocity, curSaves);
  p.delta_saves_24h = suppressCeilingMetric(p.delta_saves_24h, curSaves);
  p.daily_repin_velocity = suppressCeilingMetric(p.daily_repin_velocity, curRepins);
  p.delta_repins_24h = suppressCeilingMetric(p.delta_repins_24h, curRepins);
  for (const w of [3, 5, 7, 10, 15]) {
    if (p[`gains_${w}d`] !== undefined) p[`gains_${w}d`] = suppressCeilingMetric(p[`gains_${w}d`], curSaves);
    if (p[`repins_gains_${w}d`] !== undefined) p[`repins_gains_${w}d`] = suppressCeilingMetric(p[`repins_gains_${w}d`], curRepins);
  }

  p.velocity_source = (p.daily_save_velocity != null && p.daily_save_velocity > 0)
    ? 'saves'
    : ((p.delta_repins_24h != null && p.delta_repins_24h > 0) ? 'repins' : 'saves');
  delete p._ws_anchor_date;
  delete p._first_discovered_at;
}

export function buildSeasonalityWave({ folderKeywords }) {
  const compositeWeeklyWave = new Array(52).fill(0);
  let trendsLoaded = 0;

  // [INVARIANT: FAST-SYNCHRONOUS-CROSSOVER-NO-EXTERNAL-FETCH]
  for (const kw of folderKeywords) {
    const term = String(kw?.keyword || '').trim().toLowerCase();
    if (!term) continue;
    const country = String(kw?.country || 'US').trim().toUpperCase() || 'US';
    const cachedEntry = trendsCache.get(`${term}_${country}`) ?? (country !== 'US' ? trendsCache.get(`${term}_US`) : undefined);
    let trendData = cachedEntry ? (cachedEntry.data || cachedEntry) : null;
    if (!trendData && kw.metadata && typeof kw.metadata === 'object' && !Array.isArray(kw.metadata)) {
      trendData = kw.metadata.trends || kw.metadata.trends_data || kw.metadata.seasonality || kw.metadata.trend_series || null;
    }
    if (!trendData) continue;

    try {
      if (accumulateSeriesIntoWeeklyWave(compositeWeeklyWave, trendData)) trendsLoaded++;
    } catch (_) {}
  }

  return computeCompositeSeasonalitySummary(compositeWeeklyWave, trendsLoaded);
}
