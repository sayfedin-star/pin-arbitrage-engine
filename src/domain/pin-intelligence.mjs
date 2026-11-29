/**
 * src/domain/pin-intelligence.mjs
 *
 * Single Source of Truth (SSOT) Domain Intelligence Engine for:
 * 1. Visual Annotation Cleaning, Lemmatization & N-Gram Co-Occurrence Mining (1-Tag, 2-Tag, 3-Tag)
 * 2. Canonical Pin Title Derivation & Synthetic Garbage Title Rejection
 * 3. Rich 48-Field Pinterest Intelligence Metadata Preservation (Zero-Drop Treasure Capture)
 * 4. Cross-Pillar Shared Pin Freshness Gate (18-Hour Deduplication Shield for VPS Crawlers)
 */

export const IGNORED_INTERNAL_DOMAINS = [
  'pinterest.com',
  'www.pinterest.com',
  'pin.it',
  'uploaded by user',
  'localhost'
];

export const BLOCKED_TLD_SUFFIXES = [
  '.local',
  '.internal',
  '.lan',
  '.home',
  '.corp',
  '.test',
  '.example',
  '.invalid',
  '.arpa',
  '.onion',
  '.localhost'
];

const PLACEHOLDER_DOMAIN_TOKENS = new Set([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic',
  'unknown',
  'n/a',
  'none',
  'null',
  'undefined',
  'localhost'
]);

const ORGANIC_DOMAIN_TOKENS = new Set([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic'
]);

function extractCandidateHostname(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return '';
  try {
    if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
      cleaned = new URL(cleaned).hostname.toLowerCase();
    } else {
      cleaned = cleaned.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    }
  } catch (_) {
    cleaned = cleaned.replace(/^https?:\/\//, '').split('/')[0].split('?')[0].split('#')[0].split(':')[0];
  }
  return cleaned.replace(/^www\./, '').trim();
}

/**
 * Canonical domain normalizer SSOT.
 * Normalizes any domain or URL into a clean lowercase root host without 'www.'
 * Supports options:
 * - strictFqdn (boolean): when true, requires a valid FQDN with dot and alphabetic TLD
 * - preserveOrganic (boolean): when true, preserves 'uploaded by user' indicator
 * - excludeInternal (boolean): when true, rejects Pinterest/pinimg/internal/blocked-TLD domains
 * - fallbackUrl (string): optional secondary URL to extract host from when rawInput is empty/organic
 * - defaultFallback (string): fallback value when neither rawInput nor fallbackUrl yields a domain
 *
 * @param {string} rawInput
 * @param {object} [options={}]
 * @returns {string} Clean domain or fallback string
 */
export function normalizeCleanDomain(
  rawInput,
  {
    strictFqdn = false,
    preserveOrganic = false,
    excludeInternal = false,
    fallbackUrl = '',
    defaultFallback = ''
  } = {}
) {
  const tryNormalizeSingle = (val) => {
    if (!val || typeof val !== 'string') return { domain: '', isOrganic: false };
    const trimmed = val.trim().toLowerCase();
    if (!trimmed) return { domain: '', isOrganic: false };

    if (ORGANIC_DOMAIN_TOKENS.has(trimmed)) {
      return { domain: '', isOrganic: true };
    }
    if (excludeInternal && PLACEHOLDER_DOMAIN_TOKENS.has(trimmed)) {
      return { domain: '', isOrganic: false };
    }

    const cleaned = extractCandidateHostname(trimmed);
    if (!cleaned) return { domain: '', isOrganic: false };
    if (ORGANIC_DOMAIN_TOKENS.has(cleaned)) {
      return { domain: '', isOrganic: true };
    }

    if (excludeInternal) {
      if (PLACEHOLDER_DOMAIN_TOKENS.has(cleaned)) return { domain: '', isOrganic: false };
      if (
        IGNORED_INTERNAL_DOMAINS.includes(cleaned) ||
        IGNORED_INTERNAL_DOMAINS.some((d) => cleaned.endsWith('.' + d)) ||
        /(?:^|\.)pinterest\.[a-z.]+$/.test(cleaned) ||
        /(?:^|\.)pinimg\.[a-z.]+$/.test(cleaned)
      ) {
        return { domain: '', isOrganic: false };
      }
      if (BLOCKED_TLD_SUFFIXES.some((suffix) => cleaned === suffix.slice(1) || cleaned.endsWith(suffix))) {
        return { domain: '', isOrganic: false };
      }
    }

    if (strictFqdn) {
      if (!cleaned.includes('.') || cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) {
        return { domain: '', isOrganic: false };
      }
      if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(cleaned)) {
        return { domain: '', isOrganic: false };
      }
    }

    return { domain: cleaned, isOrganic: false };
  };

  const primary = tryNormalizeSingle(rawInput);
  if (primary.domain) return primary.domain;

  if (fallbackUrl) {
    const secondary = tryNormalizeSingle(fallbackUrl);
    if (secondary.domain) return secondary.domain;
    if (secondary.isOrganic && (preserveOrganic || (!strictFqdn && !excludeInternal))) {
      return 'uploaded by user';
    }
  }

  if (primary.isOrganic && (preserveOrganic || (!strictFqdn && !excludeInternal))) {
    return 'uploaded by user';
  }

  return defaultFallback;
}

const ANNOTATION_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'you', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can', 'her', 'his',
  'one', 'our', 'out', 'day', 'get', 'make', 'made', 'how', 'who', 'why', 'when',
  'where', 'which', 'their', 'there', 'been', 'will', 'would', 'could', 'should',
  'about', 'into', 'over', 'after', 'under', 'between', 'through', 'during', 'before',
  'some', 'such', 'than', 'too', 'very', 'just', 'more', 'most', 'other', 'new',
  'best', 'easy', 'quick', 'simple', 'great', 'good', 'free', 'pinterest', 'pin',
  'pins', 'board', 'boards', 'image', 'images', 'photo', 'photos', 'picture', 'pictures',
  'visit', 'site', 'website', 'link', 'click', 'read', 'blog', 'post', 'article',
  'page', 'view', 'discover', 'explore', 'find', 'save', 'share', 'follow', 'http',
  'https', 'www', 'com', 'org', 'net', 'html', 'php', 'null', 'undefined', 'none',
  'not_given', 'not-given', 'not given'
]);

const IRREGULAR_LEMMAS = new Map([
  ['berries', 'berry'],
  ['cherries', 'cherry'],
  ['strawberries', 'strawberry'],
  ['blueberries', 'blueberry'],
  ['raspberries', 'raspberry'],
  ['blackberries', 'blackberry'],
  ['cranberries', 'cranberry'],
  ['cookies', 'cookie'],
  ['brownies', 'brownie'],
  ['smoothies', 'smoothie'],
  ['pies', 'pie'],
  ['fries', 'fry'],
  ['potatoes', 'potato'],
  ['tomatoes', 'tomato'],
  ['heroes', 'hero'],
  ['loaves', 'loaf'],
  ['knives', 'knife'],
  ['leaves', 'leaf'],
  ['halves', 'half'],
  ['wives', 'wife'],
  ['lives', 'life'],
  ['shelves', 'shelf'],
  ['wolves', 'wolf'],
  ['calves', 'calf'],
  ['scarves', 'scarf'],
  ['children', 'child'],
  ['women', 'woman'],
  ['men', 'man'],
  ['teeth', 'tooth'],
  ['feet', 'foot'],
  ['geese', 'goose'],
  ['mice', 'mouse'],
  ['dishes', 'dish'],
  ['watches', 'watch'],
  ['boxes', 'box'],
  ['lunches', 'lunch'],
  ['olives', 'olive'],
  ['cloves', 'clove'],
  ['gloves', 'glove'],
  ['chives', 'chive'],
  ['doves', 'dove'],
  ['stoves', 'stove'],
  ['groves', 'grove'],
  ['sleeves', 'sleeve'],
  ['caves', 'cave'],
  ['waves', 'wave'],
  ['curves', 'curve'],
  ['brunches', 'brunch'],
  ['sandwiches', 'sandwich'],
  ['peaches', 'peach'],
  ['batches', 'batch'],
  ['sauces', 'sauce'],
  ['spices', 'spice'],
  ['slices', 'slice'],
  ['juices', 'juice'],
  ['recipes', 'recipe'],
  ['ideas', 'idea'],
  ['styles', 'style'],
  ['designs', 'design'],
  ['outfits', 'outfit'],
  ['dresses', 'dress'],
  ['glasses', 'glass'],
  ['classes', 'class'],
  ['bushes', 'bush'],
  ['brushes', 'brush'],
  ['shoes', 'shoe'],
  ['canoes', 'canoe'],
  ['horseshoes', 'horseshoe'],
  ['toes', 'toe']
]);

const KEEP_S_WORDS = new Set([
  'glass', 'dress', 'class', 'grass', 'brass', 'pass', 'mass', 'bass', 'gas',
  'canvas', 'christmas', 'xmas', 'texas', 'vegas', 'paris', 'hummus', 'asparagus',
  'couscous', 'citrus', 'hibiscus', 'cactus', 'octopus', 'status', 'focus',
  'bonus', 'lotus', 'virus', 'genius', 'radius', 'census', 'chorus', 'circus',
  'clothes', 'pants', 'jeans', 'shorts', 'tights', 'leggings', 'scissors',
  'sunglasses', 'stairs', 'outdoors', 'indoors', 'athletics',
  'gymnastics', 'politics', 'economics', 'mathematics', 'physics', 'ethics',
  'news', 'series', 'species', 'means', 'lens', 'mess', 'stress', 'press',
  'success', 'process', 'access', 'address', 'express', 'mattress', 'waitress',
  'actress', 'princess', 'hostess', 'goddess', 'fitness', 'wellness', 'business',
  'darkness', 'kindness', 'happiness', 'illness', 'weakness', 'witness', 'awareness',
  'grits', 'tapas'
]);

const WORD_LEMMA_CACHE = new Map();
const ANNOTATION_TAG_CACHE = new Map();

/**
 * Normalizes a single lowercase English word token to its singular lemma.
 * @param {string} word
 * @returns {string}
 */
export function normalizeWordLemma(word) {
  if (!word || typeof word !== 'string') return '';
  const cached = WORD_LEMMA_CACHE.get(word);
  if (cached !== undefined) return cached;

  const clean = word.toLowerCase().trim().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  let result = clean;
  if (clean.length <= 2) {
    result = clean;
  } else if (IRREGULAR_LEMMAS.has(clean)) {
    result = IRREGULAR_LEMMAS.get(clean);
  } else if (KEEP_S_WORDS.has(clean)) {
    result = clean;
  } else if (clean.endsWith('ies') && clean.length > 4) {
    result = clean.slice(0, -3) + 'y';
  } else if (clean.endsWith('ves') && clean.length > 4) {
    const stem = clean.slice(0, -3);
    if (stem.endsWith('kni') || stem.endsWith('wi') || stem.endsWith('li')) {
      result = stem + 'fe';
    } else if (/(?:loa|lea|hal|shel|wol|cal|scar|thie|el|shea|hoo|sel|roo)$/.test(stem)) {
      result = stem + 'f';
    } else {
      result = clean.slice(0, -1);
    }
  } else if (clean.endsWith('oes') && clean.length > 4) {
    result = clean.slice(0, -2);
  } else if ((clean.endsWith('ches') || clean.endsWith('shes') || clean.endsWith('xes') || clean.endsWith('zes') || clean.endsWith('sses')) && clean.length > 4) {
    result = clean.slice(0, -2);
  } else if (clean.endsWith('s') && !clean.endsWith('ss') && !clean.endsWith('us') && !clean.endsWith('is') && clean.length > 3) {
    result = clean.slice(0, -1);
  }

  if (WORD_LEMMA_CACHE.size < 25000) {
    WORD_LEMMA_CACHE.set(word, result);
  }
  return result;
}

/**
 * Normalizes a multi-word visual annotation tag.
 * Supports both display-ready Title Case and canonical lemmatized key for deduplication.
 * @param {string} rawTag
 * @param {object} [options]
 * @param {boolean} [options.lemmatize=false]
 * @returns {string}
 */
export const CORRUPTED_OBJECT_STRING_RE = /^\[object\s+[^\]]+\]$/i;

export function normalizeAnnotationTag(rawTag, { lemmatize = false } = {}) {
  if (!rawTag) return '';
  const str = typeof rawTag === 'string'
    ? rawTag
    : (rawTag?.name || rawTag?.label || rawTag?.display || rawTag?.tag || rawTag?.term || rawTag?.text || '');
  if (!str || typeof str !== 'string') return '';
  if (CORRUPTED_OBJECT_STRING_RE.test(str.trim())) return '';

  const cacheKey = `${lemmatize ? '1' : '0'}:${str}`;
  const cached = ANNOTATION_TAG_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const cleaned = str
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#@!$%^&*()_+={}[\]|\\:;"'<>,.?/~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!cleaned || cleaned.length < 2 || cleaned.length > 65 || /^\d+$/.test(cleaned) || ANNOTATION_STOPWORDS.has(cleaned) || cleaned === 'object object') {
    if (ANNOTATION_TAG_CACHE.size < 30000) ANNOTATION_TAG_CACHE.set(cacheKey, '');
    return '';
  }

  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) {
    if (ANNOTATION_TAG_CACHE.size < 30000) ANNOTATION_TAG_CACHE.set(cacheKey, '');
    return '';
  }

  let result;
  if (lemmatize) {
    const lemmas = tokens
      .map(t => normalizeWordLemma(t))
      .filter(t => t.length >= 2 && !ANNOTATION_STOPWORDS.has(t));
    result = lemmas.join(' ').trim();
  } else {
    result = tokens.join(' ').trim();
  }

  if (ANNOTATION_TAG_CACHE.size < 30000) {
    ANNOTATION_TAG_CACHE.set(cacheKey, result);
  }
  return result;
}

/**
 * Converts a lowercase annotation tag to clean Title Case for UI display.
 * @param {string} tag
 * @returns {string}
 */
export function formatTagTitleCase(tag) {
  if (!tag || typeof tag !== 'string') return '';
  return tag
    .trim()
    .split(/\s+/)
    .map(w => w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '')
    .join(' ');
}

/**
 * Canonical SSOT sanitizer for `visual_annotations` written to or read from `universal_master_pins`.
 * - Accepts arrays of strings or objects (`{ name, label, display, tag, term, text }`), JSON strings, or `{ tags: [...] }`.
 * - Rejects JS coercion artifacts (`[object Object]`, `[object ...]`), placeholders (`not-given`), and tags < 2 chars.
 * - Case-insensitively deduplicates while preserving original display casing and ordering.
 *
 * @param {any} rawInput
 * @param {object} [options]
 * @param {number} [options.maxItems=15]
 * @returns {string[]}
 */
export function sanitizeVisualAnnotations(rawInput, { maxItems = 15 } = {}) {
  if (!rawInput) return [];

  let list = [];
  if (Array.isArray(rawInput)) {
    list = rawInput;
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed || trimmed === '[]' || trimmed === '{}' || trimmed === 'null') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {
        list = [];
      }
    } else if (!CORRUPTED_OBJECT_STRING_RE.test(trimmed)) {
      list = trimmed.split(',').map((s) => s.trim());
    }
  } else if (typeof rawInput === 'object') {
    if (Array.isArray(rawInput.tags)) {
      list = rawInput.tags;
    } else if (Array.isArray(rawInput.visual_annotations)) {
      list = rawInput.visual_annotations;
    } else if (Array.isArray(rawInput.annotations)) {
      list = rawInput.annotations;
    }
  }

  const seenLower = new Set();
  const out = [];
  const cap = Math.max(1, Number(maxItems) || 15);

  for (const item of list) {
    if (item == null) continue;
    let text = '';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (typeof item === 'object') {
      const candidate = item.name ?? item.label ?? item.display ?? item.tag ?? item.term ?? item.text ?? item.display_label ?? '';
      if (typeof candidate === 'string') {
        text = candidate.trim();
      }
    }
    if (!text || text.length < 2) continue;
    if (CORRUPTED_OBJECT_STRING_RE.test(text)) continue;
    const lower = text.toLowerCase().replace(/\s+/g, ' ');
    if (
      lower.includes('not-given') ||
      lower.includes('not given') ||
      lower === 'object object' ||
      lower === 'null' ||
      lower === 'undefined'
    ) {
      continue;
    }
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    out.push(text);
    if (out.length >= cap) break;
  }

  return out;
}

/**
 * Extracts and deduplicates clean visual annotations from any raw DB column or JSON string/array.
 * Strictly isolates authentic Pinterest visual_annotations (never mixes title words).
 *
 * @param {any} rawInput - Array, JSON string, or pin row object
 * @param {object} [options]
 * @param {boolean} [options.lemmatizeDedupe=true] - Deduplicate plural/singular variants while keeping clean display label
 * @param {boolean} [options.titleCase=false] - Return tags in Title Case
 * @param {number} [options.limit=20] - Max annotations per pin
 * @returns {string[]}
 */
export function extractCanonicalAnnotations(rawInput, { lemmatizeDedupe = true, titleCase = false, limit = 20 } = {}) {
  if (!rawInput) return [];

  let list = [];
  if (Array.isArray(rawInput)) {
    list = rawInput;
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed || trimmed === '[]' || trimmed === '{}' || trimmed === 'null') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {
        list = trimmed.replace(/^\[|\]$/g, '').split(',').map(s => s.replace(/^["']|["']$/g, '').trim());
      }
    } else {
      list = trimmed.split(',').map(s => s.trim());
    }
  } else if (typeof rawInput === 'object') {
    const candidate = rawInput.visual_annotations || rawInput.annotations || rawInput.metadata?.visual_annotations;
    if (candidate && candidate !== rawInput) {
      return extractCanonicalAnnotations(candidate, { lemmatizeDedupe, titleCase, limit });
    }
  }

  const seenKeys = new Set();
  const output = [];

  for (const item of list) {
    const norm = normalizeAnnotationTag(item, { lemmatize: false });
    if (!norm) continue;
    const dedupeKey = lemmatizeDedupe
      ? (normalizeAnnotationTag(norm, { lemmatize: true }) || norm)
      : norm;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    output.push(titleCase ? formatTagTitleCase(norm) : norm);
    if (output.length >= limit) break;
  }

  return output;
}

/**
 * Checks whether a pin title is missing, numeric-only, or synthetic scraper boilerplate.
 * @param {string} rawTitle
 * @param {string|number} [pinId]
 * @returns {boolean}
 */
export function isSyntheticGarbageTitle(rawTitle, pinId = '') {
  if (!rawTitle || typeof rawTitle !== 'string') return true;
  const t = rawTitle.trim();
  if (!t || t.length < 3) return true;
  const lower = t.toLowerCase();

  if (pinId && lower === String(pinId).trim().toLowerCase()) return true;
  if (/^\d+$/.test(t)) return true;
  if (/^https?:\/\//i.test(t)) return true;

  if (/^(untitled(\s+pin)?|pin(\s*#?\s*\w+)?|pinterest(\s+pin)?(\s+idea)?|pinterest\s+visual\s+guide|not[\s_-]?given|null|undefined|n\/a|none|image|photo)$/i.test(lower)) {
    return true;
  }
  if (/^discover\s+(more\s+)?ideas/i.test(lower)) return true;
  if (/\b(inspiration|idea)\s*$/i.test(lower) && t.split(/\s+/).length <= 3) return true;

  return false;
}

/**
 * Derives a clean, human-readable title for a pin using a deterministic 5-tier waterfall:
 * 1. Authentic `pin.title` or `metadata.seo_title` / `metadata.rich_metadata.title`
 * 2. Clean URL path slug from `destination_url` / `link`
 * 3. First sentence of `alt_text` or `description`
 * 4. Top 3 `visual_annotations` joined in Title Case
 * 5. Domain fallback (`{Domain} Visual Pin`)
 *
 * @param {object} pin
 * @returns {string}
 */
export function resolveCanonicalPinTitle(pin) {
  if (!pin || typeof pin !== 'object') return 'Pinterest Pin';
  const pinId = pin.pin_id || pin.id || '';
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};

  // Tier 1: Direct Title or Rich SEO Title
  const candidates = [
    pin.title,
    meta.seo_title,
    meta.rich_metadata?.title,
    meta.rich_metadata?.article_title,
    meta.grid_title
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === 'string') {
      const cleaned = cand
        .replace(/\s*\|\s*Pinterest\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!isSyntheticGarbageTitle(cleaned, pinId)) {
        return cleaned.slice(0, 140);
      }
    }
  }

  // Tier 2: Destination URL Slug
  const rawUrl = pin.destination_url || pin.link || meta.tracked_link || meta.utm_link || '';
  if (rawUrl && typeof rawUrl === 'string' && rawUrl.startsWith('http')) {
    try {
      const u = new URL(rawUrl);
      const segments = u.pathname
        .split('/')
        .map(s => s.trim())
        .filter(s => s && !/^(index|home|page|post|blog|p|pin|article|category|tag|archives|\d+)(\.[a-z0-9]+)?$/i.test(s));
      const lastSeg = segments[segments.length - 1];
      if (lastSeg) {
        const slugText = decodeURIComponent(lastSeg)
          .replace(/\.[a-z0-9]{2,5}$/i, '')
          .replace(/[-_]+/g, ' ')
          .replace(/\b\d{4,}\b/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (slugText.length >= 5 && slugText.split(' ').length >= 2 && !isSyntheticGarbageTitle(slugText, pinId)) {
          return formatTagTitleCase(slugText).slice(0, 120);
        }
      }
    } catch (_) {}
  }

  // Tier 3: Alt Text or Description First Sentence
  const descCandidates = [
    pin.alt_text,
    pin.seo_alt_text,
    meta.alt_text,
    pin.description,
    meta.description
  ];
  for (const rawDesc of descCandidates) {
    if (rawDesc && typeof rawDesc === 'string') {
      const firstClause = rawDesc
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/#\S+/g, '')
        .split(/[.!?\n|]/)[0]
        .replace(/\s+/g, ' ')
        .trim();
      if (firstClause.length >= 6 && !isSyntheticGarbageTitle(firstClause, pinId)) {
        return firstClause.slice(0, 120);
      }
    }
  }

  // Tier 4: Visual Annotations Synthesis
  const tags = extractCanonicalAnnotations(pin, { lemmatizeDedupe: true, titleCase: true, limit: 3 });
  if (tags.length > 0) {
    return tags.join(' • ');
  }

  // Tier 5: Domain or Creator Handle Fallback
  const domain = String(pin.domain || pin.link_domain || '').trim();
  if (domain && !domain.includes('pinterest.')) {
    return `${domain} Pin`;
  }
  const creator = String(pin.creator_username || pin.account_username || '').trim();
  if (creator) {
    return `@${creator.replace(/^@/, '')} Pin`;
  }
  return pinId ? `Pin #${String(pinId).slice(0, 10)}` : 'Pinterest Pin';
}

/**
 * Mines 1-Tag Power Leaders, 2-Tag Crossovers, and 3-Tag Triplets from a list of pins.
 * Guarantees consistent mathematical co-occurrence scoring across /pulse and /folders.
 *
 * @param {Array<object>} pins
 * @param {object} [options]
 * @param {number} [options.minPairPins=2]
 * @param {number} [options.minTripletPins=2]
 * @param {number} [options.maxResults=60]
 * @returns {{ singleTags: Array<object>, tagPairs: Array<object>, tagTriplets: Array<object> }}
 */
export function mineAnnotationNGrams(pins = [], { minPairPins = 2, minTripletPins = 2, maxResults = 60 } = {}) {
  const singleMap = new Map();
  const pairMap = new Map();
  const tripletMap = new Map();
  const parsedPins = [];

  for (const pin of (pins || [])) {
    if (!pin) continue;
    const rawTags = extractCanonicalAnnotations(pin, { lemmatizeDedupe: true, titleCase: false, limit: 8 });
    if (rawTags.length === 0) continue;

    const tagObjs = rawTags.map(raw => ({
      raw,
      key: normalizeAnnotationTag(raw, { lemmatize: true }) || raw,
      display: formatTagTitleCase(raw)
    })).sort((a, b) => a.key.localeCompare(b.key));

    const rawVel = Number(pin.daily_save_velocity ?? pin.velocity ?? pin.gain ?? 0);
    const vel = Number.isFinite(rawVel) ? Math.max(0, rawVel) : 0;
    const rawSaves = Number(pin.save_count ?? pin.saves ?? 0);
    const saves = Number.isFinite(rawSaves) ? Math.max(0, rawSaves) : 0;
    const kwList = Array.isArray(pin.keywords)
      ? pin.keywords
      : (pin.keyword ? [pin.keyword] : []);

    parsedPins.push({ pin, tagObjs, vel, saves, kwList });

    // Pass 1: 1-Tag frequency & velocity aggregation
    for (const t of tagObjs) {
      let entry = singleMap.get(t.key);
      if (!entry) {
        entry = {
          tag: t.display,
          raw_tag: t.raw,
          lemma_key: t.key,
          pin_count: 0,
          total_velocity: 0,
          total_saves: 0,
          keywords_set: new Set(),
          sample_pins: []
        };
        singleMap.set(t.key, entry);
      }
      entry.pin_count += 1;
      entry.total_velocity += vel;
      entry.total_saves += saves;
      for (const kw of kwList) if (kw) entry.keywords_set.add(String(kw));
      if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
    }
  }

  // Pass 2: 2-Tag Pairs & 3-Tag Triplets (rank tags by global velocity/frequency before capping triplets)
  for (const { pin, tagObjs, vel, saves, kwList } of parsedPins) {
    if (tagObjs.length >= 2) {
      for (let i = 0; i < tagObjs.length; i++) {
        for (let j = i + 1; j < tagObjs.length; j++) {
          const t1 = tagObjs[i];
          const t2 = tagObjs[j];
          const key = `${t1.key}|||${t2.key}`;
          let entry = pairMap.get(key);
          if (!entry) {
            entry = {
              pair: `${t1.display} + ${t2.display}`,
              tags: [t1.display, t2.display],
              raw_tags: [t1.raw, t2.raw],
              pin_count: 0,
              total_velocity: 0,
              total_saves: 0,
              keywords_set: new Set(),
              sample_pins: []
            };
            pairMap.set(key, entry);
          }
          entry.pin_count += 1;
          entry.total_velocity += vel;
          entry.total_saves += saves;
          for (const kw of kwList) if (kw) entry.keywords_set.add(String(kw));
          if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
        }
      }
    }

    if (tagObjs.length >= 3) {
      const topTags = [...tagObjs]
        .sort((a, b) => {
          const sa = singleMap.get(a.key);
          const sb = singleMap.get(b.key);
          return ((sb?.pin_count || 0) - (sa?.pin_count || 0))
            || ((sb?.total_velocity || 0) - (sa?.total_velocity || 0))
            || a.key.localeCompare(b.key);
        })
        .slice(0, 6)
        .sort((a, b) => a.key.localeCompare(b.key));

      for (let i = 0; i < topTags.length; i++) {
        for (let j = i + 1; j < topTags.length; j++) {
          for (let k = j + 1; k < topTags.length; k++) {
            const t1 = topTags[i];
            const t2 = topTags[j];
            const t3 = topTags[k];
            const key = `${t1.key}|||${t2.key}|||${t3.key}`;
            let entry = tripletMap.get(key);
            if (!entry) {
              entry = {
                triplet: `${t1.display} + ${t2.display} + ${t3.display}`,
                tags: [t1.display, t2.display, t3.display],
                raw_tags: [t1.raw, t2.raw, t3.raw],
                pin_count: 0,
                total_velocity: 0,
                total_saves: 0,
                keywords_set: new Set(),
                sample_pins: []
              };
              tripletMap.set(key, entry);
            }
            entry.pin_count += 1;
            entry.total_velocity += vel;
            entry.total_saves += saves;
            for (const kw of kwList) if (kw) entry.keywords_set.add(String(kw));
            if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
          }
        }
      }
    }
  }

  const finalize = (map, minPins) =>
    Array.from(map.values())
      .filter(e => e.pin_count >= minPins)
      .map(e => ({
        ...e,
        total_velocity: Number(e.total_velocity.toFixed(1)),
        avg_velocity: Number((e.total_velocity / Math.max(1, e.pin_count)).toFixed(1)),
        keyword_count: e.keywords_set.size,
        keywords: Array.from(e.keywords_set).slice(0, 10),
        keywords_set: undefined
      }))
      .sort((a, b) => (b.total_velocity - a.total_velocity) || (b.pin_count - a.pin_count) || (b.total_saves - a.total_saves))
      .slice(0, maxResults);

  return {
    singleTags: finalize(singleMap, 1),
    tagPairs: finalize(pairMap, minPairPins),
    tagTriplets: finalize(tripletMap, minTripletPins)
  };
}

/**
 * Preserves all 30+ high-value Pinterest algorithmic and forensic fields extracted by
 * `src/core/pinterest/index.mjs` (`formatPin` / `enrichPinSavesAndCreatedAt`) so zero scraped
 * intelligence is ever discarded during DB upserts.
 *
 * @param {object} pin - Raw or formatted pin object from scraper
 * @param {object} [existingMeta] - Optional existing metadata object to merge with
 * @returns {object} Sanitized JSON-serializable metadata object
 */
const BLOATED_METADATA_BLOB_KEYS = [
  'rich_metadata',
  'story_pin_data',
  'carousel_data',
  'embed_data',
  'native_pin_stats',
  'pin_join_annotations',
  'shopping_data',
  'videos',
  'images',
  'raw_pin'
];

function isPlainRecord(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isEmptyIncomingMetaValue(val) {
  if (val === undefined || val === null || val === '') return true;
  if (Array.isArray(val) && val.length === 0) return true;
  if (isPlainRecord(val) && Object.keys(val).length === 0) return true;
  return false;
}

function normalizeReactionBreakdownObject(raw) {
  if (!isPlainRecord(raw)) return null;
  const clean = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) {
      clean[String(k)] = Math.round(n);
      count++;
    }
  }
  return count > 0 ? clean : null;
}

function sumReactionBreakdown(obj) {
  if (!isPlainRecord(obj)) return 0;
  return Object.entries(obj).reduce((acc, [k, v]) => {
    if (k === 'total') return acc;
    const n = Number(v);
    return acc + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
  }, 0);
}

function slimVisualObjects(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const label = typeof item === 'string'
      ? item.trim()
      : String(item?.label || item?.name || item?.title || '').trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: label.slice(0, 80) });
    if (out.length >= 15) break;
  }
  return out.length > 0 ? out : null;
}

function slimAnnotationsWithLinks(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || item.label || '').trim().slice(0, 80);
    if (!name) continue;
    const entry = { name };
    if (item.idea_id) entry.idea_id = String(item.idea_id).slice(0, 64);
    if (item.url) entry.url = String(item.url).slice(0, 240);
    out.push(entry);
    if (out.length >= 15) break;
  }
  return out.length > 0 ? out : null;
}

function slimSeoRelatedInterests(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const name = item.trim().slice(0, 80);
      if (name) out.push({ name });
    } else if (item && typeof item === 'object') {
      const name = String(item.name || item.label || '').trim().slice(0, 80);
      if (!name) continue;
      const entry = { name };
      if (item.url) entry.url = String(item.url).slice(0, 240);
      out.push(entry);
    }
    if (out.length >= 15) break;
  }
  return out.length > 0 ? out : null;
}

export function buildRichPinMetadataPayload(pin = {}, existingMeta = {}) {
  const base = isPlainRecord(existingMeta) ? { ...existingMeta } : {};
  const incomingMeta = isPlainRecord(pin?.metadata) ? pin.metadata : {};

  // Non-clobbering merge: never allow empty/null incoming values to wipe richer existing keys
  const merged = { ...base };
  for (const [k, v] of Object.entries(incomingMeta)) {
    if (isEmptyIncomingMetaValue(v) && !isEmptyIncomingMetaValue(merged[k])) {
      continue;
    }
    if (v !== undefined) {
      merged[k] = v;
    }
  }

  const assignIfDefined = (key, val) => {
    if (val !== undefined && val !== null && val !== '') {
      merged[key] = val;
    }
  };

  const candidateMethods = [
    pin.creation_method,
    pin.method,
    pin.scrape_method,
    incomingMeta.creation_method,
    incomingMeta.method,
    base.creation_method,
    base.method
  ].filter(m => m && typeof m === 'string' && m.trim().length > 0);

  const resolvedMethod = candidateMethods.find(m => {
    const clean = m.trim().toLowerCase();
    return clean !== 'pinterest_platform' && clean !== 'unhydrated_stub' && clean !== 'scraped';
  })
    || candidateMethods.find(m => {
      const clean = m.trim().toLowerCase();
      return clean !== 'unhydrated_stub' && clean !== 'scraped';
    })
    || candidateMethods.find(m => m.trim().toLowerCase() !== 'unhydrated_stub')
    || candidateMethods[0]
    || 'pinterest_platform';

  const isUnhydratedStub =
    pin.is_hydrated === false ||
    String(pin.creation_method || pin.method || '').trim().toLowerCase() === 'unhydrated_stub';

  merged.creation_method = resolvedMethod;
  merged.method = resolvedMethod;
  merged.is_product = isUnhydratedStub
    ? Boolean(base.is_product || incomingMeta.is_product || pin.is_product)
    : Boolean(pin.is_product ?? incomingMeta.is_product ?? base.is_product ?? false);
  merged.is_video = isUnhydratedStub
    ? Boolean(base.is_video || incomingMeta.is_video || pin.is_video)
    : Boolean(pin.is_video ?? incomingMeta.is_video ?? base.is_video ?? false);

  // Preserve plain breakdown object strictly in `metadata.reactions` (never overwrite with scalar)
  // and store scalar total in `metadata.reaction_count`.
  const reactionsObj =
    normalizeReactionBreakdownObject(pin.reactions) ||
    normalizeReactionBreakdownObject(pin.reaction_counts) ||
    normalizeReactionBreakdownObject(incomingMeta.reactions) ||
    normalizeReactionBreakdownObject(incomingMeta.reaction_counts) ||
    normalizeReactionBreakdownObject(base.reactions) ||
    {};

  const candidateReactionTotals = [
    pin.total_reaction_count,
    pin.reaction_count,
    typeof pin.reactions === 'number' ? pin.reactions : null,
    incomingMeta.reaction_count,
    typeof incomingMeta.reactions === 'number' ? incomingMeta.reactions : null,
    sumReactionBreakdown(reactionsObj) || null,
    base.reaction_count,
    typeof base.reactions === 'number' ? base.reactions : null
  ];
  let resolvedReactionCount = 0;
  for (const cand of candidateReactionTotals) {
    if (cand === null || cand === undefined || cand === '') continue;
    const n = Number(cand);
    if (Number.isFinite(n) && n >= 0) {
      resolvedReactionCount = Math.round(n);
      break;
    }
  }
  merged.reactions = reactionsObj;
  merged.reaction_count = resolvedReactionCount;

  // Preserve live velocity & deltas inside metadata as well for backward-compatible JSONB readers
  assignIfDefined('save_count', pin.save_count ?? pin.saves);
  assignIfDefined('repin_count', pin.repin_count ?? pin.repins);
  assignIfDefined('comment_count', pin.comment_count ?? pin.comments);
  assignIfDefined('share_count', pin.share_count ?? pin.shares);
  assignIfDefined('daily_save_velocity', pin.daily_save_velocity ?? pin.velocity);
  assignIfDefined('delta_saves_24h', pin.delta_saves_24h);
  assignIfDefined('delta_repins_24h', pin.delta_repins_24h);

  // Preserve slim high-value Pinterest intelligence fields (excluding multi-MB TOAST blobs)
  const treasureKeys = [
    'is_repin',
    'origin_pinner',
    'via_pinner',
    'domain_official_user',
    'creator_id',
    'creator_full_name',
    'creator_follower_count',
    'creator_is_verified_merchant',
    'board_id',
    'board_url',
    'board_category',
    'board_pin_count',
    'board_follower_count',
    'board_is_collaborative',
    'board_collaborated_by',
    'board_order_modified_at',
    'image_signature',
    'image_dimensions',
    'aspect_ratio',
    'seo_canonical_domain',
    'seo_breadcrumbs',
    'seo_noindex_reason',
    'visibility',
    'is_go_linkless',
    'is_whitelisted_for_tried_it',
    'is_promoted',
    'is_eligible_for_pdp',
    'category_breadcrumbs',
    'top_interest_id',
    'canonical_pin_id',
    'tracked_link',
    'utm_link',
    'shopping_flags',
    'deep_dna_checked_at'
  ];

  for (const key of treasureKeys) {
    const val = pin[key] !== undefined ? pin[key] : incomingMeta[key];
    if (val !== undefined && val !== null && val !== '') {
      if (Array.isArray(val) && val.length === 0) continue;
      if (isPlainRecord(val) && Object.keys(val).length === 0) continue;
      merged[key] = val;
    }
  }

  // Cap high-cardinality arrays into slim UI-compatible payloads
  const slimVisual = slimVisualObjects(pin.visual_objects ?? incomingMeta.visual_objects ?? merged.visual_objects);
  if (slimVisual) merged.visual_objects = slimVisual;
  else delete merged.visual_objects;

  const slimAnnLinks = slimAnnotationsWithLinks(pin.annotations_with_links ?? incomingMeta.annotations_with_links ?? merged.annotations_with_links);
  if (slimAnnLinks) merged.annotations_with_links = slimAnnLinks;
  else delete merged.annotations_with_links;

  const slimSeoInterests = slimSeoRelatedInterests(pin.seo_related_interests ?? incomingMeta.seo_related_interests ?? merged.seo_related_interests);
  if (slimSeoInterests) merged.seo_related_interests = slimSeoInterests;
  else delete merged.seo_related_interests;

  // Strip multi-MB TOAST bloat keys (reclaiming ~51.21 MB on universal_master_pins)
  for (const blobKey of BLOATED_METADATA_BLOB_KEYS) {
    delete merged[blobKey];
  }

  // Omit duplicated scalar text fields when identical to top-level pin columns (and cap kept snippets)
  const topTitle = typeof pin.title === 'string' ? pin.title.trim() : '';
  const topDesc = typeof pin.description === 'string' ? pin.description.trim() : '';
  const topAlt = typeof pin.alt_text === 'string' ? pin.alt_text.trim() : '';

  if (typeof merged.title === 'string' && (!merged.title.trim() || merged.title.trim() === topTitle)) {
    delete merged.title;
  }
  if (typeof merged.description === 'string' && (!merged.description.trim() || merged.description.trim() === topDesc)) {
    delete merged.description;
  }
  if (typeof merged.alt_text === 'string' && (!merged.alt_text.trim() || merged.alt_text.trim() === topAlt)) {
    delete merged.alt_text;
  }
  for (const textKey of ['seo_title', 'seo_description']) {
    const incomingText = pin[textKey] ?? incomingMeta[textKey] ?? merged[textKey];
    if (typeof incomingText === 'string') {
      const trimmed = incomingText.trim();
      const dupesTop = (textKey === 'seo_title' && trimmed === topTitle) || (textKey === 'seo_description' && trimmed === topDesc);
      if (!trimmed || dupesTop) {
        delete merged[textKey];
      } else {
        merged[textKey] = trimmed.slice(0, 300);
      }
    }
  }

  return merged;
}

/**
 * Shared Pin Freshness Gate for VPS Crawlers:
 * Determines whether a pin has already been deeply scraped within `maxAgeHours` (default 18h)
 * in `universal_master_pins`, allowing Keyword, Creator, and Related crawlers to share
 * freshly scraped pin data without sending duplicate HTTP requests to Pinterest.
 *
 * @param {object} masterRow - Row from `universal_master_pins`
 * @param {number} [maxAgeHours=18] - Freshness window in hours
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean} True if pin is fresh and has valid metrics/annotations
 */
export function shouldSkipFreshPinEnrichment(masterRow, maxAgeHours = 18, nowMs = Date.now()) {
  if (!masterRow || typeof masterRow !== 'object') return false;
  if (masterRow.is_hydrated === false || masterRow.creation_method === 'unhydrated_stub') return false;

  const tsRaw = masterRow.last_scraped_at || masterRow.crawled_at || masterRow.updated_at;
  if (!tsRaw) return false;
  const tsMs = new Date(tsRaw).getTime();
  if (!Number.isFinite(tsMs) || tsMs <= 0) return false;

  const ageHours = (nowMs - tsMs) / (1000 * 3600);
  if (ageHours < 0 || ageHours > maxAgeHours) return false;

  const rawSaves = masterRow.save_count ?? masterRow.saves ?? masterRow.metadata?.save_count ?? null;
  const hasValidSaves =
    rawSaves !== null &&
    rawSaves !== undefined &&
    String(rawSaves).trim() !== '' &&
    Number.isFinite(Number(rawSaves)) &&
    Number(rawSaves) >= 0;
  if (!hasValidSaves) return false;

  if (Number(rawSaves) === 0 && !masterRow.is_hydrated && !masterRow.is_deep_hydrated && !masterRow.has_explicit_saves) {
    return false;
  }

  const hasCreatedDate = Boolean(masterRow.created_at_pinterest || masterRow.created_at || masterRow.metadata?.created_at_pinterest);
  if (!hasCreatedDate) return false;

  const imgSig = String(masterRow.image_signature || masterRow.metadata?.image_signature || '').trim();
  const annotations = extractCanonicalAnnotations(
    masterRow.visual_annotations || masterRow.annotations || masterRow.metadata?.visual_annotations,
    { limit: 1 }
  );
  return Boolean(imgSig.length > 0 || annotations.length > 0 || masterRow.has_visual_annotations === true);
}

/**
 * Dual-condition detector for Pinterest Aggregated Cluster / Clone Saves:
 * Flags surging pins whose save velocity is powered by visually identical clones across
 * Pinterest's aggregated image cluster rather than organic repins of this single Pin ID.
 *
 * Requires ALL three signals to avoid false positives from single-day snapshot jitter:
 * 1. daily_save_velocity >= 50
 * 2. delta_repins_24h / daily_save_velocity < 0.10
 * 3. save_count > 0 && repin_count / save_count < 0.25 (with explicit numeric repin_count)
 */
export function isAggregatedClusterPin(pin) {
  if (!pin || typeof pin !== 'object') return false;
  if (pin.is_aggregated_cluster === true) return true;

  const vel = Number(pin.daily_save_velocity ?? pin.delta_saves_24h ?? 0);
  if (!Number.isFinite(vel) || vel < 50) return false;

  const rawDeltaRepins = pin.delta_repins_24h;
  if (rawDeltaRepins === null || rawDeltaRepins === undefined || rawDeltaRepins === '') return false;
  const deltaRepinsNum = Number(rawDeltaRepins);
  if (!Number.isFinite(deltaRepinsNum) || deltaRepinsNum < 0) return false;
  if (deltaRepinsNum / vel >= 0.10) return false;

  const saveCount = Number(pin.save_count ?? pin.saves ?? 0);
  if (!Number.isFinite(saveCount) || saveCount <= 0) return false;

  const rawRepinCount = pin.repin_count ?? pin.repins;
  if (rawRepinCount === null || rawRepinCount === undefined || rawRepinCount === '') return false;
  const repinCount = Number(rawRepinCount);
  if (!Number.isFinite(repinCount) || repinCount < 0) return false;

  return (repinCount / saveCount) < 0.25;
}

