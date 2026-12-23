/**
 * src/routes/workspaces.mjs
 *
 * V6 Workspaces, Central Workspace Settings & Multi-Cookie Vault Native Fastify Route Plugin
 * (`/api/workspaces`, `/api/workspaces/*`; cookie pool routes extracted to `./workspaces-cookie-routes.mjs`).
 */

import {
  jsonResponse,
  methodNotAllowedResponse,
  resolveRuntimeEnvMode,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import {
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { normalizeWorkspaceSettingsPatchBody, buildEnrichedWorkspaceSettingsResponse } from './workspaces-settings-payload.mjs';
import { registerWorkspaceCookieRoutes } from './workspaces-cookie-routes.mjs';
import { registerWorkspaceRetentionRoutes } from './workspaces-retention-routes.mjs';
import { registerSystemSettingsRoutes } from './system-settings-routes.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  buildWorkspaceCookieHeader,
  listWorkspaces,
  getWorkspaceById,
  createWorkspace,
  updateWorkspace,
  deleteWorkspace,
  updateWorkspaceSettings,
  invalidateWorkspaceCache
} from '../modules/workspaces/context.mjs';
import { WORKSPACES_LIST_200_SCHEMA, WORKSPACE_SETTINGS_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { hasOwn, isBypassCacheQuery, isPlainObj } from './route-helpers.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const STATIC_WORKSPACE_SUBPATH_ALLOW = {
  switch: 'POST',
  settings: 'GET, PATCH',
  cookies: 'GET, POST, DELETE',
  storage: 'GET',
  retention: 'POST'
};
const WORKSPACE_TAXONOMY_SETTING_KEYS = [
  'taxonomy_scope_include_related', 'taxonomy_refresh_days',
  'taxonomy_annotation_cooldown_days', 'taxonomy_unmapped_retry_days', 'taxonomy_min_annotation_pins',
  'empty_annotation_retry_enabled', 'empty_annotation_retry_days'
];

function hasWorkspaceTaxonomySettingMutation(patch) {
  if (!isPlainObj(patch)) return false;
  const targets = isPlainObj(patch.extraction_targets) ? patch.extraction_targets : null;
  return WORKSPACE_TAXONOMY_SETTING_KEYS.some((k) => hasOwn(patch, k) || (targets && hasOwn(targets, k)));
}

function isSecureWorkspaceCookieRequest(request, env) {
  return Boolean(
    request?.protocol === 'https'
    || String(request?.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https'
    || resolveRuntimeEnvMode(env).isProd
  );
}

function resolveWorkspacePathId(rawParam) {
  const rawId = String(rawParam || '');
  const staticAllow = STATIC_WORKSPACE_SUBPATH_ALLOW[rawId.toLowerCase()];
  if (staticAllow) return { response: methodNotAllowedResponse(staticAllow) };
  const id = parsePositiveWorkspaceId(rawId);
  if (!id) {
    return { response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer workspace id is required.' }, 400) };
  }
  return { id };
}

export async function workspacesRoutesPlugin(app) {
  // 1. GET /api/workspaces
  app.get('/api/workspaces', buildOkResponseSchema(WORKSPACES_LIST_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const workspaces = await listWorkspaces(sql, { bypassCache: isBypassCacheQuery(searchParams) });
    const activeId = workspaces.some((w) => w.id === workspaceId) ? workspaceId : (workspaces[0]?.id || DEFAULT_WORKSPACE_ID);
    return jsonResponse({ success: true, active_workspace_id: activeId, workspaces }, 200, 15);
  });

  // 1B. POST /api/workspaces
  app.post('/api/workspaces', async (request) => {
    const { sql } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const created = await createWorkspace(sql, { name: body.name, icon: body.icon });
    invalidateWorkspaceCache(sql);
    invalidateWorkspaceCaches(null, { scopes: ['workspaces'] });
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: created }, 201);
  });

  // 2. POST /api/workspaces/switch
  app.post('/api/workspaces/switch', async (request, reply) => {
    const { sql, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const targetId = parsePositiveWorkspaceId(body.workspace_id ?? body.id);
    if (!targetId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric workspace_id is required.' }, 400);
    }
    const ws = await getWorkspaceById(sql, targetId);
    if (!ws) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    reply.header('Set-Cookie', buildWorkspaceCookieHeader(ws.id, { secure: isSecureWorkspaceCookieRequest(request, env) }));
    return jsonResponse({ success: true, active_workspace_id: ws.id, workspace: ws });
  });

  // 3. GET / PATCH /api/workspaces/settings
  app.get('/api/workspaces/settings', buildOkResponseSchema(WORKSPACE_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    return jsonResponse(await buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env }), 200, -1);
  });

  app.patch('/api/workspaces/settings', buildOkResponseSchema(WORKSPACE_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const normalizedPatch = normalizeWorkspaceSettingsPatchBody(await request.json().catch(() => ({})));
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const rawSaved = await updateWorkspaceSettings(sql, numericWid, normalizedPatch);
    invalidateWorkspaceCaches(numericWid);
    await invalidateWorkspaceEdgeCache(numericWid);
    if (hasWorkspaceTaxonomySettingMutation(normalizedPatch)) {
      invalidateWorkspaceCaches(numericWid, { scopes: ['trends', 'taxonomy'] });
      await invalidateWorkspaceEdgeCache(numericWid, 'trends', 'taxonomy');
    }
    return jsonResponse(await buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env, savedSettings: rawSaved }), 200, -1);
  });

  // 4. Multi-Cookie Pool Vault Routes (`/api/workspaces/cookies*`)
  registerWorkspaceCookieRoutes(app);

  // 4B. Storage Telemetry & Manual Workspace Retention Prune Routes (`/api/workspaces/storage`, `/api/workspaces/retention/prune`)
  registerWorkspaceRetentionRoutes(app);

  // 4C. Global System Settings Singleton Routes (`/api/system/settings`)
  registerSystemSettingsRoutes(app);

  // 5. GET / PATCH / DELETE /api/workspaces/:id
  app.get('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const ws = await getWorkspaceById(sql, resolved.id);
    if (!ws) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    return jsonResponse({ success: true, workspace: ws }, 200, 15);
  });

  app.patch('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const body = await request.json().catch(() => ({}));
    const updated = await updateWorkspace(sql, resolved.id, { name: body.name, icon: body.icon });
    if (!updated) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    invalidateWorkspaceCache(sql);
    invalidateWorkspaceCaches(resolved.id, { scopes: ['workspaces'] });
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: updated });
  });

  app.delete('/api/workspaces/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const targetId = resolved.id;
    if (Number(targetId) === DEFAULT_WORKSPACE_ID) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        code: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        message: 'Default Workspace #1 cannot be deleted.'
      }, 400);
    }
    const target = await getWorkspaceById(sql, targetId);
    if (!target) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    }
    if (target.is_default || Number(target.id) === DEFAULT_WORKSPACE_ID) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        code: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        message: 'Default Workspace #1 cannot be deleted.'
      }, 400);
    }
    if (Number(targetId) === Number(workspaceId)) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_ACTIVE_WORKSPACE',
        code: 'CANNOT_DELETE_ACTIVE_WORKSPACE',
        message: 'Switch to another workspace before deleting the active workspace.'
      }, 409);
    }
    const deleted = await deleteWorkspace(sql, targetId);
    if (!deleted) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    await invalidateWorkspaceEdgeCache(targetId);
    await invalidateEdgeCache('workspaces');
    invalidateFolderCache(null, targetId);
    await Promise.resolve(invalidateGlobalPulseCache(targetId)).catch(() => {});
    return jsonResponse({
      success: true,
      deleted,
      active_workspace_id: workspaceId
    });
  });
}
