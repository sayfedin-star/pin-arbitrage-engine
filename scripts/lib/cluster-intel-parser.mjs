/**
 * scripts/lib/cluster-intel-parser.mjs
 *
 * Pin candidate parsing, nested entity extraction, and Guided Search Capsule extraction
 * from `RelatedModulesResource/get` payloads.
 * Routes AI vision captions strictly to `auto_alt_text` and resolves authentic titles
 * via `L0` `src/domain/pin-title-engine.mjs`.
 */

import { normalizeExternalDomain } from '../../src/domain/pin-intelligence-domain.mjs';
import { isOrganicLinklessDomain, LINKLESS_DOMAIN_SENTINEL } from '../../src/domain/normalizers.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../src/domain/pin-title-engine.mjs';
import { extractCreatorAndLinkMeta } from '../../src/modules/related-pins/graph-writer.mjs';
import {
  cleanString,
  detectEngineProvenance,
  classifySequenceRole
} from './cluster-intel-scoring.mjs';
import { redactKeyword } from '../../src/lib/ci-redaction.mjs';

/**
 * Extract pin fields with complete fallback chain (never fabricating 180d age when date is omitted,
 * never promoting Pinterest AI vision captions into `title` or `ocr_text`).
 */
export function parsePinCandidate(pin, seedPinId, parentEntity = null, utilityWeights = null, { defaultProvenanceEngine = null } = {}) {
  if (!pin || typeof pin !== 'object') return null;

  const candidatePinId = String(pin.id || pin.pin_id || '').trim();
  if (!candidatePinId || candidatePinId === String(seedPinId) || candidatePinId.startsWith('-') || !/^\d{10,30}$/.test(candidatePinId)) {
    return null;
  }

  const creatorLinkMeta = extractCreatorAndLinkMeta(pin, { rawText: true });
  const rawAutoAlt = cleanString(pin.auto_alt_text);
  const rawSeoAlt = cleanString(pin.seo_alt_text);
  const rawAlt = cleanString(pin.alt_text);
  const rawOcr = cleanString(pin.ocr_text);

  let autoAltText = '';
  let ocrText = '';
  for (const cand of [rawOcr, rawSeoAlt, rawAutoAlt, rawAlt]) {
    if (!cand) continue;
    if (isAiVisionCaptionTitle(cand)) {
      if (!autoAltText) autoAltText = cand.slice(0, 300);
    } else if (!ocrText) {
      ocrText = cand;
    }
  }

  const titleInfo = extractAuthenticPinTitle(
    {
      pin_id: candidatePinId,
      grid_title: cleanString(pin.grid_title),
      closeup_unified_title: cleanString(pin.closeup_unified_title),
      title: cleanString(pin.title),
      rich_title: cleanString(pin.rich_summary?.display_name) || cleanString(pin.story_pin_data?.metadata?.pin_title) || cleanString(pin.rich_metadata?.title),
      seo_title: cleanString(pin.seo_title),
      ocr_text: ocrText,
      description: cleanString(pin.description),
      alt_text: !isAiVisionCaptionTitle(rawSeoAlt) ? rawSeoAlt : (!isAiVisionCaptionTitle(rawAlt) ? rawAlt : ''),
      auto_alt_text: autoAltText,
      destination_url: creatorLinkMeta.destination_url || cleanString(pin.link)
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );
  const title = titleInfo.title || '';
  const resolvedAutoAlt = autoAltText || titleInfo.auto_alt_text || null;

  const rawDomain = cleanString(pin.domain) || cleanString(pin.link_domain?.id) || cleanString(pin.link);
  const cleanDomain = creatorLinkMeta.clean_domain || normalizeExternalDomain(rawDomain) || null;
  const normalizedRawDomain = rawDomain && !isOrganicLinklessDomain(rawDomain)
    ? rawDomain.toLowerCase()
    : '';
  const domain = cleanDomain || normalizedRawDomain || LINKLESS_DOMAIN_SENTINEL;

  const rawColor = cleanString(pin.dominant_color);
  const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor : null;

  let aspectRatio = 0.560;
  if (pin.story_pin_data?.metadata?.canvas_aspect_ratio) {
    const parsedRatio = Number(pin.story_pin_data.metadata.canvas_aspect_ratio);
    if (!isNaN(parsedRatio) && isFinite(parsedRatio) && parsedRatio > 0) {
      aspectRatio = Number(parsedRatio.toFixed(3));
    }
  } else if (pin.images?.orig?.width && pin.images?.orig?.height) {
    const w = Number(pin.images.orig.width);
    const h = Number(pin.images.orig.height);
    if (!isNaN(w) && !isNaN(h) && h > 0) {
      aspectRatio = Number((w / h).toFixed(3));
    }
  }

  const rawExplicitSaves =
    pin.aggregated_pin_data?.aggregated_stats?.saves ??
    pin.aggregated_stats?.saves ??
    pin.save_count ??
    pin.saves ??
    null;
  const hasExplicitSaves =
    rawExplicitSaves !== null &&
    rawExplicitSaves !== undefined &&
    String(rawExplicitSaves).trim() !== '' &&
    Number.isFinite(Number(rawExplicitSaves));
  const saves = hasExplicitSaves ? Math.max(0, Math.round(Number(rawExplicitSaves))) : null;
  const effectiveSaves = saves ?? 0;

  const rawExplicitRepins = pin.repin_count ?? pin.repins ?? null;
  const hasParsedRepins =
    rawExplicitRepins !== null &&
    rawExplicitRepins !== undefined &&
    String(rawExplicitRepins).trim() !== '' &&
    Number.isFinite(Number(rawExplicitRepins));
  const parsedRepins = hasParsedRepins ? Math.max(0, Math.round(Number(rawExplicitRepins))) : null;
  const isHydratedRepinProof = Boolean(pin.is_hydrated === true || pin.has_explicit_repins === true);
  // Pinterest grid feeds emit `repin_count: 0` placeholders until Pidgets / PinResource hydration runs.
  const repins = (parsedRepins === 0 && !isHydratedRepinProof) ? null : parsedRepins;
  const hasExplicitRepins = repins !== null;
  const effectiveRepins = repins ?? 0;

  const hasMedia = Boolean(
    pin.images?.orig?.url ||
    pin.images?.['236x']?.url ||
    pin.videos != null ||
    pin.story_pin_data?.pages?.length > 0 ||
    pin.image_large_url ||
    pin.image_medium_url
  );
  if (!hasMedia && effectiveSaves === 0 && effectiveRepins === 0) return null;

  const rawRate = effectiveSaves > 0 ? ((effectiveRepins / effectiveSaves) * 100) : 0;
  const saveRate = Number(Math.min(9999999.99, Math.max(0, rawRate)).toFixed(2));
  const isProduct = Boolean(
    pin.is_eligible_for_pdp ||
    (pin.price_value && Number(pin.price_value) > 0) ||
    pin.product_metadata ||
    (Array.isArray(pin.shopping_flags) && pin.shopping_flags.length > 0)
  );

  let pinCreatedAt = null;
  let hasExplicitDate = false;
  if (pin.created_at) {
    const parsedDate = new Date(pin.created_at);
    if (!isNaN(parsedDate.getTime())) {
      pinCreatedAt = parsedDate.toISOString();
      hasExplicitDate = true;
    }
  } else if (pin.story_pin_data?.metadata?.pin_created_at) {
    const parsedDate = new Date(pin.story_pin_data.metadata.pin_created_at);
    if (!isNaN(parsedDate.getTime())) {
      pinCreatedAt = parsedDate.toISOString();
      hasExplicitDate = true;
    }
  }

  let ageDays = null;
  const dailyVelocity = null;
  if (hasExplicitDate && pinCreatedAt) {
    ageDays = Math.max(1, Math.floor((Date.now() - new Date(pinCreatedAt).getTime()) / 86400000));
  }

  const imageUrl = cleanString(
    pin.images?.['236x']?.url ||
    pin.images?.['474x']?.url ||
    pin.images?.orig?.url ||
    pin.image_large_url ||
    pin.image_medium_url ||
    pin.story_pin_data?.pages?.[0]?.blocks?.[0]?.image?.images?.['236x']?.url ||
    pin.story_pin_data?.pages?.[0]?.blocks?.[0]?.image?.images?.orig?.url ||
    ''
  );

  const isVideo = Boolean(
    pin.is_video === true ||
    pin.videos != null ||
    (Array.isArray(pin.story_pin_data?.pages) && pin.story_pin_data.pages.some((page) =>
      Array.isArray(page?.blocks) && page.blocks.some((b) => b.video != null || b.block_type === 3)
    ))
  );

  const isStory = Boolean(
    pin.story_pin_data != null ||
    pin.is_story === true ||
    pin.is_story_pin === true ||
    (pin.story_type && pin.story_type !== 'related_modules_header' && pin.story_type !== 'BUBBLE_ONE_COL') ||
    aspectRatio === 0.562 ||
    aspectRatio === 0.563
  );

  const sequenceRole = classifySequenceRole(title, pin.description || '', ocrText);

  let recgptTransitionScore = 0;
  let isRecgptCandidate = false;
  let baseAffinity = 0;
  if (sequenceRole === 'COMMERCIAL_TRANSACTION_HERO') {
    baseAffinity = 95.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'ACTIONABLE_PILLAR_GUIDE') {
    baseAffinity = 94.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'INSPIRATION_CURATION') {
    baseAffinity = 90.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'NAVBOOST_CO_VISITOR') {
    baseAffinity = 85.0;
  }

  if (baseAffinity > 0) {
    const engagementFactor = saveRate > 0
      ? (0.7 + 0.3 * Math.min(1.0, saveRate / 100))
      : (0.75 + 0.25 * Math.min(1.0, Math.log10(Math.max(effectiveSaves, 10)) / 5));
    recgptTransitionScore = Number(Math.min(99.9, baseAffinity * engagementFactor).toFixed(1));
  }

  const provenanceEngine = defaultProvenanceEngine || detectEngineProvenance(
    pin, parentEntity, effectiveSaves, saveRate, dailyVelocity, ageDays, isRecgptCandidate, recgptTransitionScore, sequenceRole
  );

  let individualProdScore = 0;
  const pClick = 1.0;
  const pLongClick = Math.min(1.0, (saveRate / 100) * 1.2);
  const pRepin = effectiveSaves > 0 ? Math.min(1.0, effectiveRepins / effectiveSaves) : 0;
  const pShortClick = isProduct ? 0.10 : (isVideo ? 0.08 : (isStory ? 0.06 : 0.05));

  if (utilityWeights && typeof utilityWeights === 'object') {
    const headWeights = (isProduct && utilityWeights.PRODUCT_TRUSTWORTHY)
      || (isVideo && utilityWeights.VIDEO)
      || (isStory && utilityWeights.STORY)
      || utilityWeights.ORGANIC
      || null;
    if (headWeights) {
      const clickW = Number(headWeights.CLICK_WEIGHT ?? (isStory ? 1.0 : (isProduct ? 111.72 : (isVideo ? 0.05 : 1.97))));
      const longClickW = Number(headWeights.LONG_CLICK_10S_WEIGHT ?? headWeights.LONG_CLICK_WEIGHT ?? (isStory ? 0.5 : (isProduct ? 137.80 : (isVideo ? 0.04 : 0.09))));
      const shortClickW = Number(headWeights.SHORT_CLICK_5S_WEIGHT ?? (isStory ? -100.34 : (isProduct ? -186.62 : (isVideo ? -99.65 : -392.64))));
      const repinW = Number(headWeights.REPIN_WEIGHT ?? (isStory ? 133.22 : (isProduct ? 133.83 : (isVideo ? 109.54 : 118.07))));
      individualProdScore = Number(((clickW * pClick) + (longClickW * pLongClick) + (shortClickW * pShortClick) + (repinW * pRepin)).toFixed(2));
    }
  }

  if (individualProdScore === 0) {
    if (isProduct) individualProdScore = Number(((111.72 * pClick) + (137.80 * pLongClick) - (186.62 * pShortClick) + (133.83 * pRepin)).toFixed(2));
    else if (isVideo) individualProdScore = Number(((0.05 * pClick) + (0.04 * pLongClick) - (99.65 * pShortClick) + (109.54 * pRepin)).toFixed(2));
    else if (isStory) individualProdScore = Number(((1.0 * pClick) + (0.5 * pLongClick) - (100.34 * pShortClick) + (133.22 * pRepin)).toFixed(2));
    else individualProdScore = Number(((1.97 * pClick) + (0.09 * pLongClick) - (392.64 * pShortClick) + (118.07 * pRepin)).toFixed(2));
  }

  return {
    seed_pin_id: String(seedPinId),
    candidate_pin_id: candidatePinId,
    title,
    title_tier: titleInfo.title_tier,
    auto_alt_text: resolvedAutoAlt,
    dominant_color: dominantColor,
    aspect_ratio: aspectRatio,
    saves,
    save_count: saves,
    has_explicit_saves: hasExplicitSaves,
    repins,
    repin_count: repins,
    has_explicit_repins: hasExplicitRepins,
    save_rate: saveRate,
    domain,
    clean_domain: cleanDomain,
    destination_url: creatorLinkMeta.destination_url,
    creator_username: creatorLinkMeta.creator_username,
    creator_name: creatorLinkMeta.creator_name,
    is_product: isProduct,
    ocr_text: ocrText,
    pin_created_at: pinCreatedAt,
    age_days: ageDays,
    daily_velocity: dailyVelocity,
    provenance_engine: provenanceEngine,
    individual_prod_score: individualProdScore,
    recgpt_transition_score: recgptTransitionScore,
    sequence_role: sequenceRole,
    image_url: imageUrl,
    is_video: isVideo
  };
}

export function extractPinsFromEntity(item) {
  const pins = [];
  if (!item || typeof item !== 'object') return pins;

  const isContainerOrHeader = (entity) => {
    if (!entity || typeof entity !== 'object') return true;
    return Boolean(
      entity.container_type != null ||
      entity.story_type === 'related_modules_header' ||
      entity.story_type === 'BUBBLE_ONE_COL' ||
      entity.story_type === 'explore_article' ||
      entity.story_type === 'guide' ||
      entity.node_id === '__EMPTY__' ||
      entity.type === 'story' ||
      entity.type === 'explorearticle' ||
      entity.type === 'guide'
    );
  };

  const moduleMarker = item.source_module || item.module_id || item.name || item.type || item.module_type || '';
  const attachMeta = (p) => {
    if (p && typeof p === 'object' && !isContainerOrHeader(p)) {
      const pId = String(p.id || p.pin_id || '').trim();
      if (pId && !pId.startsWith('-') && /^\d{10,30}$/.test(pId)) {
        if (!p._parent_module && moduleMarker) p._parent_module = moduleMarker;
        pins.push(p);
      }
    }
  };

  if (Array.isArray(item.pins)) for (const p of item.pins) attachMeta(p);
  if (Array.isArray(item.objects)) for (const p of item.objects) attachMeta(p);
  if (Array.isArray(item.items)) for (const p of item.items) attachMeta(p);

  const rawId = String(item.id || item.pin_id || '').trim();
  if (!isContainerOrHeader(item) && rawId && !rawId.startsWith('-') && /^\d{10,30}$/.test(rawId)) {
    const hasMedia = Boolean(item.images || item.videos || item.story_pin_data || item.image_large_url || item.image_medium_url);
    if (item.type === 'pin' || hasMedia) attachMeta(item);
  }
  return pins;
}

const MAX_GUIDED_SEARCH_DEPTH = 24;

export function captureGuidedSearchCapsules(obj, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap, env = process.env, maxDepth = MAX_GUIDED_SEARCH_DEPTH }, depth = 0, seen = new WeakSet()) {
  const depthCap = Number.isFinite(Number(maxDepth)) && Number(maxDepth) >= 0
    ? Math.min(MAX_GUIDED_SEARCH_DEPTH, Math.trunc(Number(maxDepth)))
    : MAX_GUIDED_SEARCH_DEPTH;
  if (!obj || typeof obj !== 'object' || depth > depthCap || seen.has(obj)) return;
  seen.add(obj);
  const hasExploreSignal = (
    obj.type === 'explorearticle' ||
    obj.story_type === 'BUBBLE_ONE_COL' ||
    obj.story_type === 'explore_article' ||
    obj.story_type === 'guide' ||
    Boolean(obj.cover_images && (obj.title?.format || obj.title)) ||
    Boolean(obj.cover_image && (obj.title?.format || obj.title)) ||
    Boolean(obj.node_id && String(obj.node_id).startsWith('RXhwbG9yZUFydGljbGU'))
  );

  if (hasExploreSignal) {
    const qTerm = cleanString(obj.title) || cleanString(obj.copy?.title) || cleanString(obj.query) || cleanString(obj.label);
    if (qTerm && !['more to explore', 'related pins', 'ideas', 'explore', 'explore ideas'].includes(qTerm.toLowerCase())) {
      guidedSearchBubbles.add(qTerm);
      const imgUrl = cleanString(
        obj.cover_images?.[0]?.['750x']?.url ||
        obj.cover_images?.[0]?.url ||
        obj.cover_image?.['750x']?.url ||
        obj.cover_image?.url ||
        obj.images?.['750x']?.url ||
        obj.images?.['474x']?.url ||
        obj.images?.orig?.url ||
        obj.image_large_url ||
        obj.image_medium_url ||
        obj.image_url ||
        ''
      );
      const searchUrl = cleanString(obj.link || obj.action_link || obj.url) || `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(qTerm)}`;
      const nodeId = cleanString(obj.node_id || obj.id || '');
      const normalized = qTerm.toLowerCase().trim();
      if (!guidedSearchCapsulesMap.has(normalized)) {
        console.log(`[+] Captured Guided Search Capsule: ${redactKeyword(qTerm, { env })}`);
        guidedSearchCapsulesMap.set(normalized, {
          seed_pin_id: pinId,
          query_term: qTerm,
          normalized_query: normalized,
          image_url: imgUrl,
          search_url: searchUrl,
          node_id: nodeId
        });
      }
    }
  }

  if (depth >= depthCap) return;
  for (const key of ['objects', 'items', 'bubbles', 'expanded_viewport_objects']) {
    if (Array.isArray(obj[key])) {
      for (const sub of obj[key]) {
        captureGuidedSearchCapsules(sub, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap, env, maxDepth: depthCap }, depth + 1, seen);
      }
    }
  }
}
