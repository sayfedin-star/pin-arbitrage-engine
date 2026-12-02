/**
 * Unified Single-Database Pin Repository (SSOT Barrel)
 *
 * Thin Layer L3 barrel re-exporting atomic batch ingestion and 4-pillar live
 * sync from dedicated modules (`batch-writer.mjs` and `four-pillar-sync.mjs`).
 */

export { ingestPinsBatch } from './batch-writer.mjs';
export { syncPinAcrossAllFourPillars } from './four-pillar-sync.mjs';
