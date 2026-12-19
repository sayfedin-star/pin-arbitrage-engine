/**
 * Workspace Breakout Radar Service (`src/modules/pulse/service.mjs`)
 *
 * Thin orchestrator & public entry point for `GET /api/pulse/:window` (`24h` | `3d`).
 * Executes ONE uncapped single-pass workspace-scoped SQL query (`SET LOCAL jit = off`)
 * across live non-tombstoned pure campaign/keyword pins, assembles the 3 pure rising-pin
 * lenses (`breakout_pins`, `fresh_rocket_pins` <= 30d, `vault_surge_pins`) + uncapped KPIs,
 * and caches the assembled snapshot (with `generated_at` stored inside the cached object)
 * for deterministic Weak ETag 304 conditional revalidation.
 */

import { requestContextStorage } from '../../http/security-and-response.mjs';
import { isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID } from '../workspaces/context.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import {
  pulseMemoryCache,
  pulseForceRefreshCooldown
} from '../../lib/cache-registry.mjs';
import { parseStrictPulseWindow } from './pulse-single-pass-helpers.mjs';
import { querySinglePassBreakoutRadar } from './pulse-single-pass-sql.mjs';
import {
  fastParseIsoDateMs,
  safeNullableNum,
  sortByRankAsc,
  makeActivePinSortComparator
} from './pulse-normalizers.mjs';
import {
  buildBreakoutAndSurgeFeeds,
  computePulseActiveCoverage,
  assemblePulsePayload
} from './pulse-payload-builder.mjs';

function posRank(val) {
  const n = safeNullableNum(val);
  return (n !== null && n > 0) ? Math.round(n) : null;
}

function collectDeduplicatedFolders(row) {
  const out = [];
  const seen = new Set();
  const pushFolder = (f) => {
    if (!f || typeof f !== 'object') return;
    const fid = Number(f.folder_id ?? f.id);
    if (!Number.isInteger(fid) || fid <= 0 || seen.has(fid)) return;
    seen.add(fid);
    const item = {
      folder_id: fid,
      folder_name: f.folder_name ?? f.name ?? '',
      ...(f.folder_color ? { folder_color: f.folder_color } : {})
    };
    out.push(isWireDecoded(f) ? markWireDecoded(item) : item);
  };
  if (Array.isArray(row.serp_keywords)) {
    for (const kw of row.serp_keywords) {
      if (Array.isArray(kw?.folders)) {
        for (const f of kw.folders) pushFolder(f);
      }
    }
  }
  if (Array.isArray(row.tracked_folders)) {
    for (const f of row.tracked_folders) pushFolder(f);
  }
  if (Array.isArray(row.folders)) {
    for (const f of row.folders) pushFolder(f);
  }
  if (row.folder_id && row.folder_name) {
    pushFolder({ folder_id: row.folder_id, folder_name: row.folder_name });
  }
  return out;
}

function normalizeRowKeywords(row, isVaultOnly) {
  const out = [];
  const seen = new Set();
  const pushKw = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const kid = Number(raw.keyword_id);
    if (!Number.isInteger(kid) || kid <= 0 || seen.has(kid)) return;
    seen.add(kid);
    const displaced = Boolean(raw.is_displaced || isVaultOnly);
    const kwObj = {
      keyword_id: kid,
      keyword_text: String(raw.keyword_text || ''),
      keyword_slug: String(raw.keyword_slug || ''),
      keyword_category: String(raw.keyword_category || 'General'),
      is_displaced: displaced,
      rank_position: displaced ? null : posRank(raw.rank_position),
      prev_rank_position: displaced ? null : posRank(raw.prev_rank_position),
      guest_rank_position: displaced ? null : posRank(raw.guest_rank_position),
      prev_guest_rank_position: displaced ? null : posRank(raw.prev_guest_rank_position),
      last_known_rank: posRank(raw.last_known_rank),
      last_known_guest_rank: posRank(raw.last_known_guest_rank),
      displaced_origin: displaced ? deriveDisplacedOrigin({ ...raw, is_displaced: true }) : null
    };
    out.push((isWireDecoded(raw) || isWireDecoded(row)) ? markWireDecoded(kwObj) : kwObj);
  };

  if (Array.isArray(row.serp_keywords)) {
    for (const kw of row.serp_keywords) pushKw(kw);
  }
  if (out.length === 0 && Number(row.matched_keyword_id) > 0) {
    pushKw({
      keyword_id: row.matched_keyword_id,
      keyword_text: row.matched_keyword_text,
      keyword_slug: row.matched_keyword_slug,
      keyword_category: row.matched_keyword_category,
      is_displaced: false
    });
  }
  if (out.length === 0 && Number(row.keyword_id) > 0) {
    pushKw({
      keyword_id: row.keyword_id,
      keyword_text: row.keyword_text,
      keyword_slug: row.keyword_slug,
      keyword_category: row.keyword_category,
      rank_position: row.rank_position,
      prev_rank_position: row.prev_rank_position,
      guest_rank_position: row.guest_rank_position,
      prev_guest_rank_position: row.prev_guest_rank_position,
      last_known_rank: row.last_known_rank,
      last_known_guest_rank: row.last_known_guest_rank,
      auth_last_seen_at: row.auth_last_seen_at,
      guest_last_seen_at: row.guest_last_seen_at,
      is_displaced: row.is_displaced
    });
  }

  out.sort((a, b) => {
    if (a.is_displaced !== b.is_displaced) return a.is_displaced ? 1 : -1;
    const cmp = sortByRankAsc(a, b);
    if (cmp !== 0) return cmp;
    const aG = posRank(a.last_known_guest_rank);
    const bG = posRank(b.last_known_guest_rank);
    if (aG !== bG) return aG === null ? 1 : (bG === null ? -1 : aG - bG);
    return 0;
  });
  return out;
}

function normalizeSinglePassWinningPins(rawRows, windowParam, nowMs) {
  const is3d = windowParam === '3d';
  const normalized = [];
  let totalSavesVelocity = 0;
  let totalRepinsDelta = 0;
  let pinsGainingCount = 0;
  let freshRocketCount = 0;
  let freshRocket14dCount = 0;
  const activeCreators = new Set();

  for (const row of (Array.isArray(rawRows) ? rawRows : [])) {
    if (!row || row.pin_id == null) continue;
    if (row.is_hydrated === false) continue;

    const dailyVel = safeNullableNum(row.daily_save_velocity);
    const deltaSaves24h = safeNullableNum(row.delta_saves_24h);
    const deltaRepins24h = safeNullableNum(row.delta_repins_24h);
    const gains3d = safeNullableNum(row.gains_3d);
    const effective24h = (dailyVel !== null && deltaSaves24h !== null)
      ? Math.max(dailyVel, deltaSaves24h)
      : (dailyVel !== null ? dailyVel : deltaSaves24h);
    const winGain = is3d
      ? safeNullableNum(row.ws_win_gain ?? row.window_saves_gain ?? gains3d)
      : safeNullableNum(row.ws_win_gain ?? row.window_saves_gain ?? effective24h);

    if (winGain === null || winGain <= 0) continue;

    const hasActiveSerp = Boolean(
      row.has_active_serp === true ||
      (!row.is_vault_only && !row.is_displaced && (posRank(row.rank_position) !== null || posRank(row.guest_rank_position) !== null))
    );
    const hasTracked = Boolean(
      row.has_campaign_tracked === true ||
      (Array.isArray(row.tracked_sources) && row.tracked_sources.length > 0) ||
      row.source_type
    );
    const isVaultOnly = Boolean(
      row.is_vault_only === true ||
      ((row.has_displaced_serp === true || row.is_displaced === true) && !hasActiveSerp)
    );
    const sources = [];
    if (hasActiveSerp) sources.push('active_serp');
    if (hasTracked) sources.push('campaign_tracked');
    if (isVaultOnly) sources.push('vault_surge');
    if (sources.length === 0) sources.push('active_serp');

    const keywords = normalizeRowKeywords(row, isVaultOnly);
    const primaryKw = keywords[0] || null;
    const authRank = isVaultOnly ? null : (primaryKw?.rank_position ?? posRank(row.rank_position));
    const prevAuthRank = isVaultOnly ? null : (primaryKw?.prev_rank_position ?? posRank(row.prev_rank_position));
    const guestRank = isVaultOnly ? null : (primaryKw?.guest_rank_position ?? posRank(row.guest_rank_position));
    const prevGuestRank = isVaultOnly ? null : (primaryKw?.prev_guest_rank_position ?? posRank(row.prev_guest_rank_position));

    const vaultKw = keywords.find((kw) => kw.is_displaced) || null;
    const lastKnownRank = vaultKw ? vaultKw.last_known_rank : posRank(row.last_known_rank);
    const lastKnownGuestRank = vaultKw ? vaultKw.last_known_guest_rank : posRank(row.last_known_guest_rank);
    const rankDelta = (authRank !== null && prevAuthRank !== null)
      ? (prevAuthRank - authRank)
      : ((guestRank !== null && prevGuestRank !== null) ? (prevGuestRank - guestRank) : null);

    let pinAgeDays = safeNullableNum(row.pin_age_days ?? row.age_days);
    if (pinAgeDays !== null) {
      pinAgeDays = Math.max(0, Math.floor(pinAgeDays));
    } else if (row.created_at_pinterest) {
      const createdMs = fastParseIsoDateMs(row.created_at_pinterest);
      if (Number.isFinite(createdMs)) {
        pinAgeDays = createdMs <= nowMs ? Math.floor((nowMs - createdMs) / 86400000) : 0;
      }
    }
    const isFresh30d = row.is_fresh_30d === true || (pinAgeDays !== null && pinAgeDays <= 30);
    const isFresh14d = row.is_fresh_14d === true || (pinAgeDays !== null && pinAgeDays <= 14);
    const folders = collectDeduplicatedFolders(row);

    const saveCount = safeNullableNum(row.save_count ?? row.saves);
    const repinCount = safeNullableNum(row.repin_count ?? row.repins) ?? 0;
    const domStr = String(row.clean_domain || row.domain || '').trim().toLowerCase();
    const isDomainless = Boolean(
      (row.clean_domain === null && row.is_linkless === true) ||
      (row.is_linkless === true && (!domStr || domStr === 'uploaded by user')) ||
      (!row.clean_domain && domStr === 'uploaded by user' && !row.destination_url)
    );

    totalSavesVelocity += winGain;
    totalRepinsDelta += Math.max(0, deltaRepins24h ?? 0);
    pinsGainingCount += 1;
    if (isFresh30d) freshRocketCount += 1;
    if (isFresh14d) freshRocket14dCount += 1;
    const cleanCreator = String(row.creator_username || '').replace(/^@+/, '').trim().toLowerCase();
    if (cleanCreator) activeCreators.add(cleanCreator);

    const normRow = {
      ...row,
      pin_id: String(row.pin_id),
      save_count: saveCount,
      repin_count: repinCount,
      is_hydrated: true,
      is_hydrated_int: 1,
      is_repin: Boolean(row.is_repin),
      daily_save_velocity: dailyVel,
      delta_saves_24h: deltaSaves24h,
      delta_repins_24h: deltaRepins24h,
      gains_3d: gains3d,
      effective_24h_gain: effective24h,
      window_saves_gain: winGain,
      pin_age_days: pinAgeDays,
      is_fresh_30d: isFresh30d,
      is_fresh_14d: isFresh14d,
      is_domainless_viral: isDomainless,
      is_vault_only: isVaultOnly,
      is_vault_surge: isVaultOnly,
      is_displaced: isVaultOnly,
      sources,
      keywords,
      folders,
      folderList: folders,
      overlap_count: keywords.length,
      rank_position: authRank,
      guest_rank_position: guestRank,
      last_known_rank: lastKnownRank,
      last_known_guest_rank: lastKnownGuestRank,
      displaced_origin: vaultKw ? vaultKw.displaced_origin : (isVaultOnly ? deriveDisplacedOrigin({ ...row, is_displaced: true }) : null),
      rank_delta: rankDelta,
      keyword_id: primaryKw?.keyword_id ?? null,
      keyword_text: primaryKw?.keyword_text ?? '',
      keyword_slug: primaryKw?.keyword_slug ?? ''
    };
    normalized.push(isWireDecoded(row) ? markWireDecoded(normRow) : normRow);
  }

  normalized.sort(makeActivePinSortComparator(windowParam));

  return {
    allActivePins: normalized,
    totalSavesVelocity,
    totalRepinsDelta,
    pinsGainingCount,
    freshRocketCount,
    freshRocket14dCount,
    activeCreatorsCount: activeCreators.size
  };
}

/**
 * Main Service Function: getGlobal24hPulseService
 */
export async function getGlobal24hPulseService(sql, env, options = {}) {
  const folderId = options.folderId || options.folder_id || 'all';
  const { window: windowParam } = parseStrictPulseWindow(options.window ?? options.timeframe);
  const forceRefresh = Boolean(options.forceRefresh || options.force_refresh || options.refresh);
  const bypassCache = Boolean(options.bypassCache || options.skipCache);
  const testId = options.testId ? String(options.testId).trim() : '';

  const parsedFolderId = (folderId && folderId !== 'all') ? Number(folderId) : null;
  const folderIdNum = (parsedFolderId !== null && Number.isInteger(parsedFolderId) && parsedFolderId > 0) ? parsedFolderId : null;
  const rawWsId = options.workspaceId ?? options.workspace_id ?? requestContextStorage?.getStore?.()?.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const parsedWsId = Number(rawWsId);
  const wid = Number.isInteger(parsedWsId) && parsedWsId > 0 ? parsedWsId : DEFAULT_WORKSPACE_ID;
  const cacheKey = options.cacheKey || (
    testId
      ? `ws:${wid}:pulse:${folderIdNum ?? 'all'}:${windowParam}:0:${testId}`
      : `ws:${wid}:pulse:${folderIdNum ?? 'all'}:${windowParam}:0`
  );

  let effectiveRefresh = forceRefresh;
  if (!bypassCache && effectiveRefresh && env && (env.DATABASE_URL || env.ENFORCE_COOLDOWN)) {
    if (pulseForceRefreshCooldown.has(cacheKey)) {
      effectiveRefresh = false;
    }
  }

  const computePulsePayload = async () => {
    const pulseEpoch = pulseMemoryCache.captureEpochSnapshot(cacheKey);
    const cooldownEpoch = pulseForceRefreshCooldown.captureEpochSnapshot(cacheKey);
    const generatedAt = new Date().toISOString();
    const nowMs = Date.now();

    const { kpis: sqlKpis, winningPins } = await querySinglePassBreakoutRadar(sql, {
      wid,
      folderIdNum,
      windowParam
    });

    const {
      allActivePins,
      totalSavesVelocity,
      totalRepinsDelta,
      pinsGainingCount,
      freshRocketCount,
      freshRocket14dCount,
      activeCreatorsCount
    } = normalizeSinglePassWinningPins(winningPins, windowParam, nowMs);

    const {
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      domainlessViralTotalCount,
      vaultSurgeTotalCount
    } = buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList: [], windowParam });

    const {
      totalActivePinsCount,
      totalActiveSerpSlots,
      liveDomainCount
    } = computePulseActiveCoverage({ allActivePins, activeSerpRows: [] });

    const payload = assemblePulsePayload({
      folderId,
      windowParam,
      totalActivePinsCount,
      totalActiveSerpSlots,
      pinsGainingCount,
      totalSavesVelocity,
      totalRepinsDelta,
      freshRocketCount,
      freshRocket14dCount,
      domainlessViralTotalCount,
      vaultSurgeTotalCount,
      liveDomainCount,
      activeCreatorsCount,
      matviewKpis: sqlKpis,
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      generatedAt
    });

    if (
      !bypassCache &&
      pulseMemoryCache.isEpochSnapshotValid(cacheKey, pulseEpoch) &&
      pulseForceRefreshCooldown.isEpochSnapshotValid(cacheKey, cooldownEpoch)
    ) {
      pulseForceRefreshCooldown.set(cacheKey, Date.now(), { epochSnapshot: cooldownEpoch });
    }

    return payload;
  };

  if (bypassCache) {
    return await computePulsePayload();
  }

  return await pulseMemoryCache.getOrFetch(cacheKey, computePulsePayload, {
    forceRefresh: effectiveRefresh,
    shouldCache: (val) => Boolean(val && val.success !== false && val.degraded !== true)
  });
}
