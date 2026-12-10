/**
 * Canonical Pin Media Format & Idea Pin Classifier (`src/domain/pin-format.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./normalizers.mjs` and `./pin-intelligence-domain.mjs`;
 * zero upward imports, zero DB/HTTP I/O, `< 150 LOC`).
 */

import { toSafePrimitiveString, isOrganicLinklessDomain } from './normalizers.mjs';
import { normalizeExternalDomain } from './pin-intelligence-domain.mjs';

const FORMAT_TITLE_MAP = Object.freeze({
  'VIDEO PIN': 'Video Pin',
  'IDEA PIN': 'Idea Pin',
  'PRODUCT PIN': 'Product Pin',
  CAROUSEL: 'Carousel',
  'STANDARD IMAGE': 'Standard Image'
});

const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function hasExternalDomain(val) {
  const s = toSafePrimitiveString(val).trim();
  return Boolean(s && !isOrganicLinklessDomain(s) && normalizeExternalDomain(s));
}

function hasExternalHttpUrl(val) {
  const s = toSafePrimitiveString(val).trim();
  return Boolean(s && /^https?:\/\//i.test(s) && normalizeExternalDomain(s));
}

function hasNonEmptyStoryData(sp) {
  return Boolean(
    isPlainObj(sp) && (
      (Array.isArray(sp.pages) && sp.pages.length > 0) ||
      Number(sp.page_count || 0) > 0 ||
      toSafePrimitiveString(sp.id).trim().length > 0 ||
      Number(sp.total_video_duration || 0) > 0 ||
      (isPlainObj(sp.metadata) && Object.keys(sp.metadata).length > 0)
    )
  );
}

function hasVideoBlockSignal(videoObj) {
  return Boolean(
    isPlainObj(videoObj) && (
      (isPlainObj(videoObj.video_list) && Object.keys(videoObj.video_list).length > 0) ||
      (isPlainObj(videoObj.videoList) && Object.keys(videoObj.videoList).length > 0) ||
      Number(videoObj.duration || 0) > 0 ||
      toSafePrimitiveString(videoObj.url || videoObj.v_720p_url || videoObj.v_hls_url).trim().length > 0
    )
  );
}

/**
 * Hard-veto canonical classifier for genuine native Pinterest Idea / Story Pins.
 * Any pin with `is_linkless === false`, external domain, or external http(s) URL
 * (when `is_go_linkless !== true`) returns `false` unconditionally BEFORE inspecting `story_pin_data`.
 */
export function isTrueIdeaPin(pin) {
  if (!isPlainObj(pin)) return false;
  const meta = isPlainObj(pin.metadata) ? pin.metadata : {};

  if (pin.is_linkless === false) return false;
  for (const dom of [pin.clean_domain, pin.domain, pin.link_domain, meta.clean_domain, meta.domain]) {
    if (hasExternalDomain(dom)) return false;
  }

  const isGoLinkless = pin.is_go_linkless === true || pin.isGoLinkless === true || meta.is_go_linkless === true || meta.isGoLinkless === true;
  if (!isGoLinkless) {
    for (const url of [pin.destination_url, pin.outbound_url, pin.article_url, pin.link, pin.tracked_link, pin.utm_link, meta.destination_url, meta.outbound_url, meta.article_url, meta.link]) {
      if (hasExternalHttpUrl(url)) return false;
    }
  }

  const sp = pin.story_pin_data || pin.storyPinData || pin.pin_join?.story_pin_data || pin.pinJoin?.storyPinData || meta.story_pin_data || null;
  if (hasNonEmptyStoryData(sp) || toSafePrimitiveString(pin.story_pin_data_id ?? pin.storyPinDataId ?? meta.story_pin_data_id).trim()) return true;
  if (pin.is_story_pin === true || pin.isStoryPin === true || pin.is_idea_pin === true || pin.isIdeaPin === true || meta.is_story_pin === true || meta.is_idea_pin === true) return true;

  for (const cand of [pin.creation_method, pin.creationMethod, pin.raw_creation_method, pin.method, pin.upload_provenance, meta.creation_method, meta.method, meta.upload_provenance]) {
    const low = toSafePrimitiveString(cand).trim().toLowerCase();
    if (low === 'idea_pin' || low === 'story_pin') return true;
  }

  if (pin.is_linkless === true || meta.is_linkless === true) {
    if (toSafePrimitiveString(meta.format).trim().toUpperCase() === 'IDEA PIN') return true;
    if (toSafePrimitiveString(pin.format).trim().toUpperCase() === 'IDEA PIN') return true;
  }
  return false;
}

/**
 * Strict video signal detector. Never returns truthy on empty `{}` or nullish objects.
 */
export function hasValidVideoSignal(pin) {
  if (!isPlainObj(pin)) return false;
  const meta = isPlainObj(pin.metadata) ? pin.metadata : {};
  if (pin.is_video === true || pin.isVideo === true || pin.isVideoPin === true || meta.is_video === true || meta.isVideo === true || pin.videos === true || meta.videos === true) return true;
  if (toSafePrimitiveString(pin.video_url ?? pin.videoUrl ?? meta.video_url ?? meta.videoUrl).trim()) return true;
  const vs = toSafePrimitiveString(pin.video_status ?? meta.video_status).trim().toLowerCase();
  if (vs && vs !== 'none' && vs !== 'false' && vs !== 'null') return true;
  if (hasVideoBlockSignal(pin.videos) || hasVideoBlockSignal(meta.videos)) return true;

  const sp = pin.story_pin_data || pin.storyPinData || pin.pin_join?.story_pin_data || pin.pinJoin?.storyPinData || meta.story_pin_data || null;
  if (isPlainObj(sp)) {
    if (Number(sp.total_video_duration || 0) > 0) return true;
    if (Array.isArray(sp.pages)) {
      for (const page of sp.pages) {
        for (const b of (Array.isArray(page?.blocks) ? page.blocks : [])) {
          if (hasVideoBlockSignal(b?.video)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Canonical pin media format resolver. Never trusts stale `metadata.format = 'IDEA PIN'`
 * on a pin with an outbound link or external domain.
 */
export function resolveCanonicalPinFormat(pin, { style = 'upper' } = {}) {
  const rec = isPlainObj(pin) ? pin : {};
  const meta = isPlainObj(rec.metadata) ? rec.metadata : {};
  const rawMethod = toSafePrimitiveString(
    rec.creation_method ?? rec.creationMethod ?? rec.raw_creation_method ?? rec.method ?? meta.creation_method ?? meta.method
  ).trim().toLowerCase();
  const rawFmt = toSafePrimitiveString(rec.format ?? meta.format).trim().toLowerCase();

  let upper = 'STANDARD IMAGE';
  if (hasValidVideoSignal(rec) || (rec.is_video !== false && (rawFmt.includes('video') || rawMethod === 'video'))) {
    upper = 'VIDEO PIN';
  } else if (isTrueIdeaPin(rec)) {
    upper = 'IDEA PIN';
  } else if (rec.is_product === true || rec.isProduct === true || meta.is_product === true || rawFmt.includes('product') || rawMethod.includes('product')) {
    upper = 'PRODUCT PIN';
  } else if (rec.is_carousel === true || rec.isCarousel === true || meta.is_carousel === true || rawMethod.includes('carousel') || rawFmt.includes('carousel')) {
    upper = 'CAROUSEL';
  }
  return style === 'title' ? FORMAT_TITLE_MAP[upper] : upper;
}
