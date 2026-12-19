/**
 * src/modules/related-pins/engine-requests.mjs
 *
 * Canonical Related Pins Engine Request & Dual-Merge Planner (SSOT, `< 160 LOC`).
 * Powers all 3 Related Pins execution paths:
 *   1. Newborn Related Pin Snowball (`surface-social-snowball.mjs`)
 *   2. Pin Dossier live preview (`live-preview.mjs`)
 *   3. Deep Related Pins Graph Crawlers (`cluster-intel-pages.mjs` & `account-related-crawler.mjs`)
 *
 * Enforces:
 * - `seo_pure` (Default): `RelatedPinFeedResource/get` (`{ pin, page_size: 25 }` + `bookmarks`, `gated` strictly omitted).
 * - `personalized`: `RelatedModulesResource/get` (`v3_related_modules_for_pin`, `gated` strictly omitted).
 * - `both`: Dual Merge prioritizing `RelatedPinFeedResource` first, then `RelatedModulesResource`,
 *   deduplicated within the configured page/pin budget.
 */

import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { normalizeRelatedPinEngineMode } from '../workspaces/settings-helpers.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';

const RELATED_PIN_FEED_PAGE_SIZE = 25;
const RELATED_MODULES_PAGE_SIZE = 24;

export const RELATED_ENGINE_KEYS = Object.freeze({
  SEO_PURE: 'related_pin_feed',
  PERSONALIZED: 'related_modules'
});

/**
 * Returns the ordered list of Pinterest endpoint keys to execute for a given `engineMode`.
 * For `'both'`, `related_pin_feed` (SEO Pure Match) is always prioritized first for higher
 * external-link density and topical purity.
 */
export function resolveRelatedEngineSequence(engineMode = 'seo_pure') {
  const mode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  if (mode === 'personalized') return [RELATED_ENGINE_KEYS.PERSONALIZED];
  if (mode === 'both') return [RELATED_ENGINE_KEYS.SEO_PURE, RELATED_ENGINE_KEYS.PERSONALIZED];
  return [RELATED_ENGINE_KEYS.SEO_PURE];
}

/**
 * Splits a configured `totalMaxPages` budget across engines cleanly so Dual Merge (`both`)
 * never exceeds the operator's configured page budget (`seoPages + modPages === totalMaxPages`
 * when `totalMaxPages >= 2`, prioritizing `related_pin_feed` first).
 */
export function computeDualEnginePageBudgets(engineMode = 'seo_pure', totalMaxPages = 10) {
  const mode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  const clampedTotal = Math.max(1, Math.min(200, Math.round(Number(totalMaxPages) || 1)));
  if (mode === 'seo_pure') {
    return { [RELATED_ENGINE_KEYS.SEO_PURE]: clampedTotal, [RELATED_ENGINE_KEYS.PERSONALIZED]: 0 };
  }
  if (mode === 'personalized') {
    return { [RELATED_ENGINE_KEYS.SEO_PURE]: 0, [RELATED_ENGINE_KEYS.PERSONALIZED]: clampedTotal };
  }
  if (clampedTotal === 1) {
    return { [RELATED_ENGINE_KEYS.SEO_PURE]: 1, [RELATED_ENGINE_KEYS.PERSONALIZED]: 1 };
  }
  const seoPages = Math.min(clampedTotal - 1, Math.max(1, Math.ceil(clampedTotal * 0.6)));
  const modPages = clampedTotal - seoPages;
  return { [RELATED_ENGINE_KEYS.SEO_PURE]: seoPages, [RELATED_ENGINE_KEYS.PERSONALIZED]: modPages };
}

/**
 * Builds canonical `RelatedPinFeedResource/get` URL (`v3_related_pins_for_pin_seo`).
 * Strictly omits `gated` so Pinterest never strips responses to an 8-key skeleton.
 */
export function buildRelatedPinFeedUrl(pinId, { bookmark = null, pageSize = RELATED_PIN_FEED_PAGE_SIZE } = {}) {
  const cleanPinId = String(pinId || '').trim();
  const sourceUrl = `/pin/${cleanPinId}/`;
  const pSize = Math.max(10, Math.min(25, Math.round(Number(pageSize) || RELATED_PIN_FEED_PAGE_SIZE)));
  const optionsObj = {
    pin: cleanPinId,
    page_size: pSize,
    ...(bookmark ? { bookmarks: [String(bookmark)] } : {})
  };
  return `https://www.pinterest.com/resource/RelatedPinFeedResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: optionsObj, context: {} }))}`;
}

/**
 * Builds canonical `RelatedModulesResource/get` URL (`v3_related_modules_for_pin`).
 * Strictly omits `gated`.
 */
export function buildRelatedModulesUrl(pinId, { bookmark = null, pageSize = RELATED_MODULES_PAGE_SIZE } = {}) {
  const cleanPinId = String(pinId || '').trim();
  const sourceUrl = `/pin/${cleanPinId}/`;
  const pSize = Math.max(10, Math.min(24, Math.round(Number(pageSize) || RELATED_MODULES_PAGE_SIZE)));
  const optionsObj = {
    pin_id: cleanPinId,
    additional_fields: ['pin.gen_ai_topics'],
    context_pin_ids: [],
    context_near_dup_image_sigs: [],
    homefeed_source_sig: null,
    page_size: pSize,
    search_query: '',
    source: 'deep_linking',
    top_level_source: 'deep_linking',
    top_level_source_depth: 1,
    is_pdp: false,
    client_tracking_params: 'CwABAAAAEDE0ODExNTU0MzQxNjE4ODgLAAcAAAAPdW5rbm93bi91bmtub3duAA',
    ...(bookmark ? { bookmarks: [String(bookmark)] } : {})
  };
  return `https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: optionsObj, context: {} }))}`;
}

/**
 * Extracts valid organic pin items from a `RelatedPinFeedResource/get` response,
 * excluding the seed pin itself, non-pins, and promoted items.
 */
export function extractRelatedPinFeedItems(payload, seedPinId = '') {
  const cleanSeed = String(seedPinId || '').trim();
  const rr = payload?.resource_response?.data ?? payload?.data ?? (Array.isArray(payload) ? payload : []);
  const candidateList = Array.isArray(rr) ? rr : (rr?.results || rr?.items || rr?.pins || []);
  const rawList = Array.isArray(candidateList) ? candidateList : [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    if (isCommercialOrAdPin(item)) continue;
    const rawId = String(item.id ?? item.pin_id ?? '').trim();
    const isPin = item.type === 'pin' || (!item.type && Boolean(item.images || item.image_signature || item.pinner));
    if (!isPin || !isValidPinId(rawId) || rawId === cleanSeed || seen.has(rawId)) continue;
    seen.add(rawId);
    out.push(item);
  }
  return out;
}

/**
 * Extracts pagination bookmark from either `RelatedPinFeedResource/get` or `RelatedModulesResource/get`.
 */
export function extractRelatedResourceBookmark(payload) {
  const raw =
    payload?.resource_response?.bookmark ||
    payload?.resource?.options?.bookmarks?.[0] ||
    payload?.resource_response?.data?.bookmark ||
    payload?.bookmark ||
    null;
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-end-' || trimmed === 'end') return null;
  return trimmed;
}
