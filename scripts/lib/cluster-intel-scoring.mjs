/**
 * scripts/lib/cluster-intel-scoring.mjs
 *
 * Pure text normalization, RecGPT sequential-pair cue matching,
 * and retrieval provenance detection.
 */

const COMMERCIAL_PAIR_CUE_RE = /\b(buy|shop|sale|deal|discount|price|order|coupon|store|etsy|amazon|product)\b/i;
const GUIDE_PAIR_CUE_RE = /\b(how to|guide|tutorial|steps|step by step|diy|tips|checklist|routine|plan|template|pattern)\b/i;
const INSPIRATION_PAIR_CUE_RE = /\b(ideas|inspiration|aesthetic|style|design|decor|outfit|collection|lookbook|trends)\b/i;

function hasSequentialPairCue(title = '', description = '', ocrText = '') {
  const fullText = `${title || ''} ${description || ''} ${ocrText || ''}`;
  return COMMERCIAL_PAIR_CUE_RE.test(fullText)
    || GUIDE_PAIR_CUE_RE.test(fullText)
    || INSPIRATION_PAIR_CUE_RE.test(fullText);
}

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
  textHint = null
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

  if (pin?.is_eligible_for_pdp || (pin?.price_value && Number(pin.price_value) > 0) || pin?.product_metadata || (Array.isArray(pin?.shopping_flags) && pin.shopping_flags.length > 0)) {
    return 'P2P_SHOPPING_CORPUS';
  }
  if (ageDays !== null && ageDays !== undefined && Number.isFinite(ageDays) && ageDays <= 22 && saves < 800) {
    return 'FRESH_COLD_START';
  }
  if (saves >= 6500 || (dailyVelocity !== null && dailyVelocity >= 20.0) || (saveRate >= 35.0 && dailyVelocity !== null && dailyVelocity >= 10.0)) {
    return 'P2P_NAVBOOST';
  }
  const hintTitle = textHint?.title ?? cleanString(pin?.title || pin?.grid_title);
  const hintDesc = textHint?.description ?? cleanString(pin?.description);
  const hintOcr = textHint?.ocrText ?? cleanString(pin?.ocr_text);
  if (saves >= 350 && hasSequentialPairCue(hintTitle, hintDesc, hintOcr)) return 'P2P_RECGPT';
  if (saves >= 1200) return 'P2P_RANDOMWALK';
  return 'P2P_TWO_TOWER';
}
