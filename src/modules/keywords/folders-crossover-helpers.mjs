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
