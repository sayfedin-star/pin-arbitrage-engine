/**
 * src/modules/creators/quick-peek-metadata.mjs
 *
 * Role classification (`business | personal | removed_404 | dead_shell`),
 * 30-day `trends_cache` (`creator_non_business`, `country = 'GL'`) caching,
 * creator preview header payload, and Quick Peek 50 pin DB/tracked annotation.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { fetchUserResource } from '../../core/pinterest/index.mjs';
import {
  decodeHtmlEntities,
  decodeStoryPinCreatedAt,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { resolveCreatorVerifiedDomains } from '../../domain/verified-domain-ownership.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { checkPinterestCircuitBreaker } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { queryWorkspaceOwnedPinIds } from '../workspaces/ownership-sql.mjs';
import { classifyFetchedCreatorProfile } from '../fanout/creator-metrics-due-sql.mjs';

const PIN_ID_RE = /^[0-9]{10,30}$/;

function parseMetaObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

async function cacheNonBusinessCreator30d(sql, handle, payloadObj) {
  if (typeof sql !== 'function' || !handle) return;
  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        'creator_non_business',
        'GL',
        ${handle},
        ${jsonbParam(sql, payloadObj)},
        NOW() + INTERVAL '30 days',
        NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW();
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
  }
}

/**
 * Resolves account classification (`business | personal | removed_404 | dead_shell`),
 * role permissions (`can_track_creator`, `can_track_pins`), and unified `creator` summary.
 */
export async function resolveQuickPeekCreatorMetadata(sql, {
  admission,
  widgetUser = null,
  probePublicHeader = false,
  fetchUserResourceFn = fetchUserResource,
  onWwwRateLimit = null,
  env = null
} = {}) {
  const handle = normalizePinterestUsername(admission?.username || widgetUser?.username);
  let profileRow = admission?.profileRow || null;
  let nonBizCache = null;

  if (!admission?.is_enrolled_competitor && typeof sql === 'function' && handle) {
    try {
      const [gProfRows, nbRows] = await Promise.all([
        sql`SELECT * FROM competitor_profiles WHERE LOWER(username) = ${handle} LIMIT 1;`,
        sql`
          SELECT payload
          FROM trends_cache
          WHERE cache_kind = 'creator_non_business'
            AND country = 'GL'
            AND filter_key = ${handle}
            AND expires_at > NOW()
          LIMIT 1;
        `
      ]);
      if (Array.isArray(gProfRows) && gProfRows[0]) profileRow = gProfRows[0];
      if (Array.isArray(nbRows) && nbRows[0]) nonBizCache = parseMetaObject(nbRows[0].payload);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
    }
  }

  let probedHeader = null;
  if (!admission?.is_enrolled_competitor && !profileRow && !nonBizCache && probePublicHeader && typeof fetchUserResourceFn === 'function') {
    try {
      const cb = await checkPinterestCircuitBreaker(env || {}, 'www');
      if (!cb?.active) {
        const res = await fetchUserResourceFn(handle, '', { timeoutMs: 4000 });
        if (res?.rate_limited === true || res?.status === 429 || res?.status === 403) {
          if (typeof onWwwRateLimit === 'function') await onWwwRateLimit(res);
        } else {
          const mergedRes = (res?.ok === true && widgetUser)
            ? {
                ...res,
                total_pins: Math.max(Number(res.total_pins ?? res.pin_count ?? 0), Number(widgetUser?.pin_count ?? 0)),
                follower_count: Math.max(Number(res.follower_count ?? 0), Number(widgetUser?.follower_count ?? 0))
              }
            : res;
          const classified = classifyFetchedCreatorProfile(mergedRes, handle);
          if (classified.classification === 'not_found') {
            nonBizCache = {
              handle,
              classification: 'not_found',
              is_personal_account: false,
              http_status: classified.httpStatus || 404,
              cached_at: new Date().toISOString()
            };
            await cacheNonBusinessCreator30d(sql, handle, nonBizCache);
          } else if (res?.ok === true) {
            probedHeader = res;
            if (classified.classification === 'personal' || classified.classification === 'dead_shell') {
              const isPersonal = classified.classification === 'personal';
              nonBizCache = {
                handle,
                classification: classified.classification,
                is_personal_account: isPersonal,
                display_name: decodeHtmlEntities(toSafePrimitiveString(res.display_name || res.full_name || handle)),
                avatar_url: sanitizeHttpUrl(toSafePrimitiveString(res.avatar_url || res.image_small_url || '')) || null,
                website_url: sanitizeDestinationUrl(toSafePrimitiveString(res.website_url || '')) || null,
                domain_verified: res.domain_verified === true,
                is_verified_merchant: Boolean(res.is_verified_merchant),
                follower_count: Number(classified.payload?.follower_count ?? 0),
                total_pins: Number(classified.payload?.total_pins ?? 0),
                total_boards: Number(classified.payload?.total_boards ?? 0),
                cached_at: new Date().toISOString()
              };
              await cacheNonBusinessCreator30d(sql, handle, nonBizCache);
            }
          }
        }
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      // Optional header probe degrades gracefully to widget summary
    }
  }

  const profMeta = parseMetaObject(profileRow?.metadata);
  const colStatus = String(profileRow?.profile_status || '').trim().toLowerCase();
  const isRemoved404 = Boolean(
    colStatus === 'removed_404' ||
    profileRow?.activity_status === 'removed_404' ||
    ['removed_404', 'not_found', 'gone'].includes(String(profMeta.profile_status || '').toLowerCase()) ||
    nonBizCache?.classification === 'not_found'
  );
  const isDeadShell = !isRemoved404 && nonBizCache?.classification === 'dead_shell';
  const isPersonalAccount = Boolean(
    !isRemoved404 && (
      colStatus === 'personal' ||
      profMeta.is_personal_account === true ||
      String(profMeta.account_classification || '').toLowerCase() === 'personal' ||
      nonBizCache?.is_personal_account === true ||
      nonBizCache?.classification === 'personal'
    )
  );
  const accountClassification = isRemoved404
    ? 'removed_404'
    : (isPersonalAccount ? 'personal' : (isDeadShell ? 'dead_shell' : 'business'));

  const isTrackedInWorkspace = Boolean(admission?.is_tracked_in_workspace);
  const isEnrolledCompetitor = Boolean(admission?.is_enrolled_competitor && admission?.competitor_id);
  const rawWebsite = toSafePrimitiveString(profileRow?.website_url || probedHeader?.website_url || nonBizCache?.website_url || widgetUser?.website_url || '');
  const safeWebsiteUrl = sanitizeDestinationUrl(rawWebsite) || null;
  const claimedByCreator = Array.isArray(admission?.wsDomainOwnersPayload?.by_creator?.[handle])
    ? admission.wsDomainOwnersPayload.by_creator[handle]
    : [];
  const verifiedInfo = resolveCreatorVerifiedDomains({
    username: handle,
    websiteUrl: safeWebsiteUrl || '',
    domainVerified: profMeta.domain_verified === true || probedHeader?.domain_verified === true || nonBizCache?.domain_verified === true,
    isVerifiedMerchant: Boolean(profMeta.is_verified_merchant || probedHeader?.is_verified_merchant || nonBizCache?.is_verified_merchant),
    pinClaimedDomains: claimedByCreator,
    metadataClaimedDomains: Array.isArray(profMeta.claimed_domains) ? profMeta.claimed_domains : []
  });

  const safeCreator = {
    username: handle,
    display_name: decodeHtmlEntities(toSafePrimitiveString(
      profileRow?.display_name || probedHeader?.display_name || nonBizCache?.display_name || widgetUser?.full_name || handle
    )),
    avatar_url: sanitizeHttpUrl(toSafePrimitiveString(
      profileRow?.avatar_url || probedHeader?.avatar_url || nonBizCache?.avatar_url || widgetUser?.image_small_url || ''
    )) || null,
    bio: decodeHtmlEntities(toSafePrimitiveString(profileRow?.bio || probedHeader?.bio || widgetUser?.about || '')),
    website_url: safeWebsiteUrl,
    bio_domain: verifiedInfo.bioDomain,
    verified_domain: verifiedInfo.verifiedDomains.length > 0,
    is_verified_merchant: verifiedInfo.isVerifiedMerchant,
    is_personal_account: isPersonalAccount,
    follower_count: Number(profileRow?.follower_count ?? probedHeader?.follower_count ?? nonBizCache?.follower_count ?? widgetUser?.follower_count ?? 0) || 0,
    total_pins: Number(profileRow?.total_pins ?? probedHeader?.total_pins ?? nonBizCache?.total_pins ?? widgetUser?.pin_count ?? 0) || 0,
    total_boards: Number(profileRow?.total_boards ?? probedHeader?.total_boards ?? nonBizCache?.total_boards ?? 0) || 0,
    monthly_reach: isPersonalAccount ? null : (profileRow?.monthly_reach != null ? Number(profileRow.monthly_reach) : ((probedHeader?.monthly_reach ?? probedHeader?.total_audience) != null ? Number(probedHeader.monthly_reach ?? probedHeader.total_audience) : null)),
    profile_views: isPersonalAccount ? null : (profileRow?.profile_views != null ? Number(profileRow.profile_views) : ((probedHeader?.profile_views ?? probedHeader?.monthly_views) != null ? Number(probedHeader.profile_views ?? probedHeader.monthly_views) : null))
  };

  return {
    username: handle,
    competitor_id: isEnrolledCompetitor ? Number(admission.competitor_id) : null,
    is_tracked_in_workspace: isTrackedInWorkspace,
    is_enrolled_competitor: isEnrolledCompetitor,
    preview_only: !isEnrolledCompetitor,
    is_personal_account: isPersonalAccount,
    account_classification: accountClassification,
    can_track_creator: Boolean(!isTrackedInWorkspace && !isPersonalAccount && accountClassification === 'business'),
    can_track_pins: Boolean(isEnrolledCompetitor && !isPersonalAccount),
    creator: safeCreator
  };
}

/**
 * Slices Quick Peek pins to `limit` (`1..50`), tags `in_workspace_db`, merges DB `created_at_pinterest`
 * fallback (strictly after RSS `<pubDate>` and 64-bit story clock), and tags `is_tracked_daily` + `enrollment_source`.
 */
export async function annotateQuickPeekPins(sql, rawPins, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  competitorId = null,
  limit = 50
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const safeLim = Math.max(1, Math.min(50, Math.floor(Number(limit) || 50)));
  const sliced = (Array.isArray(rawPins) ? rawPins : []).slice(0, safeLim);
  const safeList = sanitizeWireMetadata(sliced, { parseJson: false });
  const candidateIds = safeList.map((p) => String(p?.id ?? p?.pin_id ?? '').trim()).filter((id) => PIN_ID_RE.test(id));
  if (candidateIds.length === 0) return [];

  const ownedPinIds = typeof sql === 'function'
    ? await queryWorkspaceOwnedPinIds(sql, candidateIds, wid)
    : new Set();

  const dbDateMap = new Map();
  const trackedMap = new Map();
  const cid = Number.isInteger(Number(competitorId)) && Number(competitorId) > 0 ? Number(competitorId) : null;

  if (typeof sql === 'function') {
    const needDateIds = safeList
      .filter((p) => !p?.created_at && !p?.created_at_pinterest)
      .map((p) => String(p?.id ?? p?.pin_id ?? '').trim())
      .filter((id) => PIN_ID_RE.test(id));

    try {
      const [dateRows, trackedRows] = await Promise.all([
        needDateIds.length > 0
          ? sql`SELECT pin_id, created_at_pinterest FROM universal_master_pins WHERE pin_id = ANY(${needDateIds}::text[]) AND created_at_pinterest IS NOT NULL;`
          : Promise.resolve([]),
        cid
          ? sql`
              SELECT pin_id, enrollment_source
              FROM workspace_creator_tracked_pins
              WHERE workspace_id = ${wid}
                AND competitor_id = ${cid}
                AND pin_id = ANY(${candidateIds}::text[])
                AND is_active = TRUE;
            `
          : Promise.resolve([])
      ]);
      for (const r of (Array.isArray(dateRows) ? dateRows : [])) {
        if (r?.pin_id && r?.created_at_pinterest) {
          const d = new Date(r.created_at_pinterest);
          if (Number.isFinite(d.getTime())) dbDateMap.set(String(r.pin_id), d.toISOString());
        }
      }
      for (const r of (Array.isArray(trackedRows) ? trackedRows : [])) {
        if (r?.pin_id) trackedMap.set(String(r.pin_id), String(r.enrollment_source || 'manual_filter'));
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
    }
  }

  return safeList.map((p) => {
    if (!p || typeof p !== 'object') return p;
    const pid = String(p.pin_id ?? p.id ?? '').trim();
    const storyId = p.story_pin_id || null;
    const resolvedCreatedAt = p.created_at || p.created_at_pinterest || (storyId ? decodeStoryPinCreatedAt(storyId) : null) || dbDateMap.get(pid) || null;
    const enrollmentSource = trackedMap.get(pid) || null;
    return {
      ...p,
      pin_id: pid,
      created_at: resolvedCreatedAt,
      created_at_pinterest: resolvedCreatedAt,
      in_workspace_db: pid ? ownedPinIds.has(pid) : false,
      is_tracked_daily: enrollmentSource !== null,
      enrollment_source: enrollmentSource
    };
  });
}
