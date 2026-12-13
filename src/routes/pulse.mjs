/**
 * src/routes/pulse.mjs
 *
 * Native Fastify Route Plugin for Rising Pins Pulse (`GET /api/pulse/:window`).
 * Strictly accepts ONLY `'24h'` and `'3d'` windows; rejects `5d`/`7d`/`10d`/`15d`/`30d`/invalid with HTTP 400.
 */

import { getGlobal24hPulseService } from '../modules/pulse/service.mjs';
import { parseStrictPulseWindow } from '../modules/pulse/pulse-queries-kpis.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { PULSE_24H_200_SCHEMA } from './schemas/domains-pulse-schema.mjs';

export async function pulseRoutesPlugin(app) {
  app.get('/api/pulse/:window', {
    schema: {
      response: {
        200: PULSE_24H_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = searchParams.get('folder_id') || searchParams.get('folderId') || '';
    const isTruthy = (val) => {
      const s = String(val || '').trim().toLowerCase();
      return s === 'true' || s === '1' || s === 'yes';
    };
    const forceRefresh =
      isTruthy(searchParams.get('force_refresh')) ||
      isTruthy(searchParams.get('refresh')) ||
      isTruthy(searchParams.get('force'));
    const bypassCache = isTruthy(searchParams.get('bypass_cache'));

    try {
      const pathWindow = parseStrictPulseWindow(request.params?.window).window;
      const queryWindowRaw = searchParams.get('window');
      const windowParam = (queryWindowRaw !== null && String(queryWindowRaw).trim() !== '')
        ? parseStrictPulseWindow(queryWindowRaw).window
        : pathWindow;

      if (folderId && folderId !== 'all') {
        const parsedFid = parseStrictPositiveInt(folderId);
        if (!parsedFid) {
          return jsonResponse({
            success: false,
            error: 'BAD_REQUEST',
            message: 'Valid positive integer folder_id is required'
          }, 400);
        }
        await assertFolderInWorkspace(sql, parsedFid, workspaceId);
      }

      const payload = await getGlobal24hPulseService(sql, env, {
        folderId,
        workspaceId,
        window: windowParam,
        forceRefresh,
        bypassCache,
        ctx
      });
      return jsonResponse(payload, 200, 10);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({
          success: false,
          error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(err.message)
        }, err.status);
      }
      console.error('[Pulse Route Error]', err.message);
      return jsonResponse({
        success: false,
        error: 'PULSE_SERVICE_ERROR',
        message: redactSecrets(err.message)
      }, 500);
    }
  });
}
