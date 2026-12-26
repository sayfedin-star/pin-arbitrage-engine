/**
 * src/modules/creators/quick-peek-track.mjs
 *
 * Role-Safe Atomic `+ Track` / Unenroll for `POST /api/creators/tracked-pins/bulk`
 * (`mode: 'quick_peek_pin'`).
 *
 * Hard invariants:
 * - Requires active workspace business competitor (`fci.is_active = TRUE` or active creator watchlist).
 * - Rejects Personal Accounts (`HTTP 422 PERSONAL_ACCOUNT_NOT_ELIGIBLE`).
 * - Verifies pin ownership (`pinner` / `native_creator` / `creator` / board / verified independent domain).
 * - Atomically upserts `universal_master_pins` + initial `pins_daily_metrics` + `workspace_creator_tracked_pins`
 *   with `enrollment_source = 'manual_filter'` (matching `chk_wctp_enrollment_source`).
 * - `0` writes to `workspace_watchlist`!
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonObject } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { fetchPinsBatchFromPidgets } from '../../core/pinterest/index.mjs';
import {
  decodeHtmlEntities,
  decodeStoryPinCreatedAt,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  extractDomainOfficialUser,
  isSharedMultiTenantHost,
  resolveCreatorVerifiedDomains
} from '../../domain/verified-domain-ownership.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  clampPgBigInt,
  clampPgInt4,
  clampPgVarchar,
  isValidNumericPinId,
  toSafePgIsoTimestamp
} from '../../domain/pg-payload-guards.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import {
  extractCanonicalDomainOfficialUsername,
  buildGuardedQuickPeekMetadataOnConflictSql
} from '../pins/repository-upsert-meta-sql.mjs';
import { removeCreatorTrackedPins } from './tracked-pins-repo.mjs';
import { buildWctpOnConflictUpsertSql, mapEnrollmentBadge } from './tracked-pins-repo-sql.mjs';

function makeErr(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  return err;
}

function boardUrlBelongsToCreator(boardUrl, creatorHandle) {
  const raw = toSafePrimitiveString(boardUrl).trim();
  if (!raw || !creatorHandle) return false;
  try {
    const pathname = /^https?:\/\//i.test(raw) ? new URL(raw).pathname : raw;
    const firstSeg = pathname.split('/').filter(Boolean)[0] || '';
    return normalizePinterestUsername(firstSeg) === creatorHandle;
  } catch (_) {
    return false;
  }
}

function verifyPinBelongsToCreator(pinObj, { creatorHandle, creatorBoardIds, verifiedDomainSet }) {
  if (!pinObj || typeof pinObj !== 'object' || !creatorHandle) return false;
  const meta = parseJsonObject(pinObj.metadata, { fallback: {} });
  const pinDomain = normalizeExternalDomain(
    toSafePrimitiveString(pinObj.clean_domain || pinObj.domain || pinObj.destination_url || pinObj.link)
  );
  const isIndependentDomain = Boolean(pinDomain && !isSharedMultiTenantHost(pinDomain));
  const official = isIndependentDomain ? extractDomainOfficialUser({ ...pinObj, metadata: meta }) : null;
  const handleCandidates = [
    pinObj.creator_username,
    pinObj.pinner_username,
    pinObj.origin_creator_username,
    pinObj.pinner?.username,
    pinObj.native_creator?.username,
    pinObj.origin_pinner?.username,
    meta?.pinner?.username,
    meta?.native_creator?.username,
    meta?.origin_pinner?.username,
    ...(official?.username ? [official.username] : [])
  ];
  for (const h of handleCandidates) {
    if (normalizePinterestUsername(h) === creatorHandle) return true;
  }
  const pinBoardId = toSafePrimitiveString(pinObj.board_id || pinObj.board?.id).trim();
  if (pinBoardId && creatorBoardIds.has(pinBoardId)) return true;
  if (boardUrlBelongsToCreator(pinObj.board_url || pinObj.board?.url, creatorHandle)) return true;

  if (isIndependentDomain && verifiedDomainSet.has(pinDomain)) {
    return true;
  }
  return false;
}

/**
 * Enrolls or unenrolls a single Quick Peek 50 pin for an enrolled workspace business creator.
 */
export async function handleQuickPeekPinTrack(
  sql,
  {
    workspaceId = 1,
    competitorId,
    pinId,
    action = 'enroll',
    sourceFolderId = null,
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets
  } = {}
) {
  if (typeof sql !== 'function') throw makeErr(503, 'DB_UNAVAILABLE', 'Database client is required.');
  const wid = parseStrictPositiveInt(workspaceId) ?? 1;
  const cid = parseStrictPositiveInt(competitorId);
  if (!cid) throw makeErr(400, 'BAD_REQUEST', 'Valid competitor_id is required.');

  const cleanPinId = toSafePrimitiveString(pinId).trim();
  if (!isValidNumericPinId(cleanPinId)) {
    throw makeErr(400, 'BAD_REQUEST', 'Valid numeric pin_id (10-30 digits) is required.');
  }

  const cleanAction = toSafePrimitiveString(action || 'enroll').trim().toLowerCase();
  if (cleanAction !== 'enroll' && cleanAction !== 'unenroll') {
    throw makeErr(400, 'BAD_REQUEST', 'action must be "enroll" or "unenroll".');
  }

  const folderId = parseStrictPositiveInt(sourceFolderId);

  const profRows = await sql`
    SELECT
      cp.id, cp.username, cp.website_url, cp.profile_status, cp.deleted_at, cp.metadata,
      (
        EXISTS (
          SELECT 1 FROM folder_competitor_items fci
          WHERE fci.workspace_id = ${wid} AND fci.competitor_id = cp.id AND fci.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
        )
      ) AS is_active_in_ws
    FROM public.competitor_profiles cp
    WHERE cp.id = ${cid}::integer
      AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
    LIMIT 1;
  `;
  const profile = Array.isArray(profRows) ? (profRows[0] || null) : null;
  if (!profile || profile.is_active_in_ws === false) {
    throw makeErr(404, 'NOT_FOUND', 'Creator not found or inactive in current workspace.');
  }

  const creatorHandle = normalizePinterestUsername(profile.username);
  const profMeta = parseJsonObject(profile.metadata, { fallback: {} });
  const colStatus = String(profile.profile_status || '').trim().toLowerCase();
  let isPersonalAccount = colStatus === 'personal';
  if (!isPersonalAccount && creatorHandle) {
    try {
      const nbRows = await sql`
        SELECT payload
        FROM trends_cache
        WHERE cache_kind = 'creator_non_business'
          AND country = 'GL'
          AND filter_key = ${creatorHandle}
          AND expires_at > NOW()
        LIMIT 1;
      `;
      const nbPayload = nbRows?.[0] ? parseJsonObject(nbRows[0].payload, { fallback: null }) : null;
      if (nbPayload && (nbPayload.is_personal_account === true || nbPayload.classification === 'personal')) {
        isPersonalAccount = true;
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
    }
  }
  if (isPersonalAccount) {
    throw makeErr(422, 'PERSONAL_ACCOUNT_NOT_ELIGIBLE', 'Personal accounts cannot enroll pins into daily tracking.');
  }

  if (cleanAction === 'unenroll') {
    const rem = await removeCreatorTrackedPins(sql, {
      workspaceId: wid,
      competitorId: cid,
      pinIds: [cleanPinId]
    });
    return {
      mode: 'quick_peek_pin',
      competitor_id: cid,
      action: 'unenroll',
      pin_id: cleanPinId,
      enrolled_count: 0,
      removed_count: Number(rem?.removed_count || 0),
      is_tracked_daily: false,
      enrollment_source: null,
      enrollment_badge: null
    };
  }

  // Enroll: gather creator boards, verified independent domains, and any existing UMP row
  const [boardRows, ownersCacheRows, existingRows] = await Promise.all([
    sql`SELECT board_id FROM competitor_boards WHERE competitor_id = ${cid}::integer;`.catch((e) => { if (isFatalPgSqlError(e)) throw e; return []; }),
    sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(wid)} AND expires_at > NOW()
      LIMIT 1;
    `.catch((e) => { if (isFatalPgSqlError(e)) throw e; return []; }),
    sql`
      SELECT
        ump.pin_id, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
        ump.board_id, ump.board_url, ump.clean_domain, ump.domain, ump.destination_url, ump.metadata,
        EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.competitor_id = ${cid}::integer AND cbp.pin_id = ump.pin_id) AS in_board_pins
      FROM public.universal_master_pins ump
      WHERE ump.pin_id = ${cleanPinId}
      LIMIT 1;
    `
  ]);

  const creatorBoardIds = new Set(
    (Array.isArray(boardRows) ? boardRows : []).map((b) => toSafePrimitiveString(b?.board_id).trim()).filter(Boolean)
  );
  const ownersCache = ownersCacheRows?.[0] ? parseJsonObject(ownersCacheRows[0].payload, { fallback: null }) : null;
  const cachedDomains = Array.isArray(ownersCache?.by_creator?.[creatorHandle]) ? ownersCache.by_creator[creatorHandle] : [];
  const verifiedInfo = resolveCreatorVerifiedDomains({
    username: creatorHandle,
    websiteUrl: profile.website_url || '',
    domainVerified: profMeta.domain_verified === true,
    isVerifiedMerchant: Boolean(profMeta.is_verified_merchant),
    pinClaimedDomains: cachedDomains
  });
  const verifiedDomainSet = new Set(verifiedInfo.verifiedDomains);
  const verifyCtx = { creatorHandle, creatorBoardIds, verifiedDomainSet };

  const existingRow = Array.isArray(existingRows) ? (existingRows[0] || null) : null;
  const existingVerified = Boolean(
    existingRow && (existingRow.in_board_pins === true || verifyPinBelongsToCreator(existingRow, verifyCtx))
  );

  let livePin = null;
  if (!existingVerified) {
    if (typeof fetchPinsBatchFromPidgetsFn !== 'function') {
      throw makeErr(502, 'PIN_FETCH_FAILED', 'Unable to verify pin from Pinterest.');
    }
    const batchMap = await fetchPinsBatchFromPidgetsFn([cleanPinId]);
    livePin = batchMap instanceof Map ? batchMap.get(cleanPinId) : null;
    if (!livePin || livePin.is_missing) {
      throw makeErr(404, 'PIN_NOT_FOUND', `Pin ${cleanPinId} was not found on Pinterest.`);
    }
    if (livePin.is_transient_error) {
      const err = makeErr(livePin.rate_limited ? 429 : 502, livePin.rate_limited ? 'PINTEREST_RATE_LIMITED' : 'PIN_FETCH_FAILED', 'Unable to fetch pin details from Pinterest.');
      if (livePin.rate_limited) {
        err.host = 'pidgets';
        const ra = Number(livePin.retryAfter ?? livePin.retry_after ?? batchMap?.retryAfter ?? batchMap?.retry_after);
        if (Number.isFinite(ra) && ra > 0) err.retryAfter = Math.max(1, Math.ceil(ra));
      }
      throw err;
    }
    if (!verifyPinBelongsToCreator(livePin, verifyCtx)) {
      throw makeErr(403, 'PIN_CREATOR_MISMATCH', `Pin ${cleanPinId} does not belong to @${creatorHandle}.`);
    }
  }

  const wctpRows = await runInTx(sql, async (tx) => {
    if (livePin) {
      const destUrl = sanitizeDestinationUrl(toSafePrimitiveString(livePin.destination_url || livePin.link)) || '';
      const rawCleanDom = normalizeExternalDomain(toSafePrimitiveString(livePin.domain || destUrl)) || null;
      const cleanDom = rawCleanDom ? (clampPgVarchar(rawCleanDom, 256, { trim: true }) || null) : null;
      const isLinkless = !cleanDom && !destUrl;
      const imageUrl = sanitizeHttpUrl(toSafePrimitiveString(livePin.image_url)) || '';
      const storyPinId = toSafePrimitiveString(livePin.story_pin_id).trim() || null;
      const createdAt = toSafePgIsoTimestamp(livePin.created_at_pinterest)
        ?? toSafePgIsoTimestamp(livePin.created_at)
        ?? (storyPinId ? toSafePgIsoTimestamp(decodeStoryPinCreatedAt(storyPinId)) : null);
      const rawLiveSaves = livePin.save_count ?? livePin.saves;
      const savesSuppressed = livePin.has_explicit_saves === false || (livePin.is_hydrated === false && Number(rawLiveSaves) === 0);
      const saveCount = savesSuppressed ? null : clampPgBigInt(rawLiveSaves, { fallback: null, min: 0 });
      const repinCount = livePin.has_explicit_repins === false ? null : clampPgBigInt(livePin.repin_count ?? livePin.repins, { fallback: null, min: 0 });
      const commentCount = clampPgInt4(livePin.comment_count, { fallback: null, min: 0 });
      const doneCount = clampPgBigInt(livePin.done_count, { fallback: null, min: 0 });
      const isHydrated = saveCount !== null;
      const pinnerUser = normalizePinterestUsername(livePin.pinner?.username || livePin.creator_username) || creatorHandle;
      const nativeUser = normalizePinterestUsername(livePin.native_creator?.username) || null;
      const safeCreatorUser = clampPgVarchar(nativeUser || pinnerUser || creatorHandle, 128, { trim: true });
      const safePinnerUser = clampPgVarchar(pinnerUser || creatorHandle, 128, { trim: true });
      const safeOriginUser = nativeUser ? (clampPgVarchar(nativeUser, 128, { trim: true }) || null) : null;
      const safeOfficialUser = extractCanonicalDomainOfficialUsername(livePin.domain_official_user);
      const safeBoardId = clampPgVarchar(toSafePrimitiveString(livePin.board?.id ?? livePin.board_id), 64, { trim: true }) || null;
      const safeDominantColor = clampPgVarchar(toSafePrimitiveString(livePin.dominant_color), 32, { trim: true }) || '#888888';
      const metaObj = {
        ...(storyPinId ? { story_pin_id: storyPinId } : {}),
        ...(doneCount !== null ? { done_count: doneCount } : {}),
        ...(livePin.pinner ? { pinner: livePin.pinner } : {}),
        ...(livePin.native_creator ? { native_creator: livePin.native_creator } : {}),
        ...(livePin.domain_official_user ? { domain_official_user: livePin.domain_official_user } : {})
      };
      const guardedMetaSql = buildGuardedQuickPeekMetadataOnConflictSql(tx);

      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, creator_username, pinner_username, origin_creator_username,
          board_id, board_name, board_url,
          title, description, domain, clean_domain, destination_url, is_linkless,
          image_url, dominant_color, created_at_pinterest,
          first_discovered_pillar, save_count, repin_count, comment_count,
          is_hydrated, metadata, last_scraped_at, updated_at, domain_official_username
        ) VALUES (
          ${cleanPinId}, ${safeCreatorUser}, ${safePinnerUser}, ${safeOriginUser},
          ${safeBoardId}, ${decodeHtmlEntities(toSafePrimitiveString(livePin.board?.name)).trim()},
          ${sanitizeHttpUrl(toSafePrimitiveString(livePin.board?.url), { allowRelative: true }) || null},
          ${decodeHtmlEntities(toSafePrimitiveString(livePin.title)).trim()},
          ${decodeHtmlEntities(toSafePrimitiveString(livePin.description)).trim()},
          ${cleanDom || ''}, ${cleanDom}, ${destUrl}, ${isLinkless},
          ${imageUrl}, ${safeDominantColor}, ${createdAt}::timestamptz,
          'creator', ${saveCount}::bigint, ${repinCount}::bigint, ${commentCount}::int,
          ${isHydrated}, ${jsonbParam(tx, metaObj)}, NOW(), NOW(), ${safeOfficialUser}
        )
        ON CONFLICT (pin_id) DO UPDATE SET
          creator_username = COALESCE(NULLIF(public.universal_master_pins.creator_username, ''), EXCLUDED.creator_username),
          pinner_username = COALESCE(NULLIF(public.universal_master_pins.pinner_username, ''), EXCLUDED.pinner_username),
          origin_creator_username = COALESCE(public.universal_master_pins.origin_creator_username, EXCLUDED.origin_creator_username),
          domain_official_username = COALESCE(NULLIF(EXCLUDED.domain_official_username, ''), public.universal_master_pins.domain_official_username),
          title = COALESCE(NULLIF(public.universal_master_pins.title, ''), EXCLUDED.title),
          image_url = COALESCE(NULLIF(public.universal_master_pins.image_url, ''), EXCLUDED.image_url),
          destination_url = COALESCE(NULLIF(public.universal_master_pins.destination_url, ''), EXCLUDED.destination_url),
          created_at_pinterest = COALESCE(public.universal_master_pins.created_at_pinterest, EXCLUDED.created_at_pinterest),
          save_count = COALESCE(EXCLUDED.save_count, public.universal_master_pins.save_count),
          repin_count = COALESCE(EXCLUDED.repin_count, public.universal_master_pins.repin_count),
          comment_count = COALESCE(EXCLUDED.comment_count, public.universal_master_pins.comment_count),
          is_hydrated = (
            (COALESCE(public.universal_master_pins.is_hydrated, FALSE) AND public.universal_master_pins.save_count IS NOT NULL)
            OR (COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL)
          ),
          metadata = ${guardedMetaSql},
          last_scraped_at = NOW(),
          updated_at = NOW()
        WHERE (
          (NULLIF(public.universal_master_pins.creator_username, '') IS NULL AND NULLIF(EXCLUDED.creator_username, '') IS NOT NULL)
          OR (NULLIF(public.universal_master_pins.pinner_username, '') IS NULL AND NULLIF(EXCLUDED.pinner_username, '') IS NOT NULL)
          OR (public.universal_master_pins.origin_creator_username IS NULL AND EXCLUDED.origin_creator_username IS NOT NULL)
          OR (NULLIF(EXCLUDED.domain_official_username, '') IS NOT NULL AND EXCLUDED.domain_official_username IS DISTINCT FROM public.universal_master_pins.domain_official_username)
          OR (NULLIF(public.universal_master_pins.title, '') IS NULL AND NULLIF(EXCLUDED.title, '') IS NOT NULL)
          OR (NULLIF(public.universal_master_pins.image_url, '') IS NULL AND NULLIF(EXCLUDED.image_url, '') IS NOT NULL)
          OR (NULLIF(public.universal_master_pins.destination_url, '') IS NULL AND NULLIF(EXCLUDED.destination_url, '') IS NOT NULL)
          OR (public.universal_master_pins.created_at_pinterest IS NULL AND EXCLUDED.created_at_pinterest IS NOT NULL)
          OR (EXCLUDED.save_count IS NOT NULL AND EXCLUDED.save_count IS DISTINCT FROM public.universal_master_pins.save_count)
          OR (EXCLUDED.repin_count IS NOT NULL AND EXCLUDED.repin_count IS DISTINCT FROM public.universal_master_pins.repin_count)
          OR (EXCLUDED.comment_count IS NOT NULL AND EXCLUDED.comment_count IS DISTINCT FROM public.universal_master_pins.comment_count)
          OR (COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL AND COALESCE(public.universal_master_pins.is_hydrated, FALSE) = FALSE)
          OR (EXCLUDED.metadata <> '{}'::jsonb AND (COALESCE(public.universal_master_pins.metadata, '{}'::jsonb) || EXCLUDED.metadata) IS DISTINCT FROM public.universal_master_pins.metadata)
          OR public.universal_master_pins.last_scraped_at IS NULL
          OR public.universal_master_pins.last_scraped_at <= NOW() - INTERVAL '15 minutes'
        );
      `;

      await tx`
        INSERT INTO public.pins_daily_metrics (
          pin_id, recorded_date, is_hydrated, save_count, repin_count, comment_count, updated_at
        ) VALUES (
          ${cleanPinId}, (NOW() AT TIME ZONE 'UTC')::date, ${isHydrated},
          ${saveCount}::bigint, ${repinCount}::bigint, ${commentCount}::int, NOW()
        )
        ON CONFLICT (pin_id, recorded_date) DO UPDATE SET
          is_hydrated = (
            (COALESCE(public.pins_daily_metrics.is_hydrated, FALSE) AND public.pins_daily_metrics.save_count IS NOT NULL)
            OR (COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL)
          ),
          save_count = COALESCE(EXCLUDED.save_count, public.pins_daily_metrics.save_count),
          repin_count = COALESCE(EXCLUDED.repin_count, public.pins_daily_metrics.repin_count),
          comment_count = COALESCE(EXCLUDED.comment_count, public.pins_daily_metrics.comment_count),
          updated_at = NOW();
      `;
    }

    return await tx`
      INSERT INTO public.workspace_creator_tracked_pins (
        workspace_id, competitor_id, pin_id, enrollment_source,
        source_folder_id, is_active, enrolled_at, updated_at
      ) VALUES (
        ${wid}::integer, ${cid}::integer, ${cleanPinId},
        'manual_filter'::varchar(24), ${folderId}::integer, TRUE, NOW(), NOW()
      )
      ${buildWctpOnConflictUpsertSql(tx, { mode: 'manual' })}
      RETURNING pin_id;
    `;
  });

  const enrolledPinIds = Array.isArray(wctpRows)
    ? wctpRows.map((r) => String(r?.pin_id || '')).filter(Boolean)
    : [];

  return {
    mode: 'quick_peek_pin',
    competitor_id: cid,
    enrolled_count: enrolledPinIds.length,
    pin_id: cleanPinId,
    pin_ids: enrolledPinIds,
    in_workspace_db: true,
    is_tracked_daily: true,
    enrollment_source: 'manual_filter',
    enrollment_badge: mapEnrollmentBadge('manual_filter')
  };
}
