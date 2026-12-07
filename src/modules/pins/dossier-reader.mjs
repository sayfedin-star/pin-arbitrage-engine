/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier Public Facade (`< 60 LOC`):
 * - `synthesizeCanonicalMasterRecord`: Unifies UMP + `workspace_newborn_pins` overlay.
 * - `fetchUniversalPinDossier`: Fail-closed unified dossier returning canonical `#19 §6` payload
 *   or structured `{ success: false, error: 'DB_UNAVAILABLE' | 'NOT_FOUND' }` envelope.
 */

import { synthesizeCanonicalMasterRecord } from './dossier-normalizers.mjs';
import { loadRawPinDossierRows } from './dossier-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

export { synthesizeCanonicalMasterRecord };

/**
 * Unified Universal Pin Dossier (`fetchUniversalPinDossier`).
 * Fail-closed: returns `{ success: false, error: 'DB_UNAVAILABLE' }` if ANY sub-loader fails.
 */
export async function fetchUniversalPinDossier({
  sql = null,
  pinId,
  workspaceId = null,
  wsAnchorDateOverride = undefined,
  focusedKeywordId = null,
  range = 'all'
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) throw new Error('Pin ID is required');
  if (!sql) {
    return {
      success: false,
      error: 'DB_UNAVAILABLE',
      reason: 'MISSING_SQL_CLIENT',
      message: 'Database connection is not configured.'
    };
  }

  const raw = await loadRawPinDossierRows(sql, cleanPinId, 90, workspaceId, { wsAnchorDateOverride });
  if (raw.dbError) {
    return {
      success: false,
      error: 'DB_UNAVAILABLE',
      reason: raw.dbError.code || 'DB_ERROR',
      message: `Database query failed for pin ${cleanPinId}.`
    };
  }

  const built = buildUnifiedDossier({ ...raw, cleanPinId, focusedKeywordId, range });
  if (built?.notFound) {
    return {
      success: false,
      error: 'NOT_FOUND',
      message: `Pin ${cleanPinId} not found in any intelligence pillar.`
    };
  }

  return built;
}
