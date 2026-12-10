/**
 * src/domain/pin-intelligence-meta.mjs
 *
 * Rich 48-field metadata payload builder, 18h shared pin freshness gate,
 * and aggregated cluster save detector (`< 375 LOC`).
 * Re-exported via `src/domain/pin-intelligence.mjs`.
 */

import { parseStrictFiniteNumber as toFiniteNumOrNull } from '../lib/validators.mjs';
import { toSafePrimitiveString } from './normalizers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from './pin-format.mjs';
import { extractCanonicalAnnotations } from './pin-intelligence-titles.mjs';
import { isRedundantOrTruncatedSeoDescription } from './pin-title-engine.mjs';

export const DEEP_DNA_RECHECK_WINDOW_MS = 14 * 86_400_000;

/**
 * Checks whether a pin's `deep_dna_checked_at` timestamp (or metadata object containing it)
 * falls strictly within the configured freshness cooldown window (default 14 days).
 */
export function hasFreshDeepDnaCheck(
  metaOrTs,
  { nowMs = Date.now(), cooldownMs = DEEP_DNA_RECHECK_WINDOW_MS } = {}
) {
  const rawTs = (metaOrTs && typeof metaOrTs === 'object' && !(metaOrTs instanceof Date))
    ? (metaOrTs.deep_dna_checked_at ?? metaOrTs.metadata?.deep_dna_checked_at)
    : metaOrTs;
  if (!rawTs) return false;
  const ts = rawTs instanceof Date
    ? rawTs.getTime()
    : (typeof rawTs === 'number' ? rawTs : Date.parse(String(rawTs)));
  return Number.isFinite(ts) && ts > 0 && (nowMs - ts) >= 0 && (nowMs - ts) < cooldownMs;
}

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

const isForbiddenKey = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';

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
    if (isForbiddenKey(k)) continue;
    const n = toFiniteNumOrNull(v);
    if (n !== null && n >= 0) {
      clean[k] = Math.round(n);
      count++;
    }
  }
  return count > 0 ? clean : null;
}

function sumReactionBreakdown(obj) {
  if (!isPlainRecord(obj)) return 0;
  return Object.entries(obj).reduce((acc, [k, v]) => {
    if (k === 'total' || isForbiddenKey(k)) return acc;
    const n = toFiniteNumOrNull(v);
    return acc + (n !== null && n > 0 ? Math.round(n) : 0);
  }, 0);
}

function slimVisualObjects(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const label = typeof item === 'string'
      ? item.trim()
      : toSafePrimitiveString(item?.label || item?.name || item?.title).trim();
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
    const name = toSafePrimitiveString(item.name || item.label).trim().slice(0, 80);
    if (!name) continue;
    const entry = { name };
    const ideaId = toSafePrimitiveString(item.idea_id).trim();
    if (ideaId) entry.idea_id = ideaId.slice(0, 64);
    const url = toSafePrimitiveString(item.url).trim();
    if (url) entry.url = url.slice(0, 240);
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
      const name = toSafePrimitiveString(item.name || item.label).trim().slice(0, 80);
      if (!name) continue;
      const entry = { name };
      const url = toSafePrimitiveString(item.url).trim();
      if (url) entry.url = url.slice(0, 240);
      out.push(entry);
    }
    if (out.length >= 15) break;
  }
  return out.length > 0 ? out : null;
}

function capTextAtWordBoundary(text, maxLen = 1200) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const nextChar = trimmed.charAt(maxLen);
  if (!nextChar || /\s/.test(nextChar)) {
    return `${slice.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
  }
  let lastWs = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/\s/.test(slice[i])) {
      lastWs = i;
      break;
    }
  }
  const head = lastWs > 0 ? slice.slice(0, lastWs) : slice;
  return `${head.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
}

export function buildRichPinMetadataPayload(pin = {}, existingMeta = {}) {
  const base = {};
  if (isPlainRecord(existingMeta)) {
    for (const [k, v] of Object.entries(existingMeta)) {
      if (!isForbiddenKey(k)) base[k] = v;
    }
  }
  const incomingMeta = isPlainRecord(pin?.metadata) ? pin.metadata : {};

  // Non-clobbering merge: never allow empty/null incoming values to wipe richer existing keys
  const merged = { ...base };
  for (const [k, v] of Object.entries(incomingMeta)) {
    if (isForbiddenKey(k)) continue;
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
  ].filter((m) => m && typeof m === 'string' && m.trim().length > 0);

  const resolvedMethod = candidateMethods.find((m) => {
    const clean = m.trim().toLowerCase();
    return clean !== 'pinterest_platform' && clean !== 'unhydrated_stub' && clean !== 'scraped';
  })
    || candidateMethods.find((m) => {
      const clean = m.trim().toLowerCase();
      return clean !== 'unhydrated_stub' && clean !== 'scraped';
    })
    || candidateMethods.find((m) => m.trim().toLowerCase() !== 'unhydrated_stub')
    || candidateMethods[0]
    || 'pinterest_platform';

  const isUnhydratedStub =
    pin.is_hydrated === false ||
    toSafePrimitiveString(pin.creation_method || pin.method).trim().toLowerCase() === 'unhydrated_stub';

  merged.creation_method = resolvedMethod;
  merged.method = resolvedMethod;
  merged.is_product = isUnhydratedStub
    ? Boolean(base.is_product || incomingMeta.is_product || pin.is_product)
    : Boolean(pin.is_product ?? incomingMeta.is_product ?? base.is_product ?? false);
  const pinHasVideo = hasValidVideoSignal(pin);
  merged.is_video = isUnhydratedStub
    ? Boolean(base.is_video || incomingMeta.is_video || pinHasVideo)
    : Boolean(pin.is_video ?? incomingMeta.is_video ?? (pinHasVideo || base.is_video) ?? false);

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
    const n = toFiniteNumOrNull(cand);
    if (n !== null && n >= 0) {
      resolvedReactionCount = Math.round(n);
      break;
    }
  }
  merged.reactions = reactionsObj;
  merged.reaction_count = resolvedReactionCount;

  assignIfDefined('save_count', pin.save_count ?? pin.saves);
  assignIfDefined('repin_count', pin.repin_count ?? pin.repins);
  assignIfDefined('comment_count', pin.comment_count ?? pin.comments);
  assignIfDefined('share_count', pin.share_count ?? pin.shares);
  assignIfDefined('daily_save_velocity', pin.daily_save_velocity ?? pin.velocity);
  assignIfDefined('delta_saves_24h', pin.delta_saves_24h);
  assignIfDefined('delta_repins_24h', pin.delta_repins_24h);

  const treasureKeys = [
    'is_repin',
    'native_creator',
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

  const slimVisual = slimVisualObjects(pin.visual_objects ?? incomingMeta.visual_objects ?? merged.visual_objects);
  if (slimVisual) merged.visual_objects = slimVisual;
  else delete merged.visual_objects;

  const slimAnnLinks = slimAnnotationsWithLinks(pin.annotations_with_links ?? incomingMeta.annotations_with_links ?? merged.annotations_with_links);
  if (slimAnnLinks) merged.annotations_with_links = slimAnnLinks;
  else delete merged.annotations_with_links;

  const slimSeoInterests = slimSeoRelatedInterests(pin.seo_related_interests ?? incomingMeta.seo_related_interests ?? merged.seo_related_interests);
  if (slimSeoInterests) merged.seo_related_interests = slimSeoInterests;
  else delete merged.seo_related_interests;

  const rawRichTitle = toSafePrimitiveString(
    pin.rich_title ??
    incomingMeta.rich_title ??
    pin.rich_metadata?.title ??
    pin.rich_metadata?.article_title ??
    pin.rich_metadata?.article?.name ??
    incomingMeta.rich_metadata?.title ??
    incomingMeta.rich_metadata?.article_title ??
    merged.rich_metadata?.title ??
    merged.rich_metadata?.article_title ??
    pin.rich_summary?.display_name ??
    incomingMeta.rich_summary?.display_name ??
    merged.rich_title
  ).trim();
  if (rawRichTitle) merged.rich_title = rawRichTitle.slice(0, 200);

  const rawRssTitle = toSafePrimitiveString(pin.rss_title ?? incomingMeta.rss_title ?? merged.rss_title).trim();
  if (rawRssTitle) merged.rss_title = rawRssTitle.slice(0, 200);

  const rawAutoAlt = toSafePrimitiveString(pin.auto_alt_text ?? incomingMeta.auto_alt_text ?? merged.auto_alt_text).trim();
  if (rawAutoAlt) merged.auto_alt_text = rawAutoAlt.slice(0, 300);

  const rawTitleTier = toFiniteNumOrNull(pin.title_tier ?? incomingMeta.title_tier ?? merged.title_tier);
  if (rawTitleTier !== null && rawTitleTier >= 0 && rawTitleTier <= 5) {
    merged.title_tier = Math.round(rawTitleTier);
  }

  const formatProbe = { ...merged, ...pin, metadata: { ...merged, ...incomingMeta } };
  const trueIdeaPin = isTrueIdeaPin(formatProbe);
  if (trueIdeaPin) {
    merged.is_idea_pin = true;
  } else {
    delete merged.is_idea_pin;
    if (toSafePrimitiveString(merged.format).trim().toUpperCase() === 'IDEA PIN') {
      merged.format = resolveCanonicalPinFormat({ ...formatProbe, is_video: merged.is_video, is_product: merged.is_product, is_idea_pin: false });
    }
    if (['idea_pin', 'story_pin'].includes(toSafePrimitiveString(merged.creation_method).trim().toLowerCase())) {
      const scrubbedMethod = merged.is_video ? 'video' : 'pinterest_platform';
      merged.creation_method = scrubbedMethod;
      merged.method = scrubbedMethod;
    }
  }

  for (const blobKey of BLOATED_METADATA_BLOB_KEYS) {
    delete merged[blobKey];
  }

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
  const effectiveDesc = topDesc || (typeof merged.description === 'string' ? merged.description.trim() : '');
  for (const textKey of ['seo_title', 'seo_description']) {
    const incomingText = pin[textKey] ?? incomingMeta[textKey] ?? merged[textKey];
    if (typeof incomingText === 'string') {
      const trimmed = incomingText.trim();
      const dupesTop = (textKey === 'seo_title' && trimmed === topTitle)
        || (textKey === 'seo_description' && (trimmed === effectiveDesc || isRedundantOrTruncatedSeoDescription(trimmed, effectiveDesc)));
      if (!trimmed || dupesTop) {
        delete merged[textKey];
      } else {
        merged[textKey] = capTextAtWordBoundary(trimmed, 1200);
      }
    }
  }

  return merged;
}

export function shouldSkipFreshPinEnrichment(masterRow, maxAgeHours = 18, nowMs = Date.now()) {
  if (!masterRow || typeof masterRow !== 'object') return false;
  if (masterRow.is_hydrated === false || masterRow.creation_method === 'unhydrated_stub') return false;

  const tsRaw = masterRow.last_scraped_at || masterRow.crawled_at || masterRow.updated_at;
  if (!(typeof tsRaw === 'string' || typeof tsRaw === 'number' || tsRaw instanceof Date)) return false;
  const tsMs = new Date(tsRaw).getTime();
  if (!Number.isFinite(tsMs) || tsMs <= 0) return false;

  const ageHours = (nowMs - tsMs) / (1000 * 3600);
  if (ageHours < 0 || ageHours > maxAgeHours) return false;

  const rawSaves = masterRow.save_count ?? masterRow.saves ?? masterRow.metadata?.save_count ?? null;
  const parsedSaves = toFiniteNumOrNull(rawSaves);
  if (parsedSaves === null || parsedSaves < 0) return false;

  if (parsedSaves === 0 && !masterRow.is_hydrated && !masterRow.is_deep_hydrated && !masterRow.has_explicit_saves) {
    return false;
  }

  const hasCreatedDate = Boolean(masterRow.created_at_pinterest || masterRow.created_at || masterRow.metadata?.created_at_pinterest);
  if (!hasCreatedDate) return false;

  const imgSig = toSafePrimitiveString(masterRow.image_signature || masterRow.metadata?.image_signature).trim();
  const annotations = extractCanonicalAnnotations(
    masterRow.visual_annotations || masterRow.annotations || masterRow.metadata?.visual_annotations,
    { limit: 1 }
  );
  return Boolean(imgSig.length > 0 || annotations.length > 0 || masterRow.has_visual_annotations === true);
}

export function isAggregatedClusterPin(pin) {
  if (!pin || typeof pin !== 'object') return false;
  if (pin.is_aggregated_cluster === true) return true;

  const vel = toFiniteNumOrNull(pin.daily_save_velocity ?? pin.delta_saves_24h) ?? 0;
  if (!Number.isFinite(vel) || vel < 50) return false;

  const deltaRepinsNum = toFiniteNumOrNull(pin.delta_repins_24h);
  if (deltaRepinsNum === null || deltaRepinsNum < 0) return false;
  if (deltaRepinsNum / vel >= 0.10) return false;

  const saveCount = toFiniteNumOrNull(pin.save_count ?? pin.saves) ?? 0;
  if (!Number.isFinite(saveCount) || saveCount <= 0) return false;

  const repinCount = toFiniteNumOrNull(pin.repin_count ?? pin.repins);
  if (repinCount === null || repinCount < 0) return false;

  return (repinCount / saveCount) < 0.25;
}
