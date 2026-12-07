/**
 * Pure Folder Crossover & Title/Domain Helpers (`src/modules/keywords/folders-crossover-helpers.mjs`)
 *
 * Layer-2 pure helper leaf extracted from `folders-crossover.mjs` to break the
 * `folders-crossover.mjs <-> folders-crossover-builders.mjs` mutual cycle and decouple
 * `serp-crawler.mjs`, `serp-dossier-service.mjs`, `folders-crud.mjs`, and `routes/keywords.mjs`.
 */

import {
  normalizeAnnotationTag,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle,
  normalizeCleanDomain
} from '../../domain/pin-intelligence.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';

export function normalizeFolderMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw) && !(raw instanceof Date)) {
    return sanitizeWireMetadata(raw, { fallback: {} });
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '""' || trimmed === "''") return {};
    try {
      let parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) {}
      }
      return (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        ? sanitizeWireMetadata(parsed, { fallback: {} })
        : {};
    } catch (_) {
      return {};
    }
  }
  return {};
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

/**
 * Extracts authentic database rolling-window gains without fake extrapolation.
 */
export function extractAuthenticRowGains(row, safeNum) {
  const raw24h = row?.gains_24h ?? row?.delta_saves_24h;
  return {
    gains_5d: safeNum(row.gains_5d, null),
    gains_7d: safeNum(row.gains_7d, null),
    gains_10d: safeNum(row.gains_10d, null),
    gains_15d: safeNum(row.gains_15d, null),
    gains_24h: (raw24h != null && Number.isFinite(Number(raw24h))) ? Number(raw24h) : null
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
  if (row?.is_product === true || meta?.is_product === true) return 'Product Pin';
  if (row?.is_video === true || meta?.is_video === true) return 'Video Pin';
  const rawMethod = String(row?.creation_method || meta?.creation_method || '').trim().toLowerCase();
  const rawFmt = String(row?.format || meta?.format || '').trim().toLowerCase();
  if (row?.is_carousel === true || meta?.is_carousel === true || rawMethod.includes('carousel') || rawFmt.includes('carousel')) {
    return 'Carousel';
  }
  if (rawFmt.includes('product')) return 'Product Pin';
  if (rawFmt.includes('video')) return 'Video Pin';
  if (rawFmt.includes('idea') || rawFmt.includes('story') || rawMethod.includes('idea') || rawMethod.includes('story')) {
    return 'Idea Pin';
  }
  return 'Standard Image';
}

export function applyFailClosedPinAnchoring(p, { rr, repinWindowDegraded, todayStr, safeNum }) {
  const anchorDate = parseUtcDateStr(p._ws_anchor_date || p.pin_first_seen_at);
  const umpDiscoveredDate = parseUtcDateStr(p._first_discovered_at);
  const isDay1 = Boolean(anchorDate && anchorDate >= todayStr);
  const isSharedEarlier = Boolean(umpDiscoveredDate && anchorDate && umpDiscoveredDate < anchorDate);
  const elapsedDays = anchorDate ? diffUtcDays(todayStr, anchorDate) : null;
  const postAnchorDays = rr && rr.distinct_post_anchor_days != null ? Number(rr.distinct_post_anchor_days) : null;
  const postAnchorSpan = rr && rr.post_anchor_span_days != null ? Number(rr.post_anchor_span_days) : null;

  const nullAll24h = () => {
    p.daily_save_velocity = null;
    p.effective_velocity = null;
    p.daily_repin_velocity = null;
    p.delta_saves_24h = null;
    p.delta_repins_24h = null;
  };
  const nullAllRolling = () => {
    for (const w of [5, 7, 10, 15]) {
      p[`gains_${w}d`] = null;
      p[`repins_gains_${w}d`] = null;
    }
  };

  if (isDay1 || (isSharedEarlier && (repinWindowDegraded || !rr))) {
    nullAll24h();
    nullAllRolling();
  } else if (isSharedEarlier) {
    if (postAnchorDays === null || postAnchorDays < 2) {
      nullAll24h();
    } else {
      const wsVel = safeNum(rr.ws_daily_save_velocity, null);
      p.daily_save_velocity = wsVel;
      p.effective_velocity = wsVel;
      p.delta_saves_24h = safeNum(rr.ws_delta_saves_24h, wsVel);
      p.daily_repin_velocity = safeNum(rr.ws_daily_repin_velocity, null);
      p.delta_repins_24h = safeNum(rr.ws_delta_repins_24h, null);
    }
    for (const w of [5, 7, 10, 15]) {
      const eligible = (elapsedDays === null || elapsedDays >= w) && postAnchorSpan !== null && postAnchorSpan >= w;
      p[`gains_${w}d`] = eligible ? safeNum(rr[`ws_gains_${w}d`], null) : null;
      p[`repins_gains_${w}d`] = eligible ? safeNum(rr[`repins_${w}d`], null) : null;
    }
  } else {
    if (postAnchorDays !== null && postAnchorDays < 2) {
      nullAll24h();
    }
    for (const w of [5, 7, 10, 15]) {
      const blocked = (elapsedDays !== null && elapsedDays < w) || (postAnchorSpan !== null && postAnchorSpan < w);
      if (blocked) {
        p[`gains_${w}d`] = null;
        p[`repins_gains_${w}d`] = null;
      } else if (rr) {
        p[`repins_gains_${w}d`] = safeNum(rr[`repins_${w}d`], null);
      }
    }
  }

  p.velocity_source = (p.daily_save_velocity != null && p.daily_save_velocity > 0)
    ? 'saves'
    : ((p.delta_repins_24h != null && p.delta_repins_24h > 0) ? 'repins' : 'saves');
  delete p._ws_anchor_date;
  delete p._first_discovered_at;
}
