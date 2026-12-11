/**
 * src/domain/pin-intelligence.mjs
 *
 * Single Source of Truth (SSOT) Domain Intelligence Facade (`< 50 LOC`):
 * - Domain normalization & lemmatization (`./pin-intelligence-domain.mjs`)
 * - Visual annotation cleaning & canonical 5-tier pin titles (`./pin-intelligence-titles.mjs`)
 * - 48-field metadata builder, 18h freshness gate & cluster detector (`./pin-intelligence-meta.mjs`)
 */

export {
  normalizeCleanDomain,
  normalizeExternalDomain,
  normalizeWordLemma
} from './pin-intelligence-domain.mjs';
export {
  PIN_TITLE_TIERS,
  hasUnicodeAlnum,
  isAiVisionCaptionTitle,
  cleanPinTitleCandidate,
  extractAuthenticPinTitle,
  resolveAuthenticPinTitle
} from './pin-title-engine.mjs';
export {
  CORRUPTED_OBJECT_STRING_RE,
  MAX_VISUAL_ANNOTATION_TAGS,
  normalizeAnnotationTag,
  formatTagTitleCase,
  sanitizeVisualAnnotations,
  extractCanonicalAnnotations,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle
} from './pin-intelligence-titles.mjs';
export {
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment,
  isAggregatedClusterPin
} from './pin-intelligence-meta.mjs';
