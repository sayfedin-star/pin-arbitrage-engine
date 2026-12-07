/**
 * src/routes/creators-dispatch-helpers.mjs
 *
 * Shared Full-Sweep (`W5`) write/dispatch gate, atomic `upgrade_to_full_sweep` helper,
 * semantic `crawl_mode` normalization, and delimiter-safe `target_boards` serialization
 * for unified `POST /api/creators/dispatch-crawl`.
 */

import { runInTx } from '../db/client.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';

export const FULL_SWEEP_REQUIRED_PAYLOAD = Object.freeze({
  success: false,
  error: 'FULL_SWEEP_REQUIRED',
  message: 'Full Sweep mode is required for catalog or board operations. Pass upgrade_to_full_sweep: true to upgrade this creator to Full Sweep.'
});

const CREATOR_CRAWL_MODE_ALIASES = Object.freeze({
  all_pins: 'sharded_boards',
  full_sweep: 'sharded_boards',
  single_board: 'sharded_boards',
  multi_board: 'sharded_boards',
  selected_boards: 'sharded_boards',
  sharded_boards: 'sharded_boards',
  metrics_only: 'pulse_only',
  pulse_only: 'pulse_only',
  discovery: 'discovery',
  refresh: 'refresh'
});

/**
 * Normalizes semantic UI/API crawl_mode aliases to canonical GitHub workflow choices
 * BEFORE `validateWorkflowChoiceInputs('crawler-pipeline.yml', ...)`.
 */
export function normalizeCreatorCrawlMode(body = {}, { hasTargetBoards = false } = {}) {
  if (body?.crawl_mode !== undefined && body?.crawl_mode !== null) {
    if (typeof body.crawl_mode !== 'string' || !body.crawl_mode.trim()) {
      return {
        ok: false,
        status: 400,
        payload: { success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_mode.' }
      };
    }
    const trimmed = body.crawl_mode.trim();
    const lowered = trimmed.toLowerCase();
    return {
      ok: true,
      crawlMode: CREATOR_CRAWL_MODE_ALIASES[lowered] ?? trimmed,
      requestedMode: lowered
    };
  }
  if (body?.pulse_only === true || String(body?.sweep_mode || '').trim().toLowerCase() === 'metrics_only') {
    return { ok: true, crawlMode: 'pulse_only', requestedMode: 'pulse_only' };
  }
  if (hasTargetBoards) {
    return { ok: true, crawlMode: 'sharded_boards', requestedMode: 'sharded_boards' };
  }
  return { ok: true, crawlMode: 'discovery', requestedMode: 'discovery' };
}

/**
 * Parses `board_ids`, `board_slugs`, `target_boards`, `boards`, and single-board aliases
 * into a deduplicated array serialized as a delimiter-safe JSON array string (`JSON.stringify`).
 */
export function parseTargetBoardsInput(body = {}, searchParams = null) {
  const listFields = ['board_ids', 'board_slugs', 'target_boards', 'boards'];
  const singleFields = ['board_id', 'board_slug', 'board', 'board_name', 'slug'];
  const collected = [];

  for (const field of listFields) {
    const raw = body?.[field];
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item !== 'string' && typeof item !== 'number') {
          return {
            ok: false,
            status: 400,
            payload: { success: false, error: 'BAD_REQUEST', message: `${field} items must be strings or numbers.` }
          };
        }
        const trimmed = toSafePrimitiveString(item).trim();
        if (trimmed) collected.push(trimmed);
      }
      continue;
    }
    if (typeof raw === 'string' || typeof raw === 'number') {
      const str = toSafePrimitiveString(raw).trim();
      if (!str) continue;
      if (str.startsWith('[')) {
        try {
          const parsed = JSON.parse(str);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item !== 'string' && typeof item !== 'number') {
                return {
                  ok: false,
                  status: 400,
                  payload: { success: false, error: 'BAD_REQUEST', message: `${field} JSON array items must be strings or numbers.` }
                };
              }
              const trimmed = toSafePrimitiveString(item).trim();
              if (trimmed) collected.push(trimmed);
            }
            continue;
          }
        } catch (_) {
          // Fall back to string parsing below
        }
      }
      if (field === 'target_boards' || field === 'boards') {
        for (const part of str.split(',')) {
          const trimmed = part.trim();
          if (trimmed) collected.push(trimmed);
        }
      } else {
        collected.push(str);
      }
      continue;
    }
    return {
      ok: false,
      status: 400,
      payload: { success: false, error: 'BAD_REQUEST', message: `${field} must be a string or array of strings.` }
    };
  }

  for (const field of singleFields) {
    const rawBody = body?.[field];
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody !== 'string' && typeof rawBody !== 'number') {
        return {
          ok: false,
          status: 400,
          payload: { success: false, error: 'BAD_REQUEST', message: `${field} must be a string or number.` }
        };
      }
      const trimmed = toSafePrimitiveString(rawBody).trim();
      if (trimmed) collected.push(trimmed);
      continue;
    }
    const rawQuery = searchParams?.get(field);
    if (rawQuery) {
      const trimmed = String(rawQuery).trim();
      if (trimmed) collected.push(trimmed);
    }
  }

  const cleanTargets = Array.from(new Set(collected));
  return {
    ok: true,
    targets: cleanTargets,
    hasTargetBoards: cleanTargets.length > 0,
    serialized: cleanTargets.length > 0 ? JSON.stringify(cleanTargets) : ''
  };
}

/**
 * Enforces `W5` on catalog-mutating creator sync / board-detail / crawl-dispatch routes:
 * - Always allows `crawlMode === 'pulse_only'`.
 * - For catalog/board operations, requires EVERY target creator to have `hasFullSweep === true`
 *   in the caller's workspace, UNLESS `body.upgrade_to_full_sweep === true`, which atomically
 *   upserts `workspace_watchlist (sweep_mode = 'full_sweep', is_paused = FALSE)`.
 */
export async function assertFullSweepOrUpgrade(sql, {
  owned = null,
  ownedTargets = null,
  body = {},
  workspaceId,
  crawlMode = 'sharded_boards',
  dryRun = false
} = {}) {
  if (crawlMode === 'pulse_only') {
    return { ok: true, upgraded: false, needsUpgrade: false };
  }

  const targets = Array.isArray(ownedTargets)
    ? ownedTargets.map((item) => item?.owned || item).filter(Boolean)
    : (owned ? [owned] : []);

  const needsUpgrade = targets.filter((t) => t?.hasFullSweep !== true);
  if (needsUpgrade.length === 0) {
    return { ok: true, upgraded: false, needsUpgrade: false };
  }

  if (body?.upgrade_to_full_sweep !== true) {
    const payload = { ...FULL_SWEEP_REQUIRED_PAYLOAD };
    return {
      ok: false,
      status: 403,
      payload,
      response: jsonResponse(payload, 403)
    };
  }

  if (dryRun) {
    return { ok: true, upgraded: false, needsUpgrade: true };
  }

  const wid = Number(workspaceId);
  const usernames = Array.from(new Set(
    needsUpgrade
      .map((t) => normalizePinterestUsername(t?.username || ''))
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (typeof sql === 'function' && Number.isInteger(wid) && wid > 0 && usernames.length > 0) {
    await runInTx(sql, async (tx) => {
      await tx`
        INSERT INTO workspace_watchlist (
          workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at, updated_at
        )
        SELECT ${wid}, 'creator', u.username, 'full_sweep', FALSE, NOW(), NOW()
        FROM UNNEST(${usernames}::text[]) AS u(username)
        ORDER BY u.username ASC
        ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
          sweep_mode = 'full_sweep',
          is_paused = FALSE,
          updated_at = NOW();
      `;
    });
  }

  for (const t of needsUpgrade) {
    if (t && typeof t === 'object') t.hasFullSweep = true;
  }
  return { ok: true, upgraded: true, needsUpgrade: false };
}
