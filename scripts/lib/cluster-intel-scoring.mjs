/**
 * scripts/lib/cluster-intel-scoring.mjs
 *
 * Pure text normalization, RecGPT sequence-role classification,
 * retrieval provenance detection, color centroid quantization, and NLP token scoring.
 */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'are', 'was',
  'were', 'will', 'would', 'can', 'could', 'should', 'about', 'into', 'over',
  'after', 'how', 'what', 'when', 'where', 'why', 'who', 'which', 'best',
  'easy', 'make', 'made', 'simple', 'quick', 'your', 'you', 'our', 'all',
  'any', 'each', 'more', 'most', 'just', 'only', 'very', 'too', 'also',
  'than', 'then', 'now', 'here', 'there', 'they', 'them', 'their', 'she',
  'her', 'him', 'his', 'its', 'not', 'nor', 'but', 'out', 'down', 'off',
  'through', 'under', 'between', 'during', 'without', 'shown', 'show',
  'shows', 'showing', 'instructions', 'instruction', 'advertisement', 'ad',
  'displayed', 'display', 'photo', 'photos', 'picture', 'pictures', 'image',
  'images', 'video', 'videos', 'pin', 'pins', 'ideas', 'idea', 'guide',
  'tutorial', 'read', 'click', 'link', 'page', 'post', 'view', 'check',
  'background', 'close', 'overhead'
]);

export function cleanString(val) {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') return String(val);
  if (val && typeof val === 'object') {
    if (typeof val.format === 'string' && val.format.trim()) return val.format.trim();
    if (typeof val.text === 'string' && val.text.trim()) return val.text.trim();
    if (typeof val.title === 'string' && val.title.trim()) return val.title.trim();
    if (typeof val.display_name === 'string' && val.display_name.trim()) return val.display_name.trim();
    if (typeof val.label === 'string' && val.label.trim()) return val.label.trim();
    if (typeof val.query === 'string' && val.query.trim()) return val.query.trim();
  }
  return '';
}

export function detectEngineProvenance(
  pin,
  parentEntity,
  saves = 0,
  saveRate = 0,
  dailyVelocity = 0,
  ageDays = null,
  _isRecgptCandidate = false,
  _recgptTransitionScore = 0,
  sequenceRole = ''
) {
  const markers = [
    pin?.logging_data?.source_module,
    pin?.origin_module,
    pin?._parent_module,
    pin?.source_module,
    parentEntity?.source_module,
    parentEntity?.module_id,
    parentEntity?.name,
    parentEntity?.type
  ].filter(Boolean).map((s) => String(s).toUpperCase());

  const combined = markers.join(' ');
  if (combined.includes('NAVBOOST') || combined.includes('CO_VISIT')) return 'P2P_NAVBOOST';
  if (combined.includes('RANDOMWALK') || combined.includes('PIXIE')) return 'P2P_RANDOMWALK';
  if (combined.includes('RECGPT') || combined.includes('SEQUENTIAL')) return 'P2P_RECGPT';
  if (combined.includes('FRESH') || combined.includes('COLD_START')) return 'FRESH_COLD_START';
  if (combined.includes('SHOPPING') || combined.includes('PLP_CORPUS') || combined.includes('MERCHANT')) return 'P2P_SHOPPING_CORPUS';
  if (combined.includes('TWO_TOWER')) return 'P2P_TWO_TOWER';

  if (pin.is_eligible_for_pdp || (pin.price_value && Number(pin.price_value) > 0) || pin.product_metadata || (Array.isArray(pin.shopping_flags) && pin.shopping_flags.length > 0)) {
    return 'P2P_SHOPPING_CORPUS';
  }
  if (ageDays !== null && ageDays !== undefined && Number.isFinite(ageDays) && ageDays <= 22 && saves < 800) {
    return 'FRESH_COLD_START';
  }
  if (saves >= 6500 || (dailyVelocity !== null && dailyVelocity >= 20.0) || (saveRate >= 35.0 && dailyVelocity !== null && dailyVelocity >= 10.0)) {
    return 'P2P_NAVBOOST';
  }
  const isSequentialPairRole = ['COMMERCIAL_TRANSACTION_HERO', 'ACTIONABLE_PILLAR_GUIDE', 'INSPIRATION_CURATION'].includes(sequenceRole);
  if (isSequentialPairRole && saves >= 350) return 'P2P_RECGPT';
  if (saves >= 1200) return 'P2P_RANDOMWALK';
  return 'P2P_TWO_TOWER';
}

/**
 * Niche-agnostic RecGPT sequence role classifier.
 */
export function classifySequenceRole(title = '', description = '', ocrText = '') {
  const fullText = `${title || ''} ${description || ''} ${ocrText || ''}`.toLowerCase();

  const isCommercial = /\b(buy|shop|sale|deal|discount|price|order|coupon|store|etsy|amazon|product)\b/i.test(fullText);
  const isActionableGuide = /\b(how to|guide|tutorial|steps|step by step|diy|tips|checklist|routine|plan|template|pattern)\b/i.test(fullText);
  const isInspirationCuration = /\b(ideas|inspiration|aesthetic|style|design|decor|outfit|collection|lookbook|trends)\b/i.test(fullText);

  if (isCommercial) return 'COMMERCIAL_TRANSACTION_HERO';
  if (isActionableGuide) return 'ACTIONABLE_PILLAR_GUIDE';
  if (isInspirationCuration) return 'INSPIRATION_CURATION';
  return 'NAVBOOST_CO_VISITOR';
}

export function cleanHumanTitle(rawAltText = '', rawDesc = '', boardName = '') {
  let cleaned = '';

  if (rawAltText && typeof rawAltText === 'string') {
    let text = rawAltText.trim();
    text = text.replace(/^(the\s+|a\s+|an\s+)?(recipe|instructions|directions|guide|tutorial|advertisement|ad|photo|picture|image|dish|menu)\s+(for|to\s+make|to|of)\s+/i, '');
    text = text.replace(/^(a\s+|an\s+)?(close\s*up\s+of|top\s+view\s+of|overhead\s+view\s+of)\s+/i, '');
    text = text.replace(/\s+(is|are)\s+(shown|displayed).*$/i, '');
    text = text.replace(/\s+(on\s+a\s+(white\s+)?(table|plate|bowl|counter|board|background)).*$/i, '');
    text = text.replace(/[\s.,;:–—-]+$/, '').trim();
    if (text.length >= 3 && !/^(shown|image|photo|recipe|instructions|ad|advertisement)$/i.test(text)) {
      cleaned = text.charAt(0).toUpperCase() + text.slice(1);
    }
  }

  if (!cleaned && rawDesc && typeof rawDesc === 'string') {
    const desc = rawDesc.trim();
    const firstSegment = desc.split(/[\r\n|•–—]|\.\s+/)[0]?.trim();
    if (firstSegment && firstSegment.length >= 4 && firstSegment.length <= 90) {
      cleaned = firstSegment.charAt(0).toUpperCase() + firstSegment.slice(1);
    } else if (desc.length > 0) {
      cleaned = desc.slice(0, 60).trim();
    }
  }

  if (!cleaned && boardName && typeof boardName === 'string') {
    const bName = boardName.trim();
    if (bName.length >= 3 && !/^(pins?|my\s+pins?|food|recipes?)$/i.test(bName)) {
      cleaned = `${bName} Inspiration`;
    }
  }

  return cleaned.replace(/[\s.,;:–—-]+$/, '').trim();
}

function quantizeHex(hex) {
  if (!hex || typeof hex !== 'string') return null;
  const clean = hex.replace('#', '').toLowerCase();
  if (clean.length < 6 || clean === '888888') return null;
  const r = parseInt(clean.substring(0, 2), 16);
  const g = parseInt(clean.substring(2, 4), 16);
  const b = parseInt(clean.substring(4, 6), 16);
  if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
  const step = 40;
  const qr = Math.min(255, Math.round(r / step) * step).toString(16).padStart(2, '0');
  const qg = Math.min(255, Math.round(g / step) * step).toString(16).padStart(2, '0');
  const qb = Math.min(255, Math.round(b / step) * step).toString(16).padStart(2, '0');
  return `#${qr}${qg}${qb}`;
}

export function computeColorCentroids(candidates) {
  if (candidates.length === 0) return [];
  const clusters = new Map();
  let validCount = 0;
  for (const c of candidates) {
    if (!c.dominant_color || typeof c.dominant_color !== 'string') continue;
    const raw = c.dominant_color.trim().toLowerCase();
    if (!raw || raw === '#888888') continue;
    const bucket = quantizeHex(raw);
    if (!bucket) continue;
    validCount++;
    if (!clusters.has(bucket)) clusters.set(bucket, { hex: raw, count: 0 });
    clusters.get(bucket).count++;
  }

  const denom = validCount > 0 ? validCount : candidates.length;
  return Array.from(clusters.values())
    .map((c) => ({
      color: c.hex,
      count: c.count,
      percentage: Number(((c.count / denom) * 100).toFixed(1))
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
}

export function computeHighSaveTokens(candidates) {
  if (candidates.length === 0) return [];
  const tokenMap = new Map();

  for (const candidate of candidates) {
    const text = `${candidate.title || ''} ${candidate.ocr_text || ''}`.toLowerCase();
    const rawTokens = text.split(/[^a-z0-9]+/);
    const seenInDoc = new Set();
    const saves = Number(candidate.saves || 0);
    const saveRate = Number(candidate.save_rate || 0);
    const docWeight = saveRate > 0 ? saveRate : Number((Math.log10(Math.max(saves, 10)) * 20).toFixed(2));

    for (const raw of rawTokens) {
      if (raw.length < 3 || /^\d+$/.test(raw) || STOP_WORDS.has(raw)) continue;
      if (!tokenMap.has(raw)) tokenMap.set(raw, { tf: 0, weighted_score: 0 });
      const stat = tokenMap.get(raw);
      stat.tf += 1;
      if (!seenInDoc.has(raw)) {
        stat.weighted_score += docWeight;
        seenInDoc.add(raw);
      }
    }
  }

  return Array.from(tokenMap.entries())
    .map(([token, data]) => ({
      token,
      tf: data.tf,
      weighted_score: Number(data.weighted_score.toFixed(2))
    }))
    .sort((a, b) => b.weighted_score - a.weighted_score)
    .slice(0, 25);
}
