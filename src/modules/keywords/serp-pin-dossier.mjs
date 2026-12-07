/**
 * src/modules/keywords/serp-pin-dossier.mjs
 *
 * Extracted Pin Performance Trajectory & Deep Dossier projections (`< 500 LOC`).
 * Re-exported by `src/modules/keywords/serp-dossier-service.mjs`.
 */

import { fetchPinFromPinterest } from '../../core/pinterest/index.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isMultiStageHydrationJump, isRepinHydrationJump } from '../../lib/math.mjs';
import { syncPinAcrossAllFourPillars } from '../pins/repository.mjs';
import { fetchUniversalPinDossier, fetchPinTrajectory } from '../pins/dossier-reader.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import { assertKeywordInWorkspace, sanitizeKeywordWireUrl } from './displaced-and-tombstones.mjs';

function sanitizeUrlOrRelativePath(raw) {
  const safe = sanitizeKeywordWireUrl(raw, { allowRelative: true });
  return safe || null;
}

function pickFirstSafeAbsoluteUrl(candidates) {
  for (const candidate of candidates) {
    const safe = sanitizeKeywordWireUrl(candidate);
    if (safe) return safe;
  }
  return null;
}

export async function getPinPerformanceTrajectory(sqlOrParams, keywordId, pinId, range = 'all', options = {}) {
  let dbSql = null;
  let cleanPin = null;
  let cleanRange = range;
  let workspaceId = options?.workspaceId ?? options?.workspace_id ?? null;
  let scopedKeywordId = (typeof keywordId === 'number' || typeof keywordId === 'string') ? Number(keywordId) || null : null;

  if (sqlOrParams && typeof sqlOrParams === 'object' && !sqlOrParams.apply && ('pinId' in sqlOrParams || 'sql' in sqlOrParams || 'hubSql' in sqlOrParams)) {
    dbSql = sqlOrParams.sql || sqlOrParams.hubSql || null;
    cleanPin = String(sqlOrParams.pinId || '').trim();
    cleanRange = sqlOrParams.timeframe || sqlOrParams.range || 'all';
    workspaceId = sqlOrParams.workspaceId ?? sqlOrParams.workspace_id ?? workspaceId;
    scopedKeywordId = sqlOrParams.keywordId ? Number(sqlOrParams.keywordId) || null : scopedKeywordId;
  } else {
    dbSql = sqlOrParams;
    cleanPin = String(pinId || '').trim();
    cleanRange = range || 'all';
  }

  if (!cleanPin) throw new Error('pin_id is required');
  let wsAnchorDateOverride;
  if (dbSql && workspaceId !== null && workspaceId !== undefined) {
    if (scopedKeywordId) {
      await assertKeywordInWorkspace(dbSql, scopedKeywordId, workspaceId);
    }
    const vis = await assertPinVisibleWithAnchor(dbSql, cleanPin, workspaceId);
    wsAnchorDateOverride = vis.anchorDate;
  }

  const rawTraj = await fetchPinTrajectory({ sql: dbSql, pinId: cleanPin, timeframe: cleanRange, workspaceId, wsAnchorDateOverride });
  let snapshots = Array.isArray(rawTraj?.snapshots) ? rawTraj.snapshots : (Array.isArray(rawTraj?.trajectory) ? rawTraj.trajectory : []);

  const intervalDays = cleanRange === '7d' ? 7 : (cleanRange === '14d' ? 14 : (cleanRange === '30d' ? 30 : null));
  if (intervalDays) {
    const cutoffDate = new Date(Date.now() - intervalDays * 86_400_000).toISOString().slice(0, 10);
    snapshots = snapshots.filter((s) => String(s.snapshot_date || '').slice(0, 10) >= cutoffDate);
  }

  let netGrowth = { saves: 0, repins: 0, comments: 0, shares: 0, reactions: 0 };
  if (snapshots.length >= 2) {
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    netGrowth = {
      saves: Number(last.save_count || 0) - Number(first.save_count || 0),
      repins: Number(last.repin_count || 0) - Number(first.repin_count || 0),
      comments: Number(last.comment_count || 0) - Number(first.comment_count || 0),
      shares: Number(last.share_count || 0) - Number(first.share_count || 0),
      reactions: Number(last.reaction_count || 0) - Number(first.reaction_count || 0)
    };
  }

  return {
    success: true,
    pin_id: cleanPin,
    keyword_id: (typeof keywordId === 'number' || typeof keywordId === 'string') ? Number(keywordId) || null : null,
    range: cleanRange,
    total_snapshots: snapshots.length,
    net_growth: netGrowth,
    snapshots,
    trajectory: snapshots
  };
}

export async function getPinDeepDossier(sql, pinId, keywordId = null, options = {}) {
  const { forceRefresh = false, env = null, ctx = null, workspaceId = null } = options;
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('pin_id is required');
  const kid = keywordId ? Number(keywordId) : null;
  let wsAnchorDateOverride;
  if (sql && workspaceId !== null && workspaceId !== undefined) {
    if (kid) {
      await assertKeywordInWorkspace(sql, kid, workspaceId);
    }
    const vis = await assertPinVisibleWithAnchor(sql, cleanPin, workspaceId);
    wsAnchorDateOverride = vis.anchorDate;
  }

  if (forceRefresh && !options?.isReadOnly && options?.allowScrape === true) {
    try {
      const liveRes = await fetchPinFromPinterest(cleanPin);
      if (liveRes?.ok && liveRes.pin) {
        await syncPinAcrossAllFourPillars({ sql, pinId: cleanPin, scrapedPin: liveRes.pin, env, ctx });
      }
    } catch (err) {
      console.warn(`[getPinDeepDossier] Live scrape warning for ${cleanPin}:`, err?.message);
    }
  }

  const universal = await fetchUniversalPinDossier({
    sql,
    pinId: cleanPin,
    workspaceId,
    wsAnchorDateOverride,
    ctx,
    env,
    bypassEdgeCache: Boolean(forceRefresh)
  });

  if (universal?.success === false) return universal;

  const creative = universal?.creative || {};
  const creatorContext = universal?.pillar_1_creator_context || {};
  const algoIntel = universal?.algorithmic_intelligence || {};
  const competitorProfile = creatorContext?.competitor_profile || {};
  const meta = creative.metadata || {};
  const pinner = meta.pinner || {};

  const traj = Array.isArray(universal?.daily_trajectory) ? universal.daily_trajectory : [];
  const rawSnaps = Array.isArray(universal?.snapshots) && universal.snapshots.length > 0 ? universal.snapshots : traj;
  const trajectory = [...rawSnaps];
  trajectory.snapshots = rawSnaps;

  const latest = rawSnaps[0] || traj[0] || {};
  const latestDayStr = String(latest.snapshot_date || '').slice(0, 10);
  const prev = rawSnaps.find((s) => {
    const dStr = String(s?.snapshot_date || '').slice(0, 10);
    return Boolean(dStr && latestDayStr && dStr < latestDayStr);
  }) || latest;

  const jumpOpts24h = { pinCreatedAt: creative.created_at_pinterest || meta.created_at_pinterest || null };
  const jump24h = isMultiStageHydrationJump(prev, latest, jumpOpts24h);
  const repinJump24h = jump24h || isRepinHydrationJump(prev, latest, jumpOpts24h);
  const saves24h = jump24h ? 0 : Math.max(0, Number(latest.save_count ?? creative.save_count ?? 0) - Number(prev.save_count ?? latest.save_count ?? 0));
  const repins24h = repinJump24h ? 0 : Math.max(0, Number(latest.repin_count ?? creative.repin_count ?? 0) - Number(prev.repin_count ?? latest.repin_count ?? 0));
  const shares24h = Math.max(0, Number(latest.share_count ?? creative.share_count ?? 0) - Number(prev.share_count ?? latest.share_count ?? 0));
  const reactions24h = Math.max(0, Number(latest.reaction_count ?? 0) - Number(prev.reaction_count ?? 0));

  const annotations = Array.isArray(creative.visual_annotations)
    ? creative.visual_annotations.map((a) => (typeof a === 'string' ? a : (a?.name || a?.label || a?.display_label || a?.term || a?.title || ''))).filter(Boolean)
    : [];

  const creatorUsername = creatorContext.creator_username || meta.creator_username || pinner.username || '';
  const safeCreatorSlug = toSafePrimitiveString(creatorUsername).replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '');
  const creatorName = toSafePrimitiveString(competitorProfile.display_name || competitorProfile.full_name || competitorProfile.name || pinner.full_name || '');
  const creatorFollowers = Number(competitorProfile.follower_count || competitorProfile.followers || pinner.follower_count || 0);
  const creatorAvatar = pickFirstSafeAbsoluteUrl([
    competitorProfile.avatar_url,
    competitorProfile.image_url,
    pinner.image_url,
    pinner.image_small_url
  ]);
  const boardName = toSafePrimitiveString(creatorContext.board_name || meta.board_name || '');
  const fallbackBoardSlug = boardName.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  const fallbackBoardUrl = (safeCreatorSlug && fallbackBoardSlug)
    ? `https://www.pinterest.com/${safeCreatorSlug}/${fallbackBoardSlug}/`
    : null;
  const boardUrl = sanitizeUrlOrRelativePath(creatorContext.board_url) || sanitizeUrlOrRelativePath(fallbackBoardUrl);
  const creatorUrl = sanitizeUrlOrRelativePath(creatorContext.creator_url)
    || (safeCreatorSlug ? `https://www.pinterest.com/${safeCreatorSlug}/` : '');

  return {
    ...universal,
    success: true,
    pin_id: cleanPin,
    keyword_id: kid,
    title: toSafePrimitiveString(creative.title || meta.seo_title || '') || `Pin ${cleanPin}`,
    description: toSafePrimitiveString(creative.description || meta.description || ''),
    domain: creative.domain || '',
    destination_url: sanitizeKeywordWireUrl(creative.destination_url),
    image_url: sanitizeKeywordWireUrl(creative.image_url),
    board_name: boardName,
    board_url: boardUrl,
    board_pin_count: Number(competitorProfile.board_pin_count || meta.board_pin_count || 0),
    creator_username: creatorUsername,
    creator_name: creatorName,
    creator_avatar_url: creatorAvatar,
    creator_followers: creatorFollowers,
    creator_is_verified_merchant: Boolean(competitorProfile.is_verified_merchant || pinner.is_verified_merchant),
    creator_url: creatorUrl || '',
    seo_alt_text: toSafePrimitiveString(creative.alt_text || meta.alt_text || ''),
    dominant_color: creative.dominant_color || '#888888',
    created_at_pinterest: creative.created_at_pinterest || meta.created_at_pinterest || null,
    first_pulled_at: creative.first_discovered_at || new Date().toISOString(),
    last_archived_at: creative.updated_at || new Date().toISOString(),
    image_signature: creative.image_signature || meta.image_signature || null,
    canonical_id: creative.canonical_pin_id || cleanPin,
    creation_method: creative.creation_method || meta.creation_method || meta.method || 'pinterest_platform',
    is_repin: Boolean(creative.is_repin || meta.is_repin),
    origin_pinner: creative.origin_pinner || meta.origin_pinner || null,
    is_indexed_google: algoIntel.is_indexed_google ?? !(meta.seo_noindex_reason),
    is_go_linkless: Boolean(algoIntel.is_go_linkless || meta.is_go_linkless),
    category_breadcrumbs: algoIntel.category_breadcrumbs || meta.category_breadcrumbs || [],
    image_dimensions: algoIntel.image_dimensions || meta.image_dimensions || null,
    annotations,
    kpis: {
      total_saves: Number(creative.save_count || 0),
      repins: Number(creative.repin_count || 0),
      comments: Number(creative.comment_count || 0),
      shares: Number(creative.share_count || 0),
      velocity: creative.daily_save_velocity !== null && creative.daily_save_velocity !== undefined
        ? Number(creative.daily_save_velocity)
        : null,
      reactions: Number(latest.reaction_count || 0)
    },
    deltas: { saves_24h: saves24h, repins_24h: repins24h, shares_24h: shares24h, reactions_24h: reactions24h },
    reactions_breakdown: meta.reactions || {},
    trajectory
  };
}
