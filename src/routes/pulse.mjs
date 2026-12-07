/**
 * src/routes/pulse.mjs
 *
 * Native Fastify Route Plugin for Global 24-Hour Algorithmic Pulse (`GET /api/pulse/24h`).
 * Extracted from retired `src/routes/cluster.mjs`.
 */

import { getGlobal24hPulseService } from '../modules/pulse/service.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { PULSE_24H_200_SCHEMA } from './schemas/domains-pulse-schema.mjs';

export async function pulseRoutesPlugin(app) {
  app.get('/api/pulse/24h', {
    schema: {
      response: {
        200: PULSE_24H_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = searchParams.get('folder_id') || searchParams.get('folderId') || '';
    const windowParam = searchParams.get('window') || '24h';
    const forceRefresh =
      searchParams.get('force_refresh') === 'true' ||
      searchParams.get('refresh') === 'true' ||
      searchParams.get('force') === 'true';
    const minAudience = Number(searchParams.get('min_audience') || searchParams.get('minAudience') || 0);

    try {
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
        minAudience,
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
      console.error('[Pulse 24h Route Error]', err.message);
      return jsonResponse({
        success: false,
        error: 'PULSE_SERVICE_ERROR',
        message: redactSecrets(err.message)
      }, 500);
    }
  });
}
