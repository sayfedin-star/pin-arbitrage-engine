/**
 * src/modules/newborn/launchpad-accounts.mjs
 *
 * On-demand Zero-Cookie Account Reach & Impressions fetcher (`< 500 LOC`).
 * Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins` + `ingestPinsBatch`.
 */

import { Semaphore, sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { invalidateWorkspaceEdgeCache, isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { normalizeCandidateForMasterIngest } from '../keywords/campaign-enrollment.mjs';
import { getNewbornSettings } from './settings.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { mergeCandidatePinRecords, formatPinterestBoardUrl } from './surface-normalizers.mjs';
import { sanitizeNewbornOptionalUrl } from './surface-normalizers-helpers.mjs';
import { hydratePinZeroCookie, hydrateUserZeroCookie } from './surface-hydrators.mjs';
import { classifyPinProvenance, scoreNewbornCandidate } from './intelligence.mjs';

/**
 * Runs Zero-Cookie `UserResource/get` (and `PinResource/get` if unhydrated) ONLY when explicitly
 * triggered by the operator, updating `universal_master_pins` via `ingestPinsBatch` and
 * `workspace_newborn_pins` (`golden_score`, `is_golden_pin`, `qualified`, `is_rookie_outlier`,
 * `outlier_ratio`, and creator metrics in `metadata`).
 */
export async function fetchNewbornCandidateAccounts(sql, pinIds, { routerOptions = {}, env = null, nowMs = Date.now(), workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to pull account reach.');
    err.status = 503;
    throw err;
  }
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;

  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(isValidPinId)
  )).slice(0, 50);

  if (cleanIds.length === 0) {
    return {
      ok: false,
      status: 400,
      fetched_count: 0,
      users_fetched: 0,
      results: [],
      message: 'Provide at least one valid numeric pin_id.'
    };
  }

  const rows = await sql`
    SELECT
      wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.golden_score,
      wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
      wnp.discovery_board_name, wnp.discovery_board_url, wnp.metadata,
      ump.title, ump.description, ump.image_url, ump.destination_url, ump.domain,
      ump.pinner_username, ump.origin_creator_username,
      ump.board_id, ump.board_name, ump.board_url,
      ump.created_at_pinterest, ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
      ump.reaction_count, ump.visual_annotations, ump.is_linkless, ump.is_repin,
      ump.upload_provenance, ump.creation_method AS raw_creation_method,
      ump.root_pin_id, ump.root_age_verified, ump.is_hydrated
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${wid}
      AND wnp.pin_id = ANY(${cleanIds}::text[])
    ORDER BY wnp.pin_id ASC;
  `;

  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      ok: false,
      status: 404,
      fetched_count: 0,
      users_fetched: 0,
      results: [],
      message: 'No matching Newborn candidates found.'
    };
  }

  const settings = await getNewbornSettings(sql, { workspaceId: wid });
  const fetchImpl = routerOptions.fetchImpl || (typeof env?.NEWBORN_FETCH_IMPL === 'function' ? env.NEWBORN_FETCH_IMPL : undefined);
  const router = new NewbornCookieRouter({
    rawCookie: '',
    ...routerOptions,
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const pinSem = new Semaphore(6);
  const rootPinCache = new Map();
  const workingRows = await Promise.all(
    rows.map((rawRow) => pinSem.run(async () => {
      const meta = rawRow.metadata && typeof rawRow.metadata === 'object' ? rawRow.metadata : {};
      const row = {
        ...rawRow,
        created_at_pinterest: rawRow.created_at_pinterest ? new Date(rawRow.created_at_pinterest).toISOString() : null,
        effective_creator_username: meta.effective_creator_username || rawRow.origin_creator_username || rawRow.pinner_username || null,
        effective_creator_followers: meta.effective_creator_followers ?? meta.pinner_followers ?? null,
        creator_monthly_reach: meta.creator_monthly_reach ?? null,
        creator_profile_views: meta.creator_profile_views ?? null,
        creator_pin_count: meta.creator_pin_count ?? meta.pinner_pin_count ?? null,
        pin_board_name: rawRow.board_name || null,
        pin_board_url: rawRow.board_url || null
      };
      const existingUsername = normalizePinterestUsername(
        row.effective_creator_username || row.origin_creator_username || row.pinner_username || ''
      );
      if (existingUsername && row.is_hydrated) {
        return { ...row, _resolved_username: existingUsername, _newly_hydrated: false };
      }
      const hyd = await hydratePinZeroCookie(String(row.pin_id), router, {
        rootPinCache,
        nowMs,
        resolveRootPin: Boolean(settings.qualification?.resolve_root_pin === true)
      });
      if (hyd.ok && hyd.pin) {
        const merged = mergeCandidatePinRecords(row, hyd.pin);
        const foundUser = normalizePinterestUsername(
          merged.effective_creator_username || merged.origin_creator_username || merged.pinner_username || existingUsername || ''
        );
        return { ...merged, _resolved_username: foundUser || null, _newly_hydrated: true };
      }
      return { ...row, _resolved_username: existingUsername || null, _newly_hydrated: false };
    }))
  );

  const uniqueUsernames = Array.from(new Set(workingRows.map((r) => r._resolved_username).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b));

  const userMap = new Map();
  const userSem = new Semaphore(4);
  await Promise.all(
    uniqueUsernames.map((uname) => userSem.run(async () => {
      const uRes = await hydrateUserZeroCookie(uname, router);
      if (uRes.ok && uRes.user) userMap.set(uname, uRes.user);
    }))
  );

  const results = [];
  const masterBatch = [];
  const wnpUpdates = [];

  for (const row of workingRows) {
    const uname = row._resolved_username;
    const u = uname ? userMap.get(uname) : null;
    const hydratedAnnotations = Array.isArray(row.visual_annotations) ? sanitizeWireAnnotations(row.visual_annotations) : [];
    const hydratedShareCount = row.share_count != null ? Math.round(Number(row.share_count)) : null;

    if (!u) {
      const rescored = row._newly_hydrated ? scoreNewbornCandidate(row, settings, { nowMs }) : row;
      const resolvedProv = row._newly_hydrated
        ? (rescored.upload_provenance || classifyPinProvenance(row)?.upload_provenance || row.upload_provenance || null)
        : (row.upload_provenance || null);

      if (row._newly_hydrated) {
        masterBatch.push(normalizeCandidateForMasterIngest({
          ...row,
          ...rescored,
          pin_id: String(row.pin_id),
          upload_provenance: resolvedProv,
          board_name: row.pin_board_name || row.board_name || null,
          board_url: formatPinterestBoardUrl(row.pin_board_url || row.board_url || '')
        }));
        wnpUpdates.push({
          pin_id: String(row.pin_id),
          is_rookie_outlier: Boolean(rescored.is_rookie_outlier),
          outlier_ratio: rescored.outlier_ratio != null ? Number(rescored.outlier_ratio) : null,
          golden_score: rescored.golden_score != null ? Number(rescored.golden_score) : null,
          is_golden_pin: Boolean(rescored.is_golden_pin),
          qualified: Boolean(rescored.qualified),
          metadata: sanitizeForJsonb({
            effective_creator_username: uname || row.effective_creator_username || null,
            effective_creator_followers: row.effective_creator_followers ?? null,
            creator_monthly_reach: row.creator_monthly_reach ?? null,
            creator_profile_views: row.creator_profile_views ?? null,
            creator_pin_count: row.creator_pin_count ?? null
          })
        });
      }

      results.push({
        pin_id: String(row.pin_id),
        username: uname || null,
        fetched: false,
        effective_creator_followers: row.effective_creator_followers ?? null,
        creator_monthly_reach: row.creator_monthly_reach ?? null,
        creator_profile_views: row.creator_profile_views ?? null,
        creator_pin_count: row.creator_pin_count ?? null,
        golden_score: rescored.golden_score ?? null,
        is_golden_pin: Boolean(rescored.is_golden_pin),
        qualified: Boolean(rescored.qualified),
        title: row.title ? decodeHtmlEntities(String(row.title)) : null,
        board_name: row.board_name ? decodeHtmlEntities(String(row.board_name)) : null,
        share_count: hydratedShareCount,
        raw_creation_method: row.raw_creation_method || null,
        upload_provenance: resolvedProv,
        is_repin: Boolean(row.is_repin),
        is_hydrated: Boolean(row.is_hydrated),
        visual_annotations: hydratedAnnotations
      });
      continue;
    }

    const enriched = {
      ...row,
      effective_creator_username: u.username || uname,
      effective_creator_followers: u.follower_count != null ? Math.round(Number(u.follower_count)) : (row.effective_creator_followers ?? null),
      creator_monthly_reach: u.monthly_reach != null ? Math.round(Number(u.monthly_reach)) : (row.creator_monthly_reach ?? null),
      creator_profile_views: u.profile_views != null ? Math.round(Number(u.profile_views)) : (row.creator_profile_views ?? null),
      creator_pin_count: u.pin_count != null ? Math.round(Number(u.pin_count)) : (row.creator_pin_count ?? null),
      pinner_pin_count: u.pin_count != null ? Math.round(Number(u.pin_count)) : (row.creator_pin_count ?? null)
    };
    const rescored = scoreNewbornCandidate(enriched, settings, { nowMs });
    const resolvedUploadProvenance = rescored.upload_provenance || enriched.upload_provenance || null;

    masterBatch.push(normalizeCandidateForMasterIngest({
      ...enriched,
      ...rescored,
      pin_id: String(row.pin_id),
      upload_provenance: resolvedUploadProvenance,
      board_name: enriched.pin_board_name || enriched.board_name || null,
      board_url: formatPinterestBoardUrl(enriched.pin_board_url || enriched.board_url || '')
    }));

    wnpUpdates.push({
      pin_id: String(row.pin_id),
      is_rookie_outlier: Boolean(rescored.is_rookie_outlier),
      outlier_ratio: rescored.outlier_ratio != null ? Number(rescored.outlier_ratio) : null,
      golden_score: rescored.golden_score != null ? Number(rescored.golden_score) : null,
      is_golden_pin: Boolean(rescored.is_golden_pin),
      qualified: Boolean(rescored.qualified),
      metadata: sanitizeForJsonb({
        effective_creator_username: enriched.effective_creator_username,
        effective_creator_followers: enriched.effective_creator_followers,
        creator_monthly_reach: enriched.creator_monthly_reach,
        creator_profile_views: enriched.creator_profile_views,
        creator_pin_count: enriched.creator_pin_count,
        pinner_pin_count: enriched.pinner_pin_count
      })
    });

    results.push({
      pin_id: String(row.pin_id),
      username: enriched.effective_creator_username,
      display_name: u.display_name ? decodeHtmlEntities(String(u.display_name)) : null,
      avatar_url: sanitizeNewbornOptionalUrl(u.avatar_url),
      website_url: sanitizeNewbornOptionalUrl(u.website_url),
      fetched: true,
      effective_creator_followers: enriched.effective_creator_followers,
      creator_monthly_reach: enriched.creator_monthly_reach,
      creator_profile_views: enriched.creator_profile_views,
      creator_pin_count: enriched.creator_pin_count,
      board_count: u.board_count ?? null,
      is_rookie_outlier: Boolean(rescored.is_rookie_outlier),
      outlier_ratio: rescored.outlier_ratio ?? null,
      golden_score: rescored.golden_score ?? null,
      is_golden_pin: Boolean(rescored.is_golden_pin),
      qualified: Boolean(rescored.qualified),
      title: enriched.title ? decodeHtmlEntities(String(enriched.title)) : null,
      board_name: enriched.board_name ? decodeHtmlEntities(String(enriched.board_name)) : null,
      share_count: hydratedShareCount,
      raw_creation_method: enriched.raw_creation_method || null,
      upload_provenance: resolvedUploadProvenance,
      is_repin: Boolean(enriched.is_repin),
      is_hydrated: Boolean(enriched.is_hydrated),
      visual_annotations: hydratedAnnotations
    });
  }

  if (wnpUpdates.length > 0) {
    wnpUpdates.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    await runInTx(sql, async (tx) => {
      if (masterBatch.length > 0) {
        await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });
      }
      await tx`
        UPDATE workspace_newborn_pins AS wnp
        SET
          is_rookie_outlier = u.is_rookie_outlier,
          outlier_ratio = COALESCE(u.outlier_ratio, wnp.outlier_ratio),
          golden_score = COALESCE(u.golden_score, wnp.golden_score),
          is_golden_pin = COALESCE(u.is_golden_pin, wnp.is_golden_pin),
          qualified = COALESCE(u.qualified, wnp.qualified),
          metadata = COALESCE(wnp.metadata, '{}'::jsonb) || jsonb_strip_nulls(COALESCE(u.metadata, '{}'::jsonb)),
          updated_at = NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, wnpUpdates)}) AS u(
          pin_id text,
          is_rookie_outlier boolean,
          outlier_ratio double precision,
          golden_score double precision,
          is_golden_pin boolean,
          qualified boolean,
          metadata jsonb
        )
        WHERE wnp.workspace_id = ${wid}
          AND wnp.pin_id = u.pin_id;
      `;
    });
  }

  await invalidateWorkspaceEdgeCache(wid, 'newborn');

  return {
    ok: true,
    fetched_count: results.filter((r) => r.fetched).length,
    users_fetched: userMap.size,
    results,
    router_telemetry: router.getRedactedTelemetry()
  };
}
