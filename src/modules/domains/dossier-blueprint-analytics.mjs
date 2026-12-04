/**
 * src/modules/domains/dossier-blueprint-analytics.mjs
 *
 * Pure analytics, L0 HTML entity decoding, post-decode destination URL sanitization,
 * Sybil/PBN network metrics, marketing angle classification, and visual DNA extraction
 * for Domain Intelligence Deep Dossiers.
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

const TITLE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'in', 'of', 'to', 'a', 'on', 'easy',
  'recipe', 'recipes', 'how', 'make', 'best', 'that'
]);

/**
 * Single-pass L0 HTML entity decode + strict destination URL sanitization.
 */
export function decodeSafeDomainUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  return sanitizeDestinationUrl(rawUrl) || '';
}

export function decodeSafeDomainImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  return sanitizeHttpUrl(rawUrl, { allowRelative: false }) || '';
}

export function extractCleanSlug({ destinationUrl = '', boardName = '', isOrganicVault = false, boardNameDecoded = false } = {}) {
  if (isOrganicVault) {
    const cleanBoard = decodeWireTextOnce(boardName || '', boardNameDecoded).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return cleanBoard ? `/${cleanBoard}` : '/direct-uploads';
  }
  const safeUrl = decodeSafeDomainUrl(destinationUrl);
  if (safeUrl) {
    try {
      const u = new URL(safeUrl.startsWith('http') ? safeUrl : `https://${safeUrl}`);
      return (u.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    } catch (_) {}
  }
  return '/';
}

/**
 * Unpacks raw visual_annotations (JSON string or array of strings/objects) into decoded clean string tags.
 */
export function unpackVisualAnnotations(rawAnnotations) {
  if (Array.isArray(rawAnnotations) && isWireDecoded(rawAnnotations) && rawAnnotations.every((t) => typeof t === 'string')) {
    return markWireDecoded(rawAnnotations.map((t) => t.trim()).filter((t) => Boolean(t) && t !== '[object Object]'));
  }
  let parsed = [];
  if (Array.isArray(rawAnnotations)) {
    parsed = rawAnnotations;
  } else if (typeof rawAnnotations === 'string') {
    try { parsed = JSON.parse(rawAnnotations); } catch (_) {}
  }
  const arrDecoded = isWireDecoded(parsed);
  const out = (Array.isArray(parsed) ? parsed : [])
    .map((item) => {
      const rawTag = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' ? toSafePrimitiveString(item.name || item.tag || item.label || item.display_label || '') : '');
      return decodeWireTextOnce(rawTag, arrDecoded || isWireDecoded(item)).trim();
    })
    .filter((t) => Boolean(t) && t !== '[object Object]');
  return markWireDecoded(out);
}

export function computePinAgeDays(dateVal) {
  if (!dateVal) return null;
  const t = new Date(dateVal).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

/**
 * Computes Publisher Network Sybil Index & PBN detection metrics.
 * Combines HHI, Effective Creator Count, Bipartite Slug Overlap,
 * Creative Multiplication Ratio, Sybil Risk Score, and Classification Tier.
 */
export function computeSybilPbnMetrics({ allPins = [], accountsMap = new Map(), urlGroupsMap = new Map(), crossMap = new Map() } = {}) {
  const accounts = accountsMap instanceof Map ? Array.from(accountsMap.values()) : (Array.isArray(accountsMap) ? accountsMap : []);
  const urlGroups = urlGroupsMap instanceof Map ? Array.from(urlGroupsMap.values()) : (Array.isArray(urlGroupsMap) ? urlGroupsMap : []);
  const totalDomainPins = Math.max(1, allPins.length);
  const totalMoneySlugs = Math.max(1, urlGroups.length);

  let sumSquaredShare = 0;
  for (const acc of accounts) {
    const share = (acc.pins_count || 0) / totalDomainPins;
    sumSquaredShare += (share * share);
  }
  const hhi_creator_concentration = accounts.length > 0 ? Number(Math.min(1, Math.max(0, sumSquaredShare)).toFixed(4)) : 1;
  const effective_creator_count = hhi_creator_concentration > 0 ? Number((1 / hhi_creator_concentration).toFixed(2)) : 1.0;

  let multiCreatorSlugsCount = 0;
  for (const u of urlGroups) {
    const pins = u.pins || [];
    const creatorsOnSlug = new Set(pins.map((p) => p.creator_username).filter(Boolean));
    if (creatorsOnSlug.size > 1) multiCreatorSlugsCount++;
  }
  const bipartite_slug_overlap = Number((multiCreatorSlugsCount / totalMoneySlugs).toFixed(4));

  const uniqueCreatives = new Set(allPins.map((p) => p.image_signature || p.image_url || p.pin_id).filter(Boolean)).size;
  const creative_multiplication_ratio = Number((uniqueCreatives / totalMoneySlugs).toFixed(2));

  let sisterDomainsCount = 0;
  if (crossMap instanceof Map) {
    const allSister = new Set();
    for (const list of crossMap.values()) {
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item?.domain) allSister.add(item.domain);
        }
      }
    }
    sisterDomainsCount = allSister.size;
  }

  let sybil_risk_score = 0;
  if (accounts.length > 1) {
    const decentralizationScore = 1 - hhi_creator_concentration;
    const hhiComponent = decentralizationScore * 35;
    const overlapComponent = bipartite_slug_overlap * 35;
    const sisterComponent = Math.min(20, sisterDomainsCount * 5);
    const creativeComponent = Math.min(10, Math.max(0, (creative_multiplication_ratio - 1) * 2));
    sybil_risk_score = Math.min(100, Math.max(0, Math.round(hhiComponent + overlapComponent + sisterComponent + creativeComponent)));
  }

  let sybil_tier = 'ORGANIC_BRAND';
  if (sybil_risk_score >= 65) {
    sybil_tier = 'COORDINATED_SYBIL_RING';
  } else if (sybil_risk_score >= 30) {
    sybil_tier = 'AMPLIFIED_CURATION';
  }

  return {
    hhi_creator_concentration,
    effective_creator_count,
    bipartite_slug_overlap,
    creative_multiplication_ratio,
    sybil_risk_score,
    sybil_tier,
    multi_creator_slugs_count: multiCreatorSlugsCount,
    total_money_slugs: totalMoneySlugs,
    sister_domains_count: sisterDomainsCount
  };
}

/**
 * Detects marketing angle and search intent based on title, keywords, and visual annotations.
 */
export function detectMarketingAngle({ title = '', keywords = [], annotations = [], alreadyDecoded = false } = {}) {
  const annsDecoded = alreadyDecoded || isWireDecoded(annotations);
  const normAnnotations = (Array.isArray(annotations) ? annotations : [])
    .map((a) => decodeWireTextOnce(typeof a === 'string' ? a : toSafePrimitiveString(a?.name || a?.label || a?.tag || ''), annsDecoded || isWireDecoded(a)).trim())
    .filter(Boolean);
  const decodedTitle = decodeWireTextOnce(title || '', alreadyDecoded);
  const decodedKeywords = Array.isArray(keywords) ? keywords.map((k) => decodeWireTextOnce(k || '', alreadyDecoded)).join(' ') : '';
  const combined = `${decodedTitle} ${decodedKeywords} ${normAnnotations.join(' ')}`.toLowerCase();

  if (/\b(healthy|wellness|fitness|organic|clean|natural|minimal|mindful|self[- ]care|workout|keto|low carb|gluten[- ]free|holistic)\b/i.test(combined)) {
    return {
      angle: 'Health, Wellness & Lifestyle',
      intent_tag: 'Wellness / Specialized',
      badge_color: 'emerald'
    };
  }
  if (/\b(easy|quick|minute|min|simple|fast|instant|speedy|beginner|step[- ]by[- ]step|tutorial|hack|5 min|10 min|15 min|20 min|30 min)\b/i.test(combined)) {
    return {
      angle: 'Quick & Easy / Fast Guide',
      intent_tag: 'Speed & Simplicity',
      badge_color: 'amber'
    };
  }
  if (/\b(family|kid|children|budget|cheap|affordable|frugal|diy|home|organization|storage|small space|weeknight|practical|checklist|planner)\b/i.test(combined)) {
    return {
      angle: 'Family & Budget / Practical',
      intent_tag: 'Budget & Practical',
      badge_color: 'sky'
    };
  }
  if (/\b(aesthetic|luxury|modern|cozy|minimalist|boho|chic|trend|outfit|decor|makeover|design|inspiration|gourmet|premium|artisan)\b/i.test(combined)) {
    return {
      angle: 'Premium & Aesthetic / Inspiration',
      intent_tag: 'Aesthetic & Visual',
      badge_color: 'rose'
    };
  }
  if (/\b(party|holiday|wedding|gift|seasonal|spring|summer|fall|autumn|winter|christmas|halloween|thanksgiving|easter|event|celebration)\b/i.test(combined)) {
    return {
      angle: 'Seasonal & Event / Occasion',
      intent_tag: 'Seasonal / Occasion',
      badge_color: 'purple'
    };
  }

  return {
    angle: 'Classic & Evergreen Guide',
    intent_tag: 'Evergreen Classic',
    badge_color: 'slate'
  };
}

export function buildVisualDnaProfile(allPins = []) {
  const tagFreq = new Map();
  const colorFreq = new Map();
  const aspectFreq = new Map();
  const titleWords = new Map();

  for (const p of allPins) {
    const pinDecoded = isWireDecoded(p);
    if (Array.isArray(p.visual_annotations)) {
      const annsDecoded = pinDecoded || isWireDecoded(p.visual_annotations);
      for (const t of p.visual_annotations) {
        const rawTag = (typeof t === 'object' && t !== null)
          ? toSafePrimitiveString(t.name || t.tag || t.label || t.display_label || '')
          : toSafePrimitiveString(t);
        const cleanTag = decodeWireTextOnce(rawTag, annsDecoded || isWireDecoded(t)).trim();
        if (cleanTag && cleanTag !== '[object Object]') {
          tagFreq.set(cleanTag, (tagFreq.get(cleanTag) || 0) + 1);
        }
      }
    }
    const c = (p.dominant_color || '').trim().toLowerCase();
    const isPlaceholderColorHex = !c || !c.startsWith('#') || c === '#888888' || c === '#888' || c === '#1e1e24' || c === '#000000' || c === '#18181b' || c === '#121215';
    if (!isPlaceholderColorHex) {
      colorFreq.set(c, (colorFreq.get(c) || 0) + 1);
    }
    const ar = p.aspect_ratio || '2:3';
    aspectFreq.set(ar, (aspectFreq.get(ar) || 0) + 1);

    const words = decodeWireTextOnce(p.title || '', pinDecoded)
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !TITLE_STOP_WORDS.has(w));
    for (const w of words) {
      titleWords.set(w, (titleWords.get(w) || 0) + 1);
    }
  }

  const visualTagsCloud = Array.from(tagFreq.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  const totalRealColorPins = Math.max(1, Array.from(colorFreq.values()).reduce((sum, cnt) => sum + cnt, 0));
  const dominantColorsPalette = Array.from(colorFreq.entries())
    .map(([color, count]) => ({
      color,
      count,
      percentage: Math.round((count / totalRealColorPins) * 100)
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const topTitleKeywords = Array.from(titleWords.entries())
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  return {
    visual_tags_cloud: visualTagsCloud,
    dominant_colors_palette: dominantColorsPalette,
    aspect_ratios: Object.fromEntries(aspectFreq),
    top_title_keywords: topTitleKeywords
  };
}
