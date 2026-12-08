/**
 * src/core/pinterest/pin-html-extractor.mjs
 *
 * Multi-stage HTML / Relay v3 / JSON-LD / OpenGraph Pin Extraction (`< 430 LOC`).
 * Resolves authentic pin titles via `L0` `pin-title-engine.mjs` and captures AI vision
 * captions strictly into `auto_alt_text` without double-decoding HTML entities.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { parseCleanMetric } from './pin-metrics.mjs';
import { findPinInTree, formatPin } from './pin-formatter.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Extracts all JSON payloads from __PWS_RELAY_REGISTER_COMPLETED_REQUEST__(requestId, payload)
 * calls using quote/escape-aware balanced brace parsing.
 */
export function extractRelayCompletedPayloads(rawHtml) {
  if (!rawHtml || typeof rawHtml !== 'string') return [];
  const html = rawHtml.length > 4000000 ? rawHtml.slice(0, 4000000) : rawHtml;
  const relayPrefix = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__';
  const results = [];
  let searchPos = 0;

  while ((searchPos = html.indexOf(relayPrefix, searchPos)) !== -1) {
    let cursor = searchPos + relayPrefix.length;
    while (cursor < html.length && /\s/.test(html[cursor])) cursor++;
    if (cursor >= html.length || html[cursor] !== '(') {
      searchPos += relayPrefix.length;
      continue;
    }

    let argDepth = 0;
    let argQuote = null;
    let argEscaped = false;
    let firstComma = -1;
    for (let i = cursor + 1; i < html.length; i++) {
      const ch = html[i];
      if (argQuote) {
        if (argEscaped) argEscaped = false;
        else if (ch === '\\') argEscaped = true;
        else if (ch === argQuote) argQuote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        argQuote = ch;
      } else if (ch === '(' || ch === '{' || ch === '[') {
        argDepth++;
      } else if (ch === '}' || ch === ']') {
        if (argDepth > 0) argDepth--;
      } else if (ch === ')') {
        if (argDepth === 0) { searchPos = i + 1; break; }
        argDepth--;
      } else if (ch === ',' && argDepth === 0) {
        firstComma = i;
        break;
      }
    }

    if (firstComma === -1) {
      if (searchPos <= cursor) searchPos = cursor + 1;
      continue;
    }

    let braceStart = firstComma + 1;
    while (braceStart < html.length && /\s/.test(html[braceStart])) braceStart++;
    if (braceStart >= html.length || html[braceStart] !== '{') {
      searchPos = firstComma + 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let isEscaped = false;
    let foundEnd = -1;
    for (let i = braceStart; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (isEscaped) isEscaped = false;
        else if (ch === '\\') isEscaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) { foundEnd = i + 1; break; }
      }
    }

    if (foundEnd === -1) { searchPos = braceStart + 1; continue; }
    searchPos = foundEnd;
    try {
      const parsed = JSON.parse(html.slice(braceStart, foundEnd));
      if (parsed && typeof parsed === 'object') results.push(parsed);
    } catch (_) {}
  }

  return results;
}

function extractMetaContent(html, attrName, attrValue, { decode = true } = {}) {
  const escapedVal = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagMatch = html.match(new RegExp(`<meta\\b[^>]*\\b${attrName}=["']${escapedVal}["'][^>]*>`, 'i'));
  if (!tagMatch) return undefined;
  const contentMatch = tagMatch[0].match(/\bcontent=["']([^"']*)["']/i);
  return contentMatch ? (decode ? decodeHtmlEntities(contentMatch[1]) : contentMatch[1]) : undefined;
}

function mergePinFieldsNonDestructive(target, incoming) {
  if (!incoming || typeof incoming !== 'object') return;
  for (const [k, v] of Object.entries(incoming)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined || v === null) continue;
    const existing = target[k];
    const isEmptyIncoming =
      v === '' ||
      (Array.isArray(v) && v.length === 0) ||
      (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
    if (existing !== undefined && existing !== null && existing !== '' && isEmptyIncoming) continue;
    if (existing === undefined || existing === null || existing === '') target[k] = v;
  }
}

function captureAiAlt(target, rawVal) {
  if (typeof rawVal !== 'string' || !rawVal.trim()) return;
  if (isAiVisionCaptionTitle(rawVal) && !target.auto_alt_text) {
    target.auto_alt_text = decodeHtmlEntities(rawVal).replace(/\s+/g, ' ').trim().slice(0, 300);
  }
}

function mergeRelayV3Pin(target, v3) {
  const prevTitle = target.title || null;
  const prevDesc = target.description || null;
  const prevAggStats = target.aggregated_pin_data?.aggregated_stats
    ? { ...target.aggregated_pin_data.aggregated_stats }
    : null;
  const prevPinner = target.pinner && typeof target.pinner === 'object' ? { ...target.pinner } : null;

  for (const [k, v] of Object.entries(v3 || {})) {
    if (!FORBIDDEN_KEYS.has(k) && v !== undefined && v !== null) target[k] = v;
  }

  if (prevTitle && !v3.title) target.title = prevTitle;
  if (prevDesc && !v3.description) target.description = prevDesc;

  const realId = v3.entityId || (typeof v3.id === 'string' && /^\d+$/.test(v3.id) ? v3.id : null);
  if (realId) target.id = realId;

  if (!target.images && (v3.imageSpec_736x || v3.imageSpec_564x || v3.imageSpec_236x || v3.imageSpec_orig)) {
    target.images = {};
    if (v3.imageSpec_736x) target.images['736x'] = v3.imageSpec_736x;
    if (v3.imageSpec_564x) target.images['564x'] = v3.imageSpec_564x;
    if (v3.imageSpec_236x) target.images['236x'] = v3.imageSpec_236x;
    if (v3.imageSpec_orig) target.images['orig'] = v3.imageSpec_orig;
  }

  if (v3.autoAltText || v3.auto_alt_text) {
    target.auto_alt_text = decodeHtmlEntities(String(v3.autoAltText || v3.auto_alt_text)).replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  if (v3.seoAltText) { target.seoAltText = v3.seoAltText; captureAiAlt(target, v3.seoAltText); }
  if (v3.altText) { target.altText = v3.altText; captureAiAlt(target, v3.altText); }
  if (v3.title) target.title = v3.title;
  if (v3.gridTitle && !target.title) target.title = v3.gridTitle;

  if (v3.closeupUnifiedDescription) target.closeupUnifiedDescription = v3.closeupUnifiedDescription;
  if (v3.unauthOnPageDescription) target.unauthOnPageDescription = v3.unauthOnPageDescription;
  if (v3.description && (!target.description || v3.description.length > target.description.length)) {
    target.description = v3.description;
  }
  if (v3.gridDescription && !target.description) target.description = v3.gridDescription;

  for (const key of ['seoTitle', 'seoDescription', 'link', 'domain', 'dominantColor', 'createdAt', 'created_at']) {
    if (v3[key]) target[key] = v3[key];
  }

  const isCarouselPin = Boolean(
    v3.isCarousel || v3.is_carousel || v3.carouselData || v3.carousel_data || v3.carousel_slots ||
    v3.method === 'carousel' || v3.creation_method === 'carousel' || v3.creationMethod === 'carousel'
  );
  if (isCarouselPin) {
    target.is_carousel = true;
    target.isCarousel = true;
    target.method = 'carousel';
    target.creation_method = 'carousel';
  } else {
    const detectedMethod = v3.method || v3.creationMethod || v3.creation_method || v3.originType || v3.origin_type || v3.pinJoin?.originType || v3.attribution?.provider_name;
    if (detectedMethod) {
      target.method = detectedMethod;
      target.creation_method = detectedMethod;
    }
  }
  if (v3.attribution?.provider_name) target.provider_name = v3.attribution.provider_name;

  if (v3.aggregatedPinData) {
    if (v3.aggregatedPinData.entityId) target.aggregated_pin_data_id = String(v3.aggregatedPinData.entityId);
    if (v3.aggregatedPinData.aggregatedStats) {
      const incomingStats = v3.aggregatedPinData.aggregatedStats;
      const mergedSaves = incomingStats.saves ?? incomingStats.saveCount ?? prevAggStats?.saves ?? prevAggStats?.save_count ?? null;
      const mergedDone = incomingStats.doneCount ?? prevAggStats?.done_count ?? null;
      target.aggregated_pin_data = {
        ...(target.aggregated_pin_data || {}),
        aggregated_stats: {
          ...(prevAggStats || {}),
          ...(mergedSaves !== null && mergedSaves !== undefined ? { saves: mergedSaves, save_count: mergedSaves } : {}),
          ...(mergedDone !== null && mergedDone !== undefined ? { done_count: mergedDone } : {})
        }
      };
    }
  }

  if (prevPinner && !target.pinner) target.pinner = prevPinner;
  if (v3.closeupUnifiedAttribution) {
    target.closeupUnifiedAttribution = v3.closeupUnifiedAttribution;
    if (!target.pinner) target.pinner = { ...(prevPinner || {}) };
    if (v3.closeupUnifiedAttribution.followerCount !== undefined && v3.closeupUnifiedAttribution.followerCount !== null) {
      target.pinner.follower_count = v3.closeupUnifiedAttribution.followerCount;
    }
    if (v3.closeupUnifiedAttribution.username) {
      target.pinner.username = v3.closeupUnifiedAttribution.username;
    } else if (prevPinner?.username && !target.pinner.username) {
      target.pinner.username = prevPinner.username;
    }
    if (v3.closeupUnifiedAttribution.fullName || v3.closeupUnifiedAttribution.name) {
      target.pinner.full_name = target.pinner.full_name || v3.closeupUnifiedAttribution.fullName || v3.closeupUnifiedAttribution.name;
    }
  }
}

/**
 * Extract pin data from raw HTML using the 6-stage fallback hierarchy:
 * 1. __PWS_DATA__  2. Relay Completed Requests  3. Prefetched Queries
 * 4. Inline application/json  5. JSON-LD + pinterest:* meta  6. OpenGraph meta
 */
export function extractPinFromHtml(rawHtml, pinId) {
  if (!rawHtml || typeof rawHtml !== 'string') return null;
  const html = rawHtml.length > 4000000 ? rawHtml.slice(0, 4000000) : rawHtml;

  let mergedPin = null;

  const pwsMatch = html.match(/<script[^>]*id="__PWS_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (pwsMatch) {
    try {
      const found = findPinInTree(JSON.parse(pwsMatch[1]), pinId);
      if (found) mergedPin = { ...found };
    } catch (_) {}
  }

  const targetId = String(pinId || '').trim();
  for (const payload of extractRelayCompletedPayloads(html)) {
    try {
      const v3 = payload?.data?.v3GetPinQueryv2?.data;
      const v3ExactMatch = Boolean(
        v3 && (!targetId || String(v3.entityId || '') === targetId || String(v3.id || '') === targetId)
      );
      if (v3ExactMatch) {
        if (!mergedPin) mergedPin = {};
        mergeRelayV3Pin(mergedPin, v3);
      } else {
        const found = findPinInTree(payload, pinId);
        if (found) {
          if (!mergedPin) mergedPin = {};
          mergeRelayV3Pin(mergedPin, found);
        }
      }
    } catch (_) {}
  }

  const prefetchMatch = html.match(/__PWS_RELAY_PREFETCHED_QUERIES__\s*=\s*([\s\S]*?);<\/script>/i);
  if (prefetchMatch) {
    try {
      const found = findPinInTree(JSON.parse(prefetchMatch[1]), pinId);
      if (found) {
        if (!mergedPin) mergedPin = { ...found };
        else mergePinFieldsNonDestructive(mergedPin, found);
      }
    } catch (_) {}
  }

  for (const block of html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const found = findPinInTree(JSON.parse(block[1]), pinId);
      if (found) {
        if (!mergedPin) mergedPin = { ...found };
        else mergePinFieldsNonDestructive(mergedPin, found);
      }
    } catch (_) {}
  }

  const pinSavesMeta = extractMetaContent(html, 'name', 'pinterest:saves');
  const pinRepinsMeta = extractMetaContent(html, 'name', 'pinterest:repins');
  let ogSaves = pinSavesMeta !== undefined ? parseCleanMetric(pinSavesMeta, null, { preserveCeiling: true }) : null;
  const ogRepins = pinRepinsMeta !== undefined ? parseCleanMetric(pinRepinsMeta, null, { preserveCeiling: true }) : null;
  let ldReactionCount = null;

  for (const jsonLdMatch of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const ld = JSON.parse(jsonLdMatch[1]);
      for (const ldObj of (Array.isArray(ld) ? ld : [ld])) {
        if (!ldObj || typeof ldObj !== 'object') continue;
        if (!mergedPin) mergedPin = {};
        if (ldObj.name && !mergedPin.title) mergedPin.title = ldObj.name;
        if (ldObj.headline && !mergedPin.headline) mergedPin.headline = ldObj.headline;
        if (ldObj.articleBody && !mergedPin.description) mergedPin.description = ldObj.articleBody;
        if (ldObj.image && !mergedPin.image_url) {
          const img = Array.isArray(ldObj.image) ? ldObj.image[0] : (typeof ldObj.image === 'object' ? ldObj.image.url : ldObj.image);
          if (img) mergedPin.image_url = img;
        }
        if (ldObj.datePublished && !mergedPin.created_at) mergedPin.created_at = ldObj.datePublished;
        if (ldObj.creator && typeof ldObj.creator === 'object') {
          const altHandle = String(ldObj.creator.alternateName || '').replace(/^@/, '').trim();
          const urlHandleMatch = typeof ldObj.creator.url === 'string'
            ? ldObj.creator.url.match(/pinterest\.[a-z.]+\/([a-zA-Z0-9_.-]+)\/?$/i)
            : null;
          const validHandle = altHandle || (urlHandleMatch ? urlHandleMatch[1] : '');
          if (ldObj.creator.name || validHandle) {
            mergedPin.pinner = {
              ...(mergedPin.pinner || {}),
              ...(ldObj.creator.name && !mergedPin.pinner?.full_name ? { full_name: ldObj.creator.name } : {}),
              ...(validHandle && !mergedPin.pinner?.username ? { username: validHandle } : {})
            };
          }
        }
        if (Array.isArray(ldObj.interactionStatistic)) {
          for (const stat of ldObj.interactionStatistic) {
            if (!stat || typeof stat !== 'object') continue;
            const rawCount = stat.userInteractionCount;
            const cleanedRaw = rawCount !== undefined && rawCount !== null ? String(rawCount).replace(/,/g, '').trim() : '';
            if (!cleanedRaw || !Number.isFinite(Number(cleanedRaw))) continue;
            const count = parseCleanMetric(cleanedRaw, null, { preserveCeiling: true });
            if (count === null) continue;
            const interactionType = String(stat.interactionType || stat.name || '');
            if (interactionType.includes('SaveAction') || interactionType.includes('BookmarkAction')) {
              if (ogSaves === null) ogSaves = count;
            } else if (interactionType.includes('LikeAction')) {
              if (ldReactionCount === null) ldReactionCount = count;
            }
          }
        }
      }
    } catch (_) {}
  }

  const ogTitleRaw = extractMetaContent(html, 'property', 'og:title', { decode: false });
  if (!mergedPin || !mergedPin.title || !mergedPin.image_url) {
    const ogDesc = extractMetaContent(html, 'property', 'og:description', { decode: false });
    const ogImage = extractMetaContent(html, 'property', 'og:image');
    if (ogTitleRaw || ogImage) {
      if (!mergedPin) mergedPin = {};
      if (ogTitleRaw && !mergedPin.title) mergedPin.title = ogTitleRaw;
      if (ogDesc && !mergedPin.description) mergedPin.description = ogDesc;
      if (ogImage && !mergedPin.image_url) mergedPin.image_url = ogImage;
    }
  }
  if (mergedPin && ogTitleRaw && !mergedPin.html_title) {
    mergedPin.html_title = decodeHtmlEntities(ogTitleRaw);
  }
  if (mergedPin && !mergedPin.id && pinId) mergedPin.id = pinId;

  const formatted = formatPin(mergedPin);
  if (formatted) {
    const titleInfo = extractAuthenticPinTitle(
      {
        pin_id: formatted.pin_id,
        title: formatted.title,
        closeup_unified_title: formatted.unauth_on_page_title,
        rich_metadata: formatted.rich_metadata,
        seo_title: formatted.seo_title,
        html_title: mergedPin?.html_title || '',
        description: formatted.description,
        alt_text: formatted.alt_text,
        auto_alt_text: mergedPin?.auto_alt_text || formatted.auto_alt_text || '',
        destination_url: formatted.link
      },
      { allowSlugFallback: true, allowTagFallback: false, decodeEntities: false }
    );
    formatted.title = titleInfo.title;
    formatted.title_tier = titleInfo.title_tier;
    const capturedAiAlt = titleInfo.auto_alt_text
      || (isAiVisionCaptionTitle(formatted.alt_text) ? formatted.alt_text.slice(0, 300) : '');
    if (capturedAiAlt) formatted.auto_alt_text = capturedAiAlt;

    if (ogSaves !== null && (formatted.saves === null || formatted.saves === 0)) {
      formatted.saves = ogSaves;
      formatted.save_count = ogSaves;
      formatted.has_explicit_saves = true;
      if (formatted.creation_method === 'unhydrated_stub') {
        formatted.creation_method = 'pinterest_platform';
        formatted.method = 'pinterest_platform';
      }
    }
    if (ogRepins !== null && (formatted.repins === null || formatted.repins === undefined || formatted.repins === 0)) {
      formatted.repins = ogRepins;
      formatted.repin_count = ogRepins;
      formatted.has_explicit_repins = true;
    }
    if (ldReactionCount !== null && (!formatted.reaction_count || formatted.reaction_count === 0)) {
      formatted.reaction_count = ldReactionCount;
    }
  }
  return formatted;
}
