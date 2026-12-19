/**
 * scripts/lib/cluster-intel-staging-batch.mjs
 *
 * Set-based PostgreSQL 16 batch helpers for Related Pins cluster seed registration
 * and Stage-2 finalization (`< 120 NL`), extracted from `cluster-intel-staging.mjs`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { parsePositiveWorkspaceId } from '../../src/modules/workspaces/context.mjs';

export async function insertWatchlistClusterSeedsBatch(dbSql, rows = []) {
  const seedRowsByPin = new Map();
  for (const r of rows) {
    const pid = String(r?.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid) || seedRowsByPin.has(pid)) continue;
    seedRowsByPin.set(pid, {
      pin_id: pid,
      label: String(r?.label || `Watchlist Pin ${pid}`).slice(0, 250)
    });
  }
  const seedInsertRows = Array.from(seedRowsByPin.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (seedInsertRows.length === 0) return;
  await dbSql`
    INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
    SELECT x.pin_id, x.label, false, 0
    FROM jsonb_to_recordset(${jsonbParam(dbSql, seedInsertRows)}) AS x(pin_id text, label text)
    ORDER BY x.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING;
  `.catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
  });
}

export async function batchFinalizeRelatedSeedStatuses(dbSql, {
  seedList,
  crawledPinSet,
  failedLinkKeys,
  workspaceFilterId = null,
  markCampaignPinGraphSeedStatus
}) {
  const clusterUpsertByPin = new Map();
  const ownershipPairByKey = new Map();
  const campaignLinkByKey = new Map();

  for (const seed of seedList) {
    const pid = String(seed?.pin_id || '').trim();
    if (!crawledPinSet.has(pid)) continue;
    const links = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
    const runnableLinks = links.filter((l) => {
      const lpid = String(l?.pin_id || pid).trim();
      return crawledPinSet.has(lpid) && String(l?.status || '') !== 'failed' && !failedLinkKeys.has(`${Number(l.workspace_id)}:${Number(l.folder_id)}:${lpid}`);
    });
    if (links.length > 0 && runnableLinks.length === 0) continue;

    const recordOwnership = (widVal, pinVal, labelVal) => {
      const cleanWid = parsePositiveWorkspaceId(widVal);
      if (!cleanWid || !/^\d{10,30}$/.test(pinVal)) return;
      if (!clusterUpsertByPin.has(pinVal)) {
        clusterUpsertByPin.set(pinVal, { pin_id: pinVal, label: String(labelVal || `Pin ${pinVal}`).slice(0, 250) });
      }
      const pairKey = `${cleanWid}:${pinVal}`;
      if (!ownershipPairByKey.has(pairKey)) ownershipPairByKey.set(pairKey, { workspace_id: cleanWid, pin_id: pinVal });
    };

    const standaloneWid = workspaceFilterId
      ?? (Number.isSafeInteger(Number(seed?.workspace_id)) && Number(seed.workspace_id) > 0 ? Number(seed.workspace_id) : null);
    if (standaloneWid !== null) recordOwnership(standaloneWid, pid, seed.label);
    for (const link of runnableLinks) {
      const linkPid = String(link.pin_id || pid).trim();
      const fid = Number(link.folder_id);
      const linkWid = parsePositiveWorkspaceId(link.workspace_id);
      if (fid > 0 && linkWid) {
        const lk = `${linkWid}:${fid}:${linkPid}`;
        if (!campaignLinkByKey.has(lk)) campaignLinkByKey.set(lk, { folder_id: fid, workspace_id: linkWid, seed_pin_id: linkPid });
      }
      if (linkWid) recordOwnership(linkWid, linkPid, link.label || seed.label);
    }
  }

  const campaignLinksBatch = Array.from(campaignLinkByKey.values()).sort((a, b) =>
    (a.workspace_id - b.workspace_id) || (a.folder_id - b.folder_id) || a.seed_pin_id.localeCompare(b.seed_pin_id)
  );
  if (campaignLinksBatch.length > 0) {
    if (typeof markCampaignPinGraphSeedStatus === 'function' && !markCampaignPinGraphSeedStatus._isCanonicalStatusUpdater) {
      for (const l of campaignLinksBatch) {
        await markCampaignPinGraphSeedStatus(dbSql, {
          folderId: l.folder_id, workspaceId: l.workspace_id, seedPinId: l.seed_pin_id, status: 'crawled', skipFailed: true
        });
      }
    } else {
      await dbSql`
        UPDATE campaign_pin_graph_seeds cpgs
        SET status = 'crawled', last_crawled_at = NOW()
        FROM jsonb_to_recordset(${jsonbParam(dbSql, campaignLinksBatch)}) AS x(folder_id int, workspace_id int, seed_pin_id text)
        WHERE cpgs.folder_id = x.folder_id AND cpgs.workspace_id = x.workspace_id
          AND cpgs.seed_pin_id = x.seed_pin_id AND cpgs.status <> 'failed';
      `;
    }
  }

  const clusterRows = Array.from(clusterUpsertByPin.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  const ownerPairs = Array.from(ownershipPairByKey.values()).sort((a, b) =>
    (a.workspace_id - b.workspace_id) || a.pin_id.localeCompare(b.pin_id)
  );
  if (clusterRows.length > 0 || ownerPairs.length > 0) {
    try {
      if (clusterRows.length > 0) {
        await dbSql`
          INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at, created_at)
          SELECT x.pin_id, x.label, FALSE, 0, NOW(), NOW()
          FROM jsonb_to_recordset(${jsonbParam(dbSql, clusterRows)}) AS x(pin_id text, label text)
          ORDER BY x.pin_id ASC
          ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();
        `;
      }
      if (ownerPairs.length > 0) {
        await dbSql`
          UPDATE competitor_seed_pins csp SET last_crawled_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(dbSql, ownerPairs)}) AS x(workspace_id int, pin_id text)
          WHERE csp.workspace_id = x.workspace_id AND csp.pin_id = x.pin_id;
        `;
        await dbSql`
          UPDATE workspace_watchlist ww SET last_swept_at = NOW(), updated_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(dbSql, ownerPairs)}) AS x(workspace_id int, pin_id text)
          WHERE ww.workspace_id = x.workspace_id AND ww.entity_type = 'pin' AND ww.entity_key = x.pin_id;
        `;
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[cluster-intel-staging] Failed batch-stamping completed seed ownership: ${redactSecrets(err?.message || String(err))}`);
    }
  }
}
