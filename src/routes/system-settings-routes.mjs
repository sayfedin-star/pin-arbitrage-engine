/**
 * src/routes/system-settings-routes.mjs
 *
 * Layer-5 Global System Settings Routes (`<= 90 NL`, 0 workspace cache invalidation):
 * - `GET /api/system/settings`: reads singleton global overnight stage toggles (`no-store`).
 * - `PATCH /api/system/settings`: validates strict `{ overnight_stages: { ... } }` body
 *   and atomically persists toggles via OID-3802 `jsonbParam`.
 */

import { jsonResponse } from '../http/security-and-response.mjs';
import {
  normalizeOvernightStagesPatch,
  getSystemSettings,
  updateSystemSettings
} from '../modules/system/system-settings-store.mjs';
import { hasOwn, isPlainObj } from './route-helpers.mjs';
import { SYSTEM_SETTINGS_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const SYSTEM_SETTINGS_PATH = '/api/system/settings';
const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

export function registerSystemSettingsRoutes(app) {
  app.get(SYSTEM_SETTINGS_PATH, buildOkResponseSchema(SYSTEM_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const data = await getSystemSettings(sql, { throwOnTransient: true });
    return jsonResponse({
      success: true,
      overnight_stages: data.overnight_stages,
      updated_at: data.updated_at
    }, 200, -1);
  });

  app.patch(SYSTEM_SETTINGS_PATH, buildOkResponseSchema(SYSTEM_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);

    let rawBody;
    try {
      rawBody = typeof request.json === 'function' ? await request.json() : (request.body ?? {});
    } catch (_) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Malformed JSON request body.' }, 400, -1);
    }

    if (!isPlainObj(rawBody)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
    }
    if (!hasOwn(rawBody, 'overnight_stages')) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Request body must include an "overnight_stages" object.'
      }, 400, -1);
    }
    const extraKeys = Object.keys(rawBody).filter((k) => k !== 'overnight_stages');
    if (extraKeys.length > 0) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: `Unknown top-level field(s): ${extraKeys.join(', ')}. Expected only "overnight_stages".`
      }, 400, -1);
    }

    const norm = normalizeOvernightStagesPatch(rawBody.overnight_stages);
    if (!norm.ok) {
      return jsonResponse({ success: false, error: norm.error || 'BAD_REQUEST', message: norm.message }, 400, -1);
    }

    const saved = await updateSystemSettings(sql, norm.stagesPatch);
    return jsonResponse({
      success: true,
      overnight_stages: saved.overnight_stages,
      updated_at: saved.updated_at
    }, 200, -1);
  });
}
