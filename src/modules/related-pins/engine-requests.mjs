/**
 * src/modules/related-pins/engine-requests.mjs
 *
 * Canonical 2-Mode Related Pins Engine Request Planner (SSOT, `< 130 LOC`).
 * Powers Deep Related Pins Graph Crawlers (`cluster-intel-pages.mjs`).
 *
 * Enforces Option A 2-Mode SSOT:
 * - `seo_pure` (Default): Zero-Cookie `RelatedPinFeedResource/get` (`{ pin, page_size: 25 }` + `bookmarks`, `gated` omitted; retains `e1_*` + numeric items).
 * - `personalized`: `AUTH_SESSION` `RelatedModulesResource/get` (`v3_related_modules_for_pin`, `gated` omitted; preserves 100% numeric IDs & `pin_graph_capsule`, auto-degrades to `seo_pure` when cookie unavailable/401/412).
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
 * Returns the canonical single Pinterest endpoint key to execute for a given `engineMode`
 * (`'seo_pure'` -> Zero-Cookie `related_pin_feed`, `'personalized'` -> AUTH_SESSION `related_modules`).
 */
export function resolveRelatedEngineSequence(engineMode = 'seo_pure') {
  const mode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  if (mode === 'personalized') return [RELATED_ENGINE_KEYS.PERSONALIZED];
  return [RELATED_ENGINE_KEYS.SEO_PURE];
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
 * retaining BOTH numeric Snowflake IDs and zero-cookie guest `e1_*` items for 4-tier resolution,
 * while excluding the seed pin itself, non-pins, and promoted items.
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
    if (!rawId || rawId.startsWith('-') || rawId === cleanSeed) continue;
    const isPin = item.type === 'pin' || (!item.type && Boolean(item.images || item.image_signature || item.pinner));
    if (!isPin) continue;
    const isNumeric = isValidPinId(rawId);
    const isGuestE1 = !isNumeric && /^e1_/i.test(rawId);
    if (!isNumeric && !isGuestE1) continue;
    const dedupKey = isNumeric ? `id:${rawId}` : `raw:${rawId}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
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
