/**
 * src/modules/related-pins/seed-drain-lease.mjs
 *
 * Atomic `cluster_seeds` pre-dispatch 90m lease claim & fail-fast rollback helpers
 * for `src/modules/related-pins/seed-deep-dispatch.mjs` (`<= 140 NL`, 0 SCCs).
 */

import { runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';

export const DISPATCH_LEASE_TTL_MINUTES = 90;
const MAX_DISPATCH_LEASE_TTL_MINUTES = 240;
const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseOptionalLeaseUuid(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return RFC4122_UUID_RE.test(clean) ? clean : null;
}

/**
 * Atomically inserts or updates `cluster_seeds` for `1..50` pins stamping the shared
 * `dispatchLeaseToken` and `ttlMinutes` lease (default `90m`, clamped `[1, 240]`).
 * When `allowOverrideActiveLease` is `false`, seeds with an active lease are skipped
 * so the caller can return HTTP `409 SEED_LEASE_ACTIVE` if `0` seeds are claimable.
 */
export async function claimClusterSeedDispatchLeasesTx(tx, {
  pinIds,
  dispatchLeaseToken,
  fallbackPrefix = 'Pin',
  ttlMinutes = DISPATCH_LEASE_TTL_MINUTES,
  allowOverrideActiveLease = false
}) {
  const cleanToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  if (!cleanToken) {
    throw new TypeError('Valid RFC-4122 UUID dispatchLeaseToken is required to pre-lease cluster_seeds.');
  }
  const sortedPinIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [])
      .map((id) => String(id || '').trim())
      .filter((id) => isValidPinId(id))
  )).sort((a, b) => a.localeCompare(b));
  if (sortedPinIds.length === 0) return [];
  const allowedSet = new Set(sortedPinIds);
  const safeTtl = Math.max(1, Math.min(MAX_DISPATCH_LEASE_TTL_MINUTES, Math.round(Number(ttlMinutes) || DISPATCH_LEASE_TTL_MINUTES)));
  const overrideActive = Boolean(allowOverrideActiveLease);

  const claimedRows = await tx`
    INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, created_at, crawl_lease_token, crawl_lease_until)
    SELECT
      u.pin_id,
      LEFT(COALESCE(NULLIF(BTRIM(ump.title), ''), ${fallbackPrefix} || ' ' || u.pin_id), 250),
      FALSE,
      0,
      NOW(),
      ${cleanToken}::uuid,
      NOW() + MAKE_INTERVAL(mins => ${safeTtl})
    FROM UNNEST(${sortedPinIds}::text[]) AS u(pin_id)
    LEFT JOIN universal_master_pins ump ON ump.pin_id = u.pin_id
    ORDER BY u.pin_id ASC
    ON CONFLICT (pin_id) DO UPDATE SET
      crawl_lease_token = EXCLUDED.crawl_lease_token,
      crawl_lease_until = EXCLUDED.crawl_lease_until
    WHERE (${overrideActive}::boolean = TRUE
       OR cluster_seeds.crawl_lease_until IS NULL
       OR cluster_seeds.crawl_lease_until < NOW())
    RETURNING pin_id;
  `;
  return Array.from(new Set(
    (Array.isArray(claimedRows) ? claimedRows : [])
      .map((r) => String(r?.pin_id || '').trim())
      .filter((pid) => allowedSet.has(pid))
  )).sort((a, b) => a.localeCompare(b));
}

/**
 * Releases pre-claimed `cluster_seeds` leases matching `dispatchLeaseToken` and rolls back
 * newly inserted or re-queued `campaign_pin_graph_seeds` rows when GitHub workflow dispatch fails.
 */
export async function rollbackClaimedDispatchLease(sql, {
  wid,
  folderId = null,
  claimedPinIds = [],
  dispatchLeaseToken,
  newlyInsertedCpgsPinIds = [],
  requeuedFailedCpgsPinIds = [],
  requeuedCrawledCpgsPinIds = []
}) {
  const cleanToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  const cleanIds = Array.from(new Set(
    (Array.isArray(claimedPinIds) ? claimedPinIds : [])
      .map((id) => String(id || '').trim())
      .filter((id) => isValidPinId(id))
  )).sort((a, b) => a.localeCompare(b));
  if (!cleanToken || cleanIds.length === 0 || typeof sql !== 'function') return 0;

  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const cleanNewCpgs = Array.from(new Set((newlyInsertedCpgsPinIds || []).map((id) => String(id || '').trim()).filter((id) => isValidPinId(id)))).sort();
  const cleanFailedCpgs = Array.from(new Set((requeuedFailedCpgsPinIds || []).map((id) => String(id || '').trim()).filter((id) => isValidPinId(id)))).sort();
  const cleanCrawledCpgs = Array.from(new Set((requeuedCrawledCpgsPinIds || []).map((id) => String(id || '').trim()).filter((id) => isValidPinId(id)))).sort();

  try {
    return await runInTx(sql, async (tx) => {
      const releasedRows = await tx`
        UPDATE cluster_seeds
        SET crawl_lease_token = NULL,
            crawl_lease_until = NULL
        WHERE pin_id = ANY(${cleanIds}::text[])
          AND crawl_lease_token = ${cleanToken}::uuid
        RETURNING pin_id;
      `;
      if (cleanFid !== null && wid) {
        if (cleanNewCpgs.length > 0) {
          await tx`
            DELETE FROM campaign_pin_graph_seeds
            WHERE workspace_id = ${wid}
              AND folder_id = ${cleanFid}
              AND seed_pin_id = ANY(${cleanNewCpgs}::text[])
              AND status = 'queued';
          `;
        }
        if (cleanFailedCpgs.length > 0) {
          await tx`
            UPDATE campaign_pin_graph_seeds
            SET status = 'failed'
            WHERE workspace_id = ${wid}
              AND folder_id = ${cleanFid}
              AND seed_pin_id = ANY(${cleanFailedCpgs}::text[])
              AND status = 'queued';
          `;
        }
        if (cleanCrawledCpgs.length > 0) {
          await tx`
            UPDATE campaign_pin_graph_seeds
            SET status = 'crawled'
            WHERE workspace_id = ${wid}
              AND folder_id = ${cleanFid}
              AND seed_pin_id = ANY(${cleanCrawledCpgs}::text[])
              AND status = 'queued';
          `;
        }
      }
      return Array.isArray(releasedRows) ? releasedRows.length : 0;
    });
  } catch (rbErr) {
    if (isFatalPgSqlError(rbErr)) throw rbErr;
    console.error(
      `[related-pins/seed-deep-dispatch] Failed rolling back cluster_seeds dispatch lease (ws=${wid}):`,
      redactSecrets(rbErr?.message || String(rbErr))
    );
    return 0;
  }
}
