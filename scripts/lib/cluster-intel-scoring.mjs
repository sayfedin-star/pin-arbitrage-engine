/**
 * scripts/lib/cluster-intel-scoring.mjs
 *
 * Pure text normalization, RecGPT sequence-role classification,
 * and retrieval provenance detection.
 */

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
