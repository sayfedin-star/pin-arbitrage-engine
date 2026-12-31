/**
 * src/routes/system-settings-routes.mjs
 *
 * Layer-5 Global System Settings Routes (`<= 90 NL`, 0 workspace cache invalidation):
 * - `GET /api/system/settings`: reads singleton global overnight stage toggles (`no-store`).
 * - `PATCH /api/system/settings`: validates strict `{ overnight_stages?: { ... }, enforce_daily_freshness_cap?: boolean }`
 *   body and atomically persists toggles via OID-3802 `jsonbParam`.
 */

import { jsonResponse } from '../http/security-and-response.mjs';
import {
  OVERNIGHT_POLICY_KEYS,
  DEFAULT_ENFORCE_DAILY_FRESHNESS_CAP,
  normalizeOvernightStagesPatch,
  getSystemSettings,
  updateSystemSettings
} from '../modules/system/system-settings-store.mjs';
import { hasOwn, isPlainObj } from './route-helpers.mjs';
import { SYSTEM_SETTINGS_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const SYSTEM_SETTINGS_PATH = '/api/system/settings';
const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const ALLOWED_TOP_LEVEL_KEYS = new Set(['overnight_stages', ...OVERNIGHT_POLICY_KEYS]);

function projectSettingsPayload(data) {
  return {
    success: true,
    overnight_stages: data.overnight_stages,
    enforce_daily_freshness_cap: typeof data.enforce_daily_freshness_cap === 'boolean'
      ? data.enforce_daily_freshness_cap
      : DEFAULT_ENFORCE_DAILY_FRESHNESS_CAP,
    updated_at: data.updated_at
  };
}

export function registerSystemSettingsRoutes(app) {
  app.get(SYSTEM_SETTINGS_PATH, buildOkResponseSchema(SYSTEM_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const data = await getSystemSettings(sql, { throwOnTransient: true });
    return jsonResponse(projectSettingsPayload(data), 200, -1);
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
    const extraKeys = Object.keys(rawBody).filter((k) => !ALLOWED_TOP_LEVEL_KEYS.has(k));
    if (extraKeys.length > 0) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: `Unknown top-level field(s): ${extraKeys.join(', ')}. Allowed: "overnight_stages", ${OVERNIGHT_POLICY_KEYS.map((k) => `"${k}"`).join(', ')}.`
      }, 400, -1);
    }
    const hasStages = hasOwn(rawBody, 'overnight_stages');
    const policyKeysPresent = OVERNIGHT_POLICY_KEYS.filter((k) => hasOwn(rawBody, k));
    if (!hasStages && policyKeysPresent.length === 0) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: `Request body must include "overnight_stages" and/or ${OVERNIGHT_POLICY_KEYS.map((k) => `"${k}"`).join(', ')}.`
      }, 400, -1);
    }

    const mergedPatch = {};
    if (hasStages) {
      const norm = normalizeOvernightStagesPatch(rawBody.overnight_stages);
      if (!norm.ok) {
        return jsonResponse({ success: false, error: norm.error || 'BAD_REQUEST', message: norm.message }, 400, -1);
      }
      const misplaced = OVERNIGHT_POLICY_KEYS.filter((k) => hasOwn(norm.stagesPatch, k));
      if (misplaced.length > 0) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: `Policy field(s) must be top-level, not nested in "overnight_stages": ${misplaced.join(', ')}.`
        }, 400, -1);
      }
      Object.assign(mergedPatch, norm.stagesPatch);
    }
    for (const key of policyKeysPresent) {
      if (typeof rawBody[key] !== 'boolean') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `${key} must be a strict boolean.` }, 400, -1);
      }
      mergedPatch[key] = rawBody[key];
    }

    const saved = await updateSystemSettings(sql, mergedPatch);
    return jsonResponse(projectSettingsPayload(saved), 200, -1);
  });
}
