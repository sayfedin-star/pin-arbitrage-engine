/**
 * src/routes/creators-dispatch-helpers.mjs
 *
 * Shared Full-Sweep (`W5`) write/dispatch gate & atomic `upgrade_to_full_sweep` helper
 * keeping `creators-sync-routes.mjs`, `creators-boards-routes.mjs`, and `creators-route-helpers.mjs`
 * cleanly under `< 485 LOC`.
 */

import { runInTx } from '../db/client.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';

export const FULL_SWEEP_REQUIRED_PAYLOAD = Object.freeze({
  success: false,
  error: 'FULL_SWEEP_REQUIRED',
  message: 'Full Sweep mode is required for catalog or board operations. Pass upgrade_to_full_sweep: true to upgrade this creator to Full Sweep.'
});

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
  crawlMode = 'sharded_boards'
} = {}) {
  if (crawlMode === 'pulse_only') {
    return { ok: true, upgraded: false };
  }

  const targets = Array.isArray(ownedTargets)
    ? ownedTargets.map((item) => item?.owned || item).filter(Boolean)
    : (owned ? [owned] : []);

  const needsUpgrade = targets.filter((t) => t?.hasFullSweep !== true);
  if (needsUpgrade.length === 0) {
    return { ok: true, upgraded: false };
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
  return { ok: true, upgraded: true };
}
