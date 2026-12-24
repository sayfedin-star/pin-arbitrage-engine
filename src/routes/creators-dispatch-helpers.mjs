/**
 * src/routes/creators-dispatch-helpers.mjs
 *
 * Shared Full-Sweep (`W5`) write/dispatch gate, atomic `upgrade_to_full_sweep` helper,
 * semantic `crawl_mode` normalization, and delimiter-safe `target_boards` serialization
 * for unified `POST /api/creators/dispatch-crawl`.
 */

import { runInTx } from '../db/client.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import { clearCreatorDismissal } from '../modules/workspaces/creator-dismissals-sql.mjs';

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

const MAX_TARGET_BOARDS = 50;
const tooManyTargetBoardsError = () => ({
  ok: false,
  status: 400,
  payload: { success: false, error: 'BAD_REQUEST', message: `At most ${MAX_TARGET_BOARDS} target boards may be supplied per request.` }
});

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
      if (raw.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
      for (const item of raw) {
        if (typeof item !== 'string' && typeof item !== 'number') {
          return {
            ok: false,
            status: 400,
            payload: { success: false, error: 'BAD_REQUEST', message: `${field} items must be strings or numbers.` }
          };
        }
        const trimmed = toSafePrimitiveString(item).trim();
        if (trimmed) {
          collected.push(trimmed);
          if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
        }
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
            if (parsed.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
            for (const item of parsed) {
              if (typeof item !== 'string' && typeof item !== 'number') {
                return {
                  ok: false,
                  status: 400,
                  payload: { success: false, error: 'BAD_REQUEST', message: `${field} JSON array items must be strings or numbers.` }
                };
              }
              const trimmed = toSafePrimitiveString(item).trim();
              if (trimmed) {
                collected.push(trimmed);
                if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
              }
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
          if (trimmed) {
            collected.push(trimmed);
            if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
          }
        }
      } else {
        collected.push(str);
        if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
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
      if (trimmed) {
        collected.push(trimmed);
        if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
      }
      continue;
    }
    const rawQuery = searchParams?.get(field);
    if (rawQuery) {
      const trimmed = String(rawQuery).trim();
      if (trimmed) {
        collected.push(trimmed);
        if (collected.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
      }
    }
  }

  const cleanTargets = Array.from(new Set(collected));
  if (cleanTargets.length > MAX_TARGET_BOARDS) return tooManyTargetBoardsError();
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
 *   in the caller's workspace, UNLESS `body.upgrade_to_full_sweep === true`.
 * - Lock 1 (Personal Watchlist Isolation):
 *   - Inside a campaign (`folder_id` present) OR for non-watchlisted creators (`watchlistMode === 'not_watched'`),
 *     mutates `folder_competitor_items.tracking_mode = 'full_sweep'` ONLY (`0` inserts into `workspace_watchlist`
 *     unless `body.add_to_watchlist === true`).
 *   - Outside a campaign for already-watchlisted creators (or when `body.add_to_watchlist === true`),
 *     updates/upserts `workspace_watchlist (sweep_mode = 'full_sweep', is_paused = FALSE)`.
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
  const fid = parseStrictPositiveInt(body?.folder_id ?? body?.folderId);
  const explicitAddToWatchlist = body?.add_to_watchlist === true;

  const campaignTargetIds = [];
  const campaignTargetUsersWithoutId = [];
  const watchlistUpgradeUsers = [];

  for (const t of needsUpgrade) {
    const cid = parseStrictPositiveInt(t?.id);
    const uname = normalizePinterestUsername(t?.username || '');
    const isWatchlisted = typeof t?.isWatchlisted === 'boolean' ? t.isWatchlisted : true;
    if (fid !== null) {
      if (cid !== null) campaignTargetIds.push(cid);
      else if (uname) campaignTargetUsersWithoutId.push(uname);
      if (explicitAddToWatchlist && uname) watchlistUpgradeUsers.push(uname);
    } else if (isWatchlisted || explicitAddToWatchlist) {
      if (uname) watchlistUpgradeUsers.push(uname);
    } else {
      if (cid !== null) campaignTargetIds.push(cid);
      else if (uname) campaignTargetUsersWithoutId.push(uname);
    }
  }

  const sortedCampIds = Array.from(new Set(campaignTargetIds)).sort((a, b) => a - b);
  const sortedCampUsers = Array.from(new Set(campaignTargetUsersWithoutId)).sort((a, b) => a.localeCompare(b));
  const sortedWatchlistUsers = Array.from(new Set(watchlistUpgradeUsers)).sort((a, b) => a.localeCompare(b));
  const sortedFolderClearUsers = fid !== null
    ? Array.from(new Set(needsUpgrade.map((t) => normalizePinterestUsername(t?.username || '')).filter(Boolean))).sort((a, b) => a.localeCompare(b))
    : [];
  const folderClearSet = new Set(sortedFolderClearUsers);

  if (typeof sql === 'function' && Number.isInteger(wid) && wid > 0) {
    const hasCampaignOps = sortedCampIds.length > 0 || sortedCampUsers.length > 0;
    const hasWatchlistOps = sortedWatchlistUsers.length > 0;
    if (hasCampaignOps || hasWatchlistOps) {
      await runInTx(sql, async (tx) => {
        if (fid !== null && sortedCampIds.length > 0) {
          await tx`
            INSERT INTO folder_competitor_items (
              folder_id, workspace_id, competitor_id, tracking_mode, is_active, source, added_at
            )
            SELECT kf.id, ${wid}, c.cid, 'full_sweep', TRUE, 'manual', NOW()
            FROM keyword_folders kf
            CROSS JOIN UNNEST(${sortedCampIds}::int[]) AS c(cid)
            WHERE kf.id = ${fid}
              AND kf.workspace_id = ${wid}
            ORDER BY c.cid ASC
            ON CONFLICT (folder_id, competitor_id) DO UPDATE SET
              tracking_mode = 'full_sweep',
              is_active = TRUE
            WHERE folder_competitor_items.workspace_id = ${wid};
          `;
        } else if (fid === null && sortedCampIds.length > 0) {
          await tx`
            UPDATE folder_competitor_items
            SET tracking_mode = 'full_sweep'
            WHERE workspace_id = ${wid}
              AND competitor_id = ANY(${sortedCampIds}::int[])
              AND is_active = TRUE;
          `;
        }

        if (sortedCampUsers.length > 0) {
          await tx`
            UPDATE folder_competitor_items fci
            SET tracking_mode = 'full_sweep',
                is_active = TRUE
            FROM competitor_profiles cp
            WHERE fci.competitor_id = cp.id
              AND fci.workspace_id = ${wid}
              AND (${fid}::int IS NULL OR fci.folder_id = ${fid})
              AND (${fid}::int IS NOT NULL OR fci.is_active = TRUE)
              AND cp.username = ANY(${sortedCampUsers}::text[]);
          `;
        }

        if (hasWatchlistOps) {
          await tx`
            INSERT INTO workspace_watchlist (
              workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at, updated_at
            )
            SELECT ${wid}, 'creator', u.username, 'full_sweep', FALSE, NOW(), NOW()
            FROM UNNEST(${sortedWatchlistUsers}::text[]) AS u(username)
            ORDER BY u.username ASC
            ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
              sweep_mode = 'full_sweep',
              is_paused = FALSE,
              updated_at = NOW();
          `;
        }

        for (const uname of sortedFolderClearUsers) {
          await clearCreatorDismissal(tx, wid, uname, { folderId: fid });
        }
        for (const uname of sortedWatchlistUsers) {
          if (!folderClearSet.has(uname)) {
            await clearCreatorDismissal(tx, wid, uname);
          }
        }
      });
    }
  }

  for (const t of needsUpgrade) {
    if (t && typeof t === 'object') t.hasFullSweep = true;
  }
  return {
    ok: true,
    upgraded: true,
    upgradedCampaign: sortedCampIds.length > 0 || sortedCampUsers.length > 0,
    upgradedWatchlist: sortedWatchlistUsers.length > 0,
    needsUpgrade: false
  };
}
