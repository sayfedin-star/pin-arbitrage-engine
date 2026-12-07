/**
 * src/routes/pins-related-routes.mjs
 *
 * Extracted Pin Dossier Related Pins Read & Manual `seed_deep` Fleet Launch Routes (`< 100 LOC`):
 * - `GET /api/pins/:pin_id/related-pins`
 * - `POST /api/pins/:pin_id/related-pins/crawl` ("Launch Related Fleet")
 */

import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { loadPinRelatedPinsContext } from '../modules/pins/dossier-related.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import {
  jsonResponse,
  clampLimit,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';

export function registerPinRelatedRoutes(app) {
  // GET /api/pins/:pin_id/related-pins
  app.get('/api/pins/:pin_id/related-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
      const limit = clampLimit(searchParams.get('limit'), 60, 200);
      const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);
      const payload = await loadPinRelatedPinsContext(sql, pinId, {
        workspaceId: effectiveWid,
        limit,
        offset
      });
      return jsonResponse({
        success: true,
        seed_pin_id: pinId,
        ...payload,
        limit,
        offset,
        related_pins: payload.nodes
      }, 200, 15);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({
          success: false,
          error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  });

  // POST /api/pins/:pin_id/related-pins/crawl ("Launch Related Fleet" unified seed_deep)
  app.post('/api/pins/:pin_id/related-pins/crawl', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }
    const body = await request.json().catch(() => ({}));
    try {
      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId: effectiveWid,
        folderId: body?.folder_id ?? body?.folderId ?? null,
        pinIds: [pinId],
        maxPages: body?.max_pages ?? body?.maxPages ?? 20,
        forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
        sourceType: 'manual',
        env
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.error || 'DISPATCH_FAILED',
          message: result.message || 'Failed to dispatch Related Pins Fleet.'
        }, result.status || 502, -1);
      }
      return jsonResponse({ success: true, ...result }, 202, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  });
}
