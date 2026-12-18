/**
 * src/modules/keywords/folders-pruning.mjs
 *
 * Extracted Campaign Folder domain-pinning, keyword-membership lookup,
 * and Pure V6 4-Control Smart Pin Pruning service (`< 240 LOC`).
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSql
} from '../../domain/pin-intelligence-domain.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { ignoreAndRemoveSerpPin } from './displaced-and-tombstones.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  parseOptionalNonNegativeInt,
  parseOptionalBoolean
} from './folders-crud-helpers.mjs';
import {
  queryPruneFolderPinCandidates,
  deleteUntrackedPrunedCampaignPinsTx
} from './folders-pruning-sql.mjs';

const MIN_PRUNE_PIN_AGE_DAYS = 30;
const DEFAULT_MIN_DAYS_TRACKED = 3;
const DEFAULT_MAX_DAILY_SAVE_VELOCITY = 0;
const VALID_PRUNE_SCOPES = new Set(['displaced', 'newborn', 'related', 'all_non_active']);

function parseOptionalNonNegativeNumber(raw, fieldName, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') throw createHttpError(400, `${fieldName} must be a non-negative number`);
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

function resolveValidatedPruneScope(rawScope) {
  if (rawScope === undefined || rawScope === null || rawScope === '') return 'displaced';
  if (typeof rawScope !== 'string') {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, newborn, related, all_non_active');
  }
  const targetScope = rawScope.trim().toLowerCase();
  if (!VALID_PRUNE_SCOPES.has(targetScope)) {
    throw createHttpError(400, 'Invalid pruning scope. Allowed values: displaced, newborn, related, all_non_active');
  }
  return targetScope;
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

export async function pruneFolderPins(sql, folderId, options = {}, context = {}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(context?.workspaceId ?? options?.workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, context?.verifiedFolder ?? options?.verifiedFolder ?? null);

  const isDryRun = parseOptionalBoolean(options.dry_run ?? true, true);
  const rawKids = options.keyword_ids || [];
  const rawKidArr = Array.isArray(rawKids)
    ? rawKids
    : (typeof rawKids === 'string' || typeof rawKids === 'number' ? String(rawKids).split(',') : []);
  const validKids = rawKidArr.filter((v) => typeof v === 'number' || typeof v === 'string').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const targetScope = resolveValidatedPruneScope(options.scope);
  const resolvedMinDaysTracked = parseOptionalNonNegativeInt(options.min_days_tracked, 'min_days_tracked') ?? DEFAULT_MIN_DAYS_TRACKED;
  const resolvedMaxDailySaveVelocity = parseOptionalNonNegativeNumber(options.max_daily_save_velocity, 'max_daily_save_velocity', DEFAULT_MAX_DAILY_SAVE_VELOCITY);
  const resolvedMinPinAge = resolveValidatedMinPinAgeDays(options.min_pin_age_days, MIN_PRUNE_PIN_AGE_DAYS);

  const candidates = await queryPruneFolderPinCandidates(sql, {
    fid, wid, validKids, scope: targetScope,
    minDaysTracked: resolvedMinDaysTracked,
    maxDailySaveVelocity: resolvedMaxDailySaveVelocity,
    minPinAgeDays: resolvedMinPinAge
  });

  const uniquePinIds = [...new Set(candidates.map((c) => String(c.pin_id || '').trim()).filter(Boolean))];
  const uniqueAffectedPins = uniquePinIds.length;
  const dailyPidgetsCallsSaved = Math.ceil(uniqueAffectedPins / 50);

  if (isDryRun) {
    return {
      success: true, dry_run: true,
      matched_count: uniqueAffectedPins, candidates_count: uniqueAffectedPins,
      pins_affected: uniqueAffectedPins,
      daily_pidgets_calls_saved: dailyPidgetsCallsSaved,
      sample_pins: candidates.slice(0, 30).map((pin) => ({
        ...pin,
        title: pin?.title != null ? decodeHtmlEntities(String(pin.title)) : pin?.title,
        image_url: pin?.image_url ? (sanitizeHttpUrl(String(pin.image_url)) || '') : pin?.image_url
      })),
      summary: {
        scope: targetScope, keyword_ids: validKids,
        min_days_tracked: resolvedMinDaysTracked,
        max_daily_save_velocity: resolvedMaxDailySaveVelocity,
        min_pin_age_days: resolvedMinPinAge,
        pins_affected: uniqueAffectedPins,
        daily_pidgets_calls_saved: dailyPidgetsCallsSaved
      }
    };
  }

  if (candidates.length === 0) {
    return {
      success: true, dry_run: false, matched_count: 0, candidates_count: 0,
      pins_affected: 0, daily_pidgets_calls_saved: 0,
      pruned_count: 0, pruned_pins: 0, untracked_campaign_pins: 0, dismissed_pins: 0
    };
  }

  const uniquePairs = [];
  const seenPair = new Set();
  for (const c of candidates) {
    const pid = String(c.pin_id || '').trim();
    const kidList = Array.isArray(c.kw_ids) && c.kw_ids.length > 0 ? c.kw_ids : [c.keyword_id];
    for (const rawKid of kidList) {
      const kid = Number(rawKid);
      if (kid && pid && !seenPair.has(`${kid}:${pid}`)) {
        seenPair.add(`${kid}:${pid}`);
        uniquePairs.push({ keyword_id: kid, pin_id: pid });
      }
    }
  }
  const dismissiblePinIds = uniquePinIds.filter((pid) => /^[0-9]{10,30}$/.test(pid));

  let deletedCount = 0;
  let untrackedCampaignPins = 0;
  await runInTx(sql, async (tx) => {
    if (uniquePairs.length > 0) {
      const removeResult = await ignoreAndRemoveSerpPin(tx, {
        pairs: uniquePairs, reason: 'folder_smart_pruning', workspaceId: wid, inTransaction: true
      });
      deletedCount = Number(removeResult?.deletedCount ?? 0);
    }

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
    if (uniquePinIds.length > 0) {
      untrackedCampaignPins = await deleteUntrackedPrunedCampaignPinsTx(tx, { fid, wid, uniquePinIds });
    }
  });

  invalidateFolderCache(fid, wid);
  return {
    success: true, dry_run: false,
    matched_count: uniqueAffectedPins, candidates_count: uniqueAffectedPins,
    pins_affected: uniqueAffectedPins,
    daily_pidgets_calls_saved: dailyPidgetsCallsSaved,
    dismissed_pins: dismissiblePinIds.length,
    pruned_count: deletedCount,
    pruned_pins: Math.max(dismissiblePinIds.length, deletedCount > 0 ? uniqueAffectedPins : 0),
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
