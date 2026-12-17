/**
 * src/modules/keywords/folders-pruning.mjs
 *
 * Extracted Campaign Folder domain-pinning, keyword-membership lookup,
 * and Smart Pin Pruning service (`< 500 LOC`).
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { canonicalExternalDomainSql } from '../domains/domain-constants.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { ignoreAndRemoveSerpPin } from './displaced-and-tombstones.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { campaignNotDismissedPinSql } from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import {
  parseOptionalNonNegativeInt,
  parseOptionalBoolean
} from './folders-crud-helpers.mjs';

const MIN_PRUNE_PIN_AGE_DAYS = 30;

function parseOptionalNonNegativeNumber(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw createHttpError(400, `${fieldName} must be a non-negative number`);
  }
  return num;
}

function resolveValidatedMinPinAgeDays(rawValue, defaultDays = MIN_PRUNE_PIN_AGE_DAYS) {
  const parsed = parseOptionalNonNegativeInt(rawValue, 'min_pin_age_days');
  if (parsed === null) return defaultDays;
  if (parsed < MIN_PRUNE_PIN_AGE_DAYS) {
    throw createHttpError(400, `min_pin_age_days must be at least ${MIN_PRUNE_PIN_AGE_DAYS} days`);
  }
  return parsed;
}

export async function pinDomainToFolder(sql, folderId, domain, notes = '', { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  if (!fid) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  if (typeof domain !== 'string') throw createHttpError(400, 'Valid external domain is required');
  if (notes !== null && notes !== undefined && typeof notes !== 'string') throw createHttpError(400, 'notes must be a string');
  const cleanDomain = normalizeExternalDomain(domain);
  if (!cleanDomain) throw createHttpError(400, 'Valid external domain is required');

  const [item] = await sql`
    INSERT INTO folder_pinned_domains (folder_id, workspace_id, domain, notes, pinned_at)
    VALUES (${fid}, ${wid}, ${cleanDomain}, ${String(notes || '').trim()}, NOW())
    ON CONFLICT (folder_id, domain) DO UPDATE SET
      notes = EXCLUDED.notes,
      pinned_at = NOW()
    RETURNING *;
  `;

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  invalidateFolderCache(fid, wid);
  return item && typeof item === 'object'
    ? { ...item, notes: item.notes != null ? decodeHtmlEntities(item.notes) : item.notes }
    : item;
}

export async function unpinDomainFromFolder(sql, folderId, domain, { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  if (!fid) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  if (typeof domain !== 'string') throw createHttpError(400, 'Valid domain is required');
  const rawClean = domain
    .trim().toLowerCase()
    .replace(/^https?:\/\//i, '').replace(/^www\./i, '')
    .split('/')[0].split('?')[0];
  const cleanDomain = normalizeExternalDomain(domain) || rawClean;
  if (!cleanDomain) throw createHttpError(400, 'Valid domain is required');
  const canonDomainSql = canonicalExternalDomainSql(sql, 'domain');

  const [deleted] = await sql`
    DELETE FROM folder_pinned_domains
    WHERE folder_id = ${fid} AND workspace_id = ${wid}
      AND (domain = ${cleanDomain} OR ${canonDomainSql} = ${cleanDomain})
    RETURNING id, domain;
  `;

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  invalidateFolderCache(fid, wid);
  return deleted || { success: true, unpinned: cleanDomain };
}

export async function listFolderPinnedDomains(sql, folderId, { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  if (!fid) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const rows = await sql`
    SELECT
      fpd.id, fpd.folder_id, fpd.domain, fpd.notes, fpd.pinned_at,
      r.total_pins, r.total_saves,
      CASE WHEN r.avg_velocity < 0 THEN NULL::numeric ELSE r.avg_velocity END AS avg_velocity,
      df.ad_network, df.age_years, df.age_status
    FROM folder_pinned_domains fpd
    LEFT JOIN domain_intelligence_rollup r
      ON r.workspace_id = fpd.workspace_id AND r.domain = fpd.domain
    LEFT JOIN domain_facts df
      ON df.domain = fpd.domain
    WHERE fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}
    ORDER BY fpd.pinned_at DESC;
  `;
  return (Array.isArray(rows) ? rows : []).map((row) => (
    row && typeof row === 'object'
      ? {
          ...row,
          avg_velocity: normalizeRollupVelocity(row.avg_velocity),
          notes: row.notes != null ? decodeHtmlEntities(row.notes) : row.notes
        }
      : row
  ));
}

export async function getPruningCandidates(sql, folderId, options = {}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) throw createHttpError(400, 'Invalid folder ID');

  const {
    keywordIds = [], scope = 'displaced', minFolderAgeDays = null, minPinAgeDays = null,
    maxSaves = null, maxRepins = null, maxDailyVelocity = null, max_daily_velocity,
    skipRisingVelocity = true, skip_rising_velocity,
    workspaceId = null, _folderVerified = false, verifiedFolder = null
  } = options;

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!_folderVerified) await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const rawKidArr = Array.isArray(keywordIds)
    ? keywordIds
    : (typeof keywordIds === 'string' || typeof keywordIds === 'number' ? String(keywordIds).split(',') : []);
  const validKids = rawKidArr.filter((v) => typeof v === 'number' || typeof v === 'string').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (scope !== undefined && scope !== null && typeof scope !== 'string') {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, active, all');
  }
  const targetScope = String(scope || 'displaced').trim().toLowerCase();
  if (!['displaced', 'all', 'active'].includes(targetScope)) {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, active, all');
  }
  const resolvedMinFolderAge = parseOptionalNonNegativeInt(minFolderAgeDays, 'min_folder_age_days');
  const resolvedMinPinAge = resolveValidatedMinPinAgeDays(minPinAgeDays, MIN_PRUNE_PIN_AGE_DAYS);
  const resolvedMaxSaves = parseOptionalNonNegativeInt(maxSaves, 'max_saves');
  const resolvedMaxRepins = parseOptionalNonNegativeInt(maxRepins, 'max_repins');
  const resolvedMaxDailyVelocity = parseOptionalNonNegativeNumber(
    max_daily_velocity !== undefined ? max_daily_velocity : maxDailyVelocity,
    'max_daily_velocity'
  );
  const resolvedSkipRising = parseOptionalBoolean(skip_rising_velocity !== undefined ? skip_rising_velocity : skipRisingVelocity, true);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'candidate_pin_ids',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump_v.pin_id',
    umpAlias: 'ump_v',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH candidate_rows AS MATERIALIZED (
      SELECT
        ksp.keyword_id, ksp.pin_id, ump.title, ump.image_url, ump.clean_domain AS domain,
        ump.save_count, ump.repin_count, ksp.is_displaced,
        ump.created_at_pinterest, tk.keyword, COALESCE(ksp.first_seen_at, i.added_at) AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = i.workspace_id AND ksp.keyword_id = i.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE i.folder_id = ${fid}
        AND i.workspace_id = ${wid}
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND (${validKids.length === 0} OR i.keyword_id = ANY(${validKids}::int[]))
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND ${campaignNotDismissedPinSql(sql, wid, 'i.folder_id', 'ksp.pin_id')}
        AND (
          (${targetScope} = 'all') OR
          (${targetScope} = 'displaced' AND ksp.is_displaced = TRUE) OR
          (${targetScope} = 'active' AND ksp.is_displaced = FALSE)
        )
        AND (${resolvedMaxSaves === null} OR (ump.save_count IS NOT NULL AND ump.save_count <= ${resolvedMaxSaves}))
        AND (${resolvedMaxRepins === null} OR (ump.repin_count IS NOT NULL AND ump.repin_count <= ${resolvedMaxRepins}))
        AND (ump.created_at_pinterest IS NOT NULL AND ump.created_at_pinterest <= NOW() - (${resolvedMinPinAge} || ' days')::interval)
        AND (${resolvedMinFolderAge === null} OR ${resolvedMinFolderAge <= 0} OR (COALESCE(ksp.first_seen_at, i.added_at) <= NOW() - (${resolvedMinFolderAge} || ' days')::interval))
    ),
    candidate_pin_ids AS (
      SELECT DISTINCT pin_id FROM candidate_rows
    ),
    ${anchorsCteSql}
    SELECT
      cr.keyword_id, cr.pin_id, cr.title, cr.image_url, cr.domain,
      cr.save_count, cr.repin_count, ws_vel.daily_save_velocity, cr.is_displaced,
      cr.created_at_pinterest, cr.keyword, cr.folder_added_at
    FROM candidate_rows cr
    JOIN universal_master_pins ump_v ON ump_v.pin_id = cr.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = cr.pin_id
    ${velocityLateralSql}
    WHERE (${!resolvedSkipRising} OR COALESCE(ws_vel.daily_save_velocity, 0) <= 0)
      AND (${resolvedMaxDailyVelocity === null} OR COALESCE(ws_vel.daily_save_velocity, 0) <= ${resolvedMaxDailyVelocity});
  `;
}

export async function pruneFolderPins(sql, folderId, options = {}, context = {}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(context?.workspaceId ?? options?.workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, context?.verifiedFolder ?? options?.verifiedFolder ?? null);

  const isDryRun = parseOptionalBoolean(options.dry_run !== undefined ? options.dry_run : (options.dryRun ?? true), true);
  const rawKids = (options.keyword_ids !== undefined ? options.keyword_ids : options.keywordIds) || [];
  const rawKidArr = Array.isArray(rawKids)
    ? rawKids
    : (typeof rawKids === 'string' || typeof rawKids === 'number' ? String(rawKids).split(',') : []);
  const validKids = rawKidArr.filter((v) => typeof v === 'number' || typeof v === 'string').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (options.scope !== undefined && options.scope !== null && typeof options.scope !== 'string') {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, active, all');
  }
  const targetScope = String(options.scope || 'displaced').trim().toLowerCase();
  if (!['displaced', 'all', 'active'].includes(targetScope)) {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, active, all');
  }
  const resolvedMinFolderAge = parseOptionalNonNegativeInt(options.min_folder_age_days ?? options.minFolderAgeDays, 'min_folder_age_days');
  const resolvedMinPinAge = resolveValidatedMinPinAgeDays(options.min_pin_age_days ?? options.minPinAgeDays, MIN_PRUNE_PIN_AGE_DAYS);
  const resolvedMaxSaves = parseOptionalNonNegativeInt(options.max_saves ?? options.maxSaves, 'max_saves');
  const resolvedMaxRepins = parseOptionalNonNegativeInt(options.max_repins ?? options.maxRepins, 'max_repins');
  const resolvedMaxDailyVelocity = parseOptionalNonNegativeNumber(
    options.max_daily_velocity !== undefined ? options.max_daily_velocity : options.maxDailyVelocity,
    'max_daily_velocity'
  );
  const resolvedSkipRising = parseOptionalBoolean(
    options.skip_rising_velocity !== undefined ? options.skip_rising_velocity : (options.skipRisingVelocity ?? true),
    true
  );

  const candidates = await getPruningCandidates(sql, fid, {
    keywordIds: validKids, scope: targetScope, minFolderAgeDays: resolvedMinFolderAge,
    minPinAgeDays: resolvedMinPinAge, maxSaves: resolvedMaxSaves, maxRepins: resolvedMaxRepins,
    maxDailyVelocity: resolvedMaxDailyVelocity,
    skipRisingVelocity: resolvedSkipRising, workspaceId: wid, _folderVerified: true
  });

  const uniqueAffectedPins = new Set(candidates.map((c) => String(c.pin_id || '').trim()).filter(Boolean)).size;
  const dailyPidgetsCallsSaved = uniqueAffectedPins;

  if (isDryRun) {
    return {
      success: true, dry_run: true, dryRun: true,
      matched_count: candidates.length, candidates_count: candidates.length,
      pins_affected: uniqueAffectedPins,
      daily_pidgets_calls_saved: dailyPidgetsCallsSaved,
      sample_pins: candidates.slice(0, 30).map((pin) => ({
        ...pin,
        title: pin?.title != null ? decodeHtmlEntities(String(pin.title)) : pin?.title,
        image_url: pin?.image_url ? (sanitizeHttpUrl(String(pin.image_url)) || '') : pin?.image_url
      })),
      summary: {
        scope: targetScope, keyword_ids: validKids, keywordIds: validKids,
        min_folder_age_days: resolvedMinFolderAge, minFolderAgeDays: resolvedMinFolderAge,
        min_pin_age_days: resolvedMinPinAge, minPinAgeDays: resolvedMinPinAge,
        max_saves: resolvedMaxSaves, maxSaves: resolvedMaxSaves,
        max_repins: resolvedMaxRepins, maxRepins: resolvedMaxRepins,
        max_daily_velocity: resolvedMaxDailyVelocity, maxDailyVelocity: resolvedMaxDailyVelocity,
        skip_rising_velocity: resolvedSkipRising,
        pins_affected: uniqueAffectedPins,
        daily_pidgets_calls_saved: dailyPidgetsCallsSaved
      }
    };
  }

  if (candidates.length === 0) {
    return {
      success: true, dry_run: false, dryRun: false, matched_count: 0,
      candidates_count: 0, pins_affected: 0, daily_pidgets_calls_saved: 0,
      pruned_count: 0, pruned_pins: 0, untracked_campaign_pins: 0, dismissed_pins: 0
    };
  }

  const uniquePairs = [];
  const seenPair = new Set();
  for (const c of candidates) {
    const kid = Number(c.keyword_id);
    const pid = String(c.pin_id || '').trim();
    if (kid && pid && !seenPair.has(`${kid}:${pid}`)) {
      seenPair.add(`${kid}:${pid}`);
      uniquePairs.push({ keyword_id: kid, pin_id: pid });
    }
  }
  const uniquePinIds = [...new Set(uniquePairs.map((p) => p.pin_id))];

  let deletedCount = 0;
  let deletedUniquePinsCount = 0;
  let untrackedCampaignPins = 0;
  await runInTx(sql, async (tx) => {
    if (uniquePairs.length > 0) {
      const removeResult = await ignoreAndRemoveSerpPin(tx, {
        pairs: uniquePairs, reason: 'folder_smart_pruning', workspaceId: wid, inTransaction: true
      });
      deletedCount = Number(removeResult?.deletedCount ?? 0);
      deletedUniquePinsCount = Array.isArray(removeResult?.deletedPinIds)
        ? removeResult.deletedPinIds.length
        : (deletedCount > 0 ? Math.min(uniquePinIds.length, deletedCount) : 0);
    }

    if (uniquePinIds.length > 0) {
      const dismissiblePinIds = uniquePinIds.filter((pid) => /^[0-9]{10,30}$/.test(pid));
      if (dismissiblePinIds.length > 0) {
        await tx`
          INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id, dismissed_source, dismissed_at)
          SELECT ${wid}, ${fid}, pid, 'smart_pruning', NOW()
          FROM UNNEST(${dismissiblePinIds}::text[]) AS t(pid)
          ON CONFLICT (workspace_id, folder_id, pin_id) DO UPDATE SET
            dismissed_source = EXCLUDED.dismissed_source,
            dismissed_at = NOW();
        `;
      }
      const untrackedRows = await tx`
        DELETE FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid}
          AND ctp.source_type = 'search' AND ctp.pin_id = ANY(${uniquePinIds}::text[])
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_serp_positions ksp
              ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
            WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ksp.pin_id = ctp.pin_id
              AND ksp.is_displaced = FALSE
              AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1)
                OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              )
          )
        RETURNING ctp.pin_id;
      `;
      untrackedCampaignPins = Array.isArray(untrackedRows) ? untrackedRows.length : 0;
    }
  });

  invalidateFolderCache(fid, wid);
  return {
    success: true, dry_run: false, dryRun: false,
    matched_count: uniquePairs.length, candidates_count: uniquePairs.length,
    pins_affected: uniqueAffectedPins,
    daily_pidgets_calls_saved: dailyPidgetsCallsSaved,
    dismissed_pins: uniquePinIds.filter((pid) => /^[0-9]{10,30}$/.test(pid)).length,
    pruned_count: deletedCount, pruned_pins: deletedUniquePinsCount,
    untracked_campaign_pins: untrackedCampaignPins
  };
}

export async function getFoldersForKeyword(sql, keywordId, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const kid = Number(keywordId);
  if (!kid) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const rows = await sql`
    SELECT f.id, f.name, f.color, f.icon, f.workspace_id, i.added_at
    FROM keyword_folder_items i
    JOIN keyword_folders f ON f.id = i.folder_id
    WHERE i.keyword_id = ${kid} AND i.workspace_id = ${wid} AND f.workspace_id = ${wid}
    ORDER BY f.name ASC;
  `;
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    name: row?.name != null ? decodeHtmlEntities(String(row.name)) : row?.name
  }));
}
