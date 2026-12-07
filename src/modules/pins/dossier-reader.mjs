/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier Public Facade (`< 80 LOC`):
 * - `synthesizeCanonicalMasterRecord`: Unifies UMP + `workspace_newborn_pins` overlay.
 * - `getPinDossier`: Fail-closed pure read returning unified dossier (or `null` if missing).
 * - `fetchUniversalPinDossier`: Fail-closed unified dossier returning canonical `#19 §6` payload
 *   or structured `{ success: false, error: 'DB_UNAVAILABLE' | 'NOT_FOUND' }` envelope.
 */

import { synthesizeCanonicalMasterRecord } from './dossier-normalizers.mjs';
import { loadRawPinDossierRows } from './dossier-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

export { synthesizeCanonicalMasterRecord };

/**
 * Pure Read-Only Pin Dossier (`getPinDossier`).
 * Throws on any sub-loader DB error (fail-closed); returns `null` if pin not found.
 */
export async function getPinDossier(
  sql,
  pinId,
  { snapshotLimit = 90, workspaceId = null, wsAnchorDateOverride = undefined, focusedKeywordId = null, range = 'all' } = {}
) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId || !sql) return null;

  const raw = await loadRawPinDossierRows(sql, cleanPinId, snapshotLimit, workspaceId, { wsAnchorDateOverride });
  if (raw.dbError) throw raw.dbError;
  if (!raw.pin && !raw.newbornContextRow) return null;

  const built = buildUnifiedDossier({ ...raw, cleanPinId, focusedKeywordId, range });
  return built?.notFound ? null : built;
}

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
