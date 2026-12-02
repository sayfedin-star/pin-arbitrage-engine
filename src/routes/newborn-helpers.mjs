/**
 * src/routes/newborn-helpers.mjs
 *
 * Layer-5a shared helpers for Newborn / Discover native Fastify route plugins:
 * - `NEWBORN_CRAWLER_PATHS` (omitting retired `/api/newborn/watchlist/poll`)
 * - `deepMergePlain` (prototype-pollution safe recursive plain-object merge)
 * - `buildHuntOverridesFromBody`
 * - `computeEstimatedPinBudget`
 * - `resolveExecutionMode`
 * - `validateNewbornQueryOwnership`
 */

import { resolveGitHubAuth } from '../http/github-workflow.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { assertRunInWorkspace } from '../modules/newborn/queries.mjs';

export const NEWBORN_CRAWLER_PATHS = new Set([
  '/api/newborn/discover',
  '/api/newborn/snowball',
  '/api/newborn/auto-run',
  '/api/newborn/launchpad',
  '/api/newborn/candidates/fetch-accounts',
  '/api/newborn/cluster/build',
  '/api/newborn/cluster/enrich',
  '/api/newborn/cluster/hunt'
]);

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function deepMergePlain(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = {};
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    for (const k of Object.keys(base)) {
      if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
      out[k] = base[k];
    }
  }
  for (const k of Object.keys(extra)) {
    if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
    const v = extra[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const existing = Object.prototype.hasOwnProperty.call(out, k) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])
        ? out[k]
        : {};
      out[k] = deepMergePlain(existing, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Translates direct Wave 6D Hunt Card inputs (`filters`, `paths`, `target_pins`) into
 * normalized `settings_overrides` merged with any explicit `settings_overrides` / `overrides`.
 */
export function buildHuntOverridesFromBody(body = {}, { isSnowball = false } = {}) {
  const explicit = body?.settings_overrides ?? body?.overrides ?? null;
  const patch = {};

  const f = (body?.filters && typeof body.filters === 'object') ? body.filters : {};
  const maxAge = f.max_age_days ?? body?.max_age_days;
  const minRepins = f.min_repin_count ?? f.min_repins ?? body?.min_repin_count ?? body?.min_repins;
  const minSaves = f.min_save_count ?? f.min_saves ?? body?.min_save_count ?? body?.min_saves;
  const resolveRootPin = f.resolve_root_pin ?? body?.resolve_root_pin ?? f.strict_root_age ?? body?.strict_root_age;

  if (maxAge !== undefined || minRepins !== undefined || minSaves !== undefined || resolveRootPin !== undefined) {
    patch.qualification = {};
    if (maxAge !== undefined && maxAge !== null && maxAge !== '') {
      patch.qualification.max_age_days = Math.max(1, Math.min(365, Number(maxAge) || 30));
    }
    if (minRepins !== undefined && minRepins !== null && minRepins !== '') {
      patch.qualification.min_repin_count = Math.max(0, Math.min(100000, Number(minRepins) || 0));
    }
    if (minSaves !== undefined && minSaves !== null && minSaves !== '') {
      patch.qualification.min_save_count = Math.max(0, Math.min(100000, Number(minSaves) || 0));
    }
    if (resolveRootPin !== undefined) {
      patch.qualification.resolve_root_pin = Boolean(resolveRootPin);
    }
  }

  const maxHydrations = f.max_pin_hydrations_per_run ?? body?.max_pin_hydrations_per_run ?? body?.max_pin_hydrations ?? body?.hydration?.max_pin_hydrations_per_run;
  if (maxHydrations !== undefined && maxHydrations !== null && maxHydrations !== '') {
    patch.discovery = {
      ...(patch.discovery || {}),
      hydration: {
        max_pin_hydrations_per_run: Math.max(5, Math.min(5000, Math.round(Number(maxHydrations) || 500)))
      }
    };
  }

  const p = (body?.paths && typeof body.paths === 'object') ? body.paths : null;
  if (p) {
    const surfaces = {};
    if (p.search !== undefined) {
      const sObj = typeof p.search === 'boolean' ? { enabled: p.search } : (p.search || {});
      const targetPins = Math.max(25, Math.min(10000, Math.round(Number(sObj.target_pins ?? sObj.limit ?? 500) || 500)));
      surfaces.pin_serp_capsules = {
        enabled: sObj.enabled !== false,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(200, Math.ceil(targetPins / 50)))
      };
    }
    if (p.boards !== undefined) {
      const bObj = typeof p.boards === 'boolean' ? { enabled: p.boards } : (p.boards || {});
      const enabled = bObj.enabled !== false;
      const maxBoards = Math.max(1, Math.min(50, Math.round(Number(bObj.max_boards ?? bObj.count ?? 10) || 10)));
      const pinsPerBoard = Math.max(25, Math.min(1000, Math.round(Number(bObj.target_pins_per_board ?? bObj.pins_per_board ?? 100) || 100)));
      surfaces.fresh_boards = {
        enabled,
        max_boards: maxBoards,
        max_boards_to_expand: maxBoards,
        target_pins_per_board: pinsPerBoard
      };
      // Wave 6E: Disable `board_feed` on Boards path — extract pins ONLY from `board_more_ideas`
      surfaces.board_feed = {
        enabled: false,
        page_size: 100,
        target_pins_per_board: pinsPerBoard,
        max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100)))
      };
      surfaces.board_more_ideas = {
        enabled: Boolean(enabled),
        page_size: 25,
        target_pins_per_board: pinsPerBoard,
        max_pages: Math.max(1, Math.min(40, Math.ceil(pinsPerBoard / 25)))
      };
    }
    if (p.idea_page !== undefined) {
      const iObj = typeof p.idea_page === 'boolean' ? { enabled: p.idea_page } : (p.idea_page || {});
      const targetPins = Math.max(25, Math.min(5000, Math.round(Number(iObj.target_pins ?? iObj.limit ?? 250) || 250)));
      surfaces.ideas_feeds = {
        enabled: iObj.enabled !== false,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(100, Math.ceil(targetPins / 50)))
      };
    }
    if (p.home_feed !== undefined) {
      const hObj = typeof p.home_feed === 'boolean' ? { enabled: p.home_feed } : (p.home_feed || {});
      const targetPins = Math.max(25, Math.min(5000, Math.round(Number(hObj.target_pins ?? hObj.limit ?? 250) || 250)));
      surfaces.home_feed = {
        enabled: hObj.enabled === true,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(100, Math.ceil(targetPins / 50)))
      };
    }
    if (p.related !== undefined) {
      const rObj = typeof p.related === 'boolean' ? { enabled: p.related } : (p.related || {});
      const relatedEnabled = isSnowball ? true : Boolean(rObj.enabled);
      const targetPins = Math.max(25, Math.min(2000, Math.round(Number(rObj.target_pins ?? rObj.limit ?? 200) || 200)));
      surfaces.related_pin_snowball = {
        enabled: relatedEnabled,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(80, Math.ceil(targetPins / 25)))
      };
      patch.discovery = deepMergePlain(patch.discovery || {}, {
        snowball: relatedEnabled ? { enabled: true } : { enabled: false, max_hops: 0 }
      });
    } else if (!isSnowball) {
      surfaces.related_pin_snowball = { enabled: false };
      patch.discovery = deepMergePlain(patch.discovery || {}, {
        snowball: { enabled: false, max_hops: 0 }
      });
    }
    if (p.growing_trends === undefined) {
      surfaces.growing_trends = { enabled: false };
    } else {
      surfaces.growing_trends = { enabled: Boolean(typeof p.growing_trends === 'boolean' ? p.growing_trends : p.growing_trends?.enabled) };
    }
    if (p.zero_query_popular === undefined) {
      surfaces.zero_query_popular = { enabled: false };
    } else {
      surfaces.zero_query_popular = { enabled: Boolean(typeof p.zero_query_popular === 'boolean' ? p.zero_query_popular : p.zero_query_popular?.enabled) };
    }

    if (Object.keys(surfaces).length > 0) {
      patch.discovery = deepMergePlain(patch.discovery || {}, { surfaces });
    }
  } else if (!isSnowball && !explicit?.discovery?.surfaces?.related_pin_snowball && !explicit?.discovery?.snowball) {
    patch.discovery = deepMergePlain(patch.discovery || {}, {
      surfaces: { related_pin_snowball: { enabled: false } },
      snowball: { enabled: false, max_hops: 0 }
    });
  }

  if (isSnowball) {
    const hasSnowballLimits = body?.target_pins !== undefined || body?.max_hops !== undefined;
    const targetPins = hasSnowballLimits
      ? Math.max(25, Math.min(2000, Math.round(Number(body?.target_pins ?? 200) || 200)))
      : null;
    patch.discovery = deepMergePlain(patch.discovery || {}, {
      surfaces: {
        related_pin_snowball: {
          enabled: true,
          ...(targetPins !== null ? { target_pins: targetPins, max_pages: Math.max(1, Math.min(80, Math.ceil(targetPins / 25))) } : {})
        }
      },
      snowball: {
        enabled: true,
        ...(body?.max_hops !== undefined ? { max_hops: Math.max(1, Math.min(3, Number(body.max_hops) || 1)) } : {})
      }
    });
  }

  const hasPatch = Object.keys(patch).length > 0;
  if (!hasPatch) return explicit;
  return explicit ? deepMergePlain(patch, explicit) : patch;
}

export function computeEstimatedPinBudget(body = {}, keywordsCount = 1, workspaceSettings = null) {
  const kwCount = Math.max(1, Number(keywordsCount) || 1);
  const p = (body?.paths && typeof body.paths === 'object')
    ? body.paths
    : (workspaceSettings?.extraction_targets && typeof workspaceSettings.extraction_targets === 'object'
        ? workspaceSettings.extraction_targets
        : null);
  if (!p) {
    return kwCount * 1750;
  }
  let perKeyword = 0;
  if (p.search !== undefined) {
    const sObj = typeof p.search === 'boolean' ? { enabled: p.search } : (p.search || {});
    if (sObj.enabled !== false) {
      perKeyword += Math.max(25, Math.min(10000, Number(sObj.target_pins ?? sObj.limit ?? 500) || 500));
    }
  }
  if (p.boards !== undefined) {
    const bObj = typeof p.boards === 'boolean' ? { enabled: p.boards } : (p.boards || {});
    if (bObj.enabled !== false) {
      const maxBoards = Math.max(1, Math.min(50, Number(bObj.max_boards ?? bObj.count ?? 10) || 10));
      const pinsPerBoard = Math.max(25, Math.min(1000, Number(bObj.target_pins_per_board ?? bObj.pins_per_board ?? 100) || 100));
      perKeyword += maxBoards * pinsPerBoard;
    }
  }
  if (p.idea_page !== undefined) {
    const iObj = typeof p.idea_page === 'boolean' ? { enabled: p.idea_page } : (p.idea_page || {});
    if (iObj.enabled !== false) {
      perKeyword += Math.max(25, Math.min(5000, Number(iObj.target_pins ?? iObj.limit ?? 250) || 250));
    }
  }
  let homeFeedPins = 0;
  if (p.home_feed !== undefined) {
    const hObj = typeof p.home_feed === 'boolean' ? { enabled: p.home_feed } : (p.home_feed || {});
    if (hObj.enabled === true) {
      homeFeedPins = Math.max(25, Math.min(5000, Number(hObj.target_pins ?? hObj.limit ?? 250) || 250));
    }
  }
  return (perKeyword * kwCount) + homeFeedPins;
}

export function resolveExecutionMode({ requestedMode = 'auto', keywordsCount = 0, estimatedPins = 0, env = null } = {}) {
  const raw = String(requestedMode || 'auto').trim().toLowerCase();
  const ghAuth = resolveGitHubAuth(env, { allowPat: true });
  const hasGitHubToken = Boolean(ghAuth?.token);

  if (raw === 'direct') {
    return { mode: 'direct', hasGitHubToken };
  }
  if (raw === 'fleet') {
    if (!hasGitHubToken) {
      return {
        mode: 'fleet',
        hasGitHubToken: false,
        error: 'GITHUB_TOKEN_MISSING',
        status: 400,
        message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
      };
    }
    return { mode: 'fleet', hasGitHubToken: true };
  }
  if (hasGitHubToken && (keywordsCount > 3 || estimatedPins > 3000)) {
    return { mode: 'fleet', hasGitHubToken: true, autoRouted: true };
  }
  return { mode: 'direct', hasGitHubToken, autoRouted: true };
}

/**
 * Fail-closed folder & run ownership guard for GET/DELETE `/api/newborn/*` routes
 * whenever `?folder_id` or `?run_id` query parameters are supplied.
 */
export async function validateNewbornQueryOwnership(sql, searchParams, workspaceId) {
  const rawQueryFolderId = searchParams?.get?.('folder_id');
  if (rawQueryFolderId !== null && rawQueryFolderId !== undefined && rawQueryFolderId !== '') {
    try {
      await assertFolderInWorkspace(sql, rawQueryFolderId, workspaceId);
    } catch (err) {
      return {
        ok: false,
        status: err?.status || 404,
        error: err?.status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND',
        message: err?.message || 'Folder not found in current workspace.'
      };
    }
  }
  const rawQueryRunId = searchParams?.get?.('run_id');
  if (rawQueryRunId !== null && rawQueryRunId !== undefined && rawQueryRunId !== '') {
    try {
      await assertRunInWorkspace(sql, rawQueryRunId, workspaceId);
    } catch (err) {
      return {
        ok: false,
        status: err?.status || 404,
        error: err?.status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND',
        message: err?.message || 'Newborn run not found in current workspace.'
      };
    }
  }
  return { ok: true };
}
