/**
 * scripts/lib/cluster-intel-parser.mjs
 *
 * Pin candidate parsing, nested entity extraction, and Guided Search Capsule extraction
 * from `RelatedModulesResource/get` payloads.
 */

import { normalizeCleanDomain } from '../../src/utils.mjs';
import { extractCreatorAndLinkMeta } from '../../src/modules/related-pins/graph-writer.mjs';
import {
  cleanString,
  detectEngineProvenance,
  isCulinaryCandidate,
  classifySequenceRole,
  cleanHumanTitle
} from './cluster-intel-scoring.mjs';
import { redactKeyword } from './ci-redaction.mjs';

/**
 * Extract pin fields with complete fallback chain (never fabricating 180d age when date is omitted).
 */
export function parsePinCandidate(pin, seedPinId, parentEntity = null, utilityWeights = null, seedClusterType = 'GENERAL') {
  if (!pin || typeof pin !== 'object') return null;

  const candidatePinId = String(pin.id || pin.pin_id || '').trim();
  if (!candidatePinId || candidatePinId === String(seedPinId) || candidatePinId.startsWith('-') || !/^\d+$/.test(candidatePinId)) {
    return null;
  }

  let title = (
    cleanString(pin.title) ||
    cleanString(pin.grid_title) ||
    cleanString(pin.rich_summary?.display_name) ||
    cleanString(pin.story_pin_data?.metadata?.pin_title)
  );

  if (!title || /^(the\s+|a\s+)?(recipe|instructions|advertisement)\s+for\b.*(shown|displayed)/i.test(title)) {
    const humanTitle = cleanHumanTitle(cleanString(pin.auto_alt_text), pin.description, cleanString(pin.board?.name));
    if (humanTitle) title = humanTitle;
  }

  if (!title) {
    const boardName = cleanString(pin.board?.name);
    const domainName = cleanString(pin.domain) || cleanString(pin.link_domain?.id);
    if (boardName) title = `${boardName} Idea`;
    else if (domainName && !['uploaded by user', 'uploaded-by-user', 'organic'].includes(domainName.toLowerCase())) {
      title = `Content via ${domainName}`;
    } else if (pin.is_video || pin.story_pin_data) title = '[Video Pin without Title]';
    else title = '[Pin without Title]';
  }

  const creatorLinkMeta = extractCreatorAndLinkMeta(pin, { rawText: true });
  const rawDomain = cleanString(pin.domain) || cleanString(pin.link_domain?.id) || cleanString(pin.link);
  const cleanDomain = creatorLinkMeta.clean_domain || normalizeCleanDomain(rawDomain, { strictFqdn: true }) || null;
  const normalizedRawDomain = rawDomain && !['uploaded by user', 'uploaded-by-user', 'organic'].includes(rawDomain.toLowerCase())
    ? rawDomain.toLowerCase()
    : '';
  const domain = cleanDomain || normalizedRawDomain || 'uploaded by user';

  if ((seedClusterType === 'BAKERY_DESSERT' || seedClusterType === 'CULINARY') && !isCulinaryCandidate(title, domain, pin.description || '')) {
    return null;
  }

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
  const hasExplicitRepins =
    rawExplicitRepins !== null &&
    rawExplicitRepins !== undefined &&
    String(rawExplicitRepins).trim() !== '' &&
    Number.isFinite(Number(rawExplicitRepins));
  const repins = hasExplicitRepins ? Math.max(0, Math.round(Number(rawExplicitRepins))) : null;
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
  const ocrText = cleanString(pin.auto_alt_text);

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
  let dailyVelocity = 0;
  if (hasExplicitDate && pinCreatedAt) {
    ageDays = Math.max(1, Math.floor((Date.now() - new Date(pinCreatedAt).getTime()) / 86400000));
    const rawVelocity = effectiveSaves > 0 ? Number((effectiveSaves / ageDays).toFixed(2)) : 0;
    dailyVelocity = Math.min(rawVelocity, 1000.0);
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

  const ingestionMethod = cleanString(pin.method) || 'uploaded';
  const sequenceRole = classifySequenceRole(title, pin.description || '', ocrText, seedClusterType);

  let recgptTransitionScore = 0;
  let isRecgptCandidate = false;
  let baseAffinity = 0;
  if (sequenceRole === 'COMMERCIAL_TRANSACTION_HERO') {
    baseAffinity = 95.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'ACTIONABLE_PILLAR_GUIDE') {
    baseAffinity = 94.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'DESSERT_HERO') {
    baseAffinity = 95.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'SESSION_FINISHER') {
    baseAffinity = 94.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'BEVERAGE_PAIRING') {
    baseAffinity = 91.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'PASTRY_BITES') {
    baseAffinity = 88.0; isRecgptCandidate = true;
  } else if (sequenceRole === 'DINNER_ANCHOR') {
    baseAffinity = 90.0;
  } else if (sequenceRole === 'NAVBOOST_CO_VISITOR') {
    baseAffinity = 85.0;
  }

  if (baseAffinity > 0) {
    const engagementFactor = saveRate > 0
      ? (0.7 + 0.3 * Math.min(1.0, saveRate / 100))
      : (0.75 + 0.25 * Math.min(1.0, Math.log10(Math.max(effectiveSaves, 10)) / 5));
    recgptTransitionScore = Number(Math.min(99.9, baseAffinity * engagementFactor).toFixed(1));
  }

  const provenanceEngine = detectEngineProvenance(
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

  const visualEntropyScore = Number((Math.min(99.99, Math.abs(aspectRatio - 0.56) * 15 + (ocrText.length > 20 ? 12 : 5))).toFixed(2));

  return {
    seed_pin_id: String(seedPinId),
    candidate_pin_id: candidatePinId,
    title,
    dominant_color: dominantColor,
    aspect_ratio: aspectRatio,
    saves,
    save_count: saves,
    has_explicit_saves: hasExplicitSaves,
    repins,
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
    is_recgpt_candidate: isRecgptCandidate,
    visual_entropy_score: visualEntropyScore,
    image_url: imageUrl,
    is_video: isVideo,
    ingestion_method: ingestionMethod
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
      if (pId && !pId.startsWith('-') && /^\d+$/.test(pId)) {
        if (!p._parent_module && moduleMarker) p._parent_module = moduleMarker;
        pins.push(p);
      }
    }
  };

  if (Array.isArray(item.pins)) for (const p of item.pins) attachMeta(p);
  if (Array.isArray(item.objects)) for (const p of item.objects) attachMeta(p);
  if (Array.isArray(item.items)) for (const p of item.items) attachMeta(p);

  const rawId = String(item.id || item.pin_id || '').trim();
  if (!isContainerOrHeader(item) && rawId && !rawId.startsWith('-') && /^\d+$/.test(rawId)) {
    const hasMedia = Boolean(item.images || item.videos || item.story_pin_data || item.image_large_url || item.image_medium_url);
    if (item.type === 'pin' || hasMedia) attachMeta(item);
  }
  return pins;
}

export function captureGuidedSearchCapsules(obj, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap, env = process.env }) {
  if (!obj || typeof obj !== 'object') return;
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

  for (const key of ['objects', 'items', 'bubbles', 'expanded_viewport_objects']) {
    if (Array.isArray(obj[key])) {
      for (const sub of obj[key]) {
        captureGuidedSearchCapsules(sub, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap, env });
      }
    }
  }
}
