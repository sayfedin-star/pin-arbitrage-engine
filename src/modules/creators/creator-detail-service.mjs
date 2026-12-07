/**
 * src/modules/creators/creator-detail-service.mjs
 *
 * Layer 4 — Comprehensive Creator Profile Dossier & Ecosystem Telemetry.
 * Clean-slate: zero `account_type`, aligned to `idx_ump_creator_clean`,
 * universal `decodeHtmlEntities` before `sanitizeDestinationUrl`.
 */

import { PINTEREST_CEILING_VALUE } from '../../core/pinterest/index.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import {
  decodeOptionalUrl,
  computeBoardAgeDays,
  healMonotonicSnapshots,
  computeCreatorDetailSummary
} from './creator-detail-helpers.mjs';

const sanitizeCreatorUrl = (raw, { allowRelative = false } = {}) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative }) || null;

function sanitizeCreatorWebsiteUrl(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return null;
  return decodeOptionalUrl(trimmed);
}

function sanitizeCreatorMetaObj(raw) {
  const sanitized = sanitizeWireMetadata(raw ?? {}, { fallback: {} });
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
}

/**
 * Derives Pinterest's official domain-preview system handle (e.g. `spiceupbites.com` -> `preview_spiceupbites_com`).
 */
export function deriveBrandPreviewAlias(domain) {
  const clean = toSafePrimitiveString(domain).trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!clean || !clean.includes('.')) return '';
  return 'preview_' + clean.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Retrieve comprehensive details for a creator, including profile, historical snapshots,
 * deltas, strategy age, velocity, domain ecosystem, and boards.
 */
export async function getCompetitorDetail(sql, competitorIdOrUsername, {
  generateIfEmpty = false,
  username = '',
  workspaceId = null,
  workspace_id = null,
  hasFullSweep = undefined
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id);
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const isNumeric = typeof competitorIdOrUsername === 'number' || (typeof competitorIdOrUsername === 'string' && /^\d+$/.test(competitorIdOrUsername.trim()));
  let numericId = isNumeric ? parseInt(competitorIdOrUsername, 10) : NaN;
  if (!cleanUsername && !isNumeric) cleanUsername = normalizePinterestUsername(competitorIdOrUsername);

  let profile = null;
  if (!isNaN(numericId)) {
    const [pById] = wid !== null
      ? await sql`
          WITH target AS (SELECT * FROM competitor_profiles WHERE id = ${numericId} LIMIT 1)
          SELECT cp.*, ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} AS _ws_has_full_sweep FROM target cp;
        `
      : await sql`SELECT * FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    if (pById) {
      const ownedHandle = normalizePinterestUsername(pById.username);
      if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
        throw Object.assign(new Error('Competitor profile not found.'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
      }
      profile = pById;
      cleanUsername = ownedHandle;
    }
  } else if (cleanUsername) {
    const [pByUsername] = wid !== null
      ? await sql`
          WITH target AS (SELECT * FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1)
          SELECT cp.*, ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} AS _ws_has_full_sweep FROM target cp;
        `
      : await sql`SELECT * FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
    if (pByUsername) { profile = pByUsername; numericId = profile.id; }
  }
  if (!profile && generateIfEmpty && cleanUsername && isNaN(numericId)) {
    [profile] = await sql`
      INSERT INTO competitor_profiles (username, display_name, updated_at)
      VALUES (${cleanUsername}, ${cleanUsername}, NOW())
      ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
      RETURNING *;
    `;
  }

  if (!profile) {
    throw Object.assign(new Error('Competitor profile not found.'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
  }

  const effectiveFullSweep = typeof hasFullSweep === 'boolean'
    ? hasFullSweep
    : (wid !== null ? Boolean(profile._ws_has_full_sweep) : true);
  const { _ws_has_full_sweep: _dropFullSweep, ...cleanProfileRow } = profile;
  profile = cleanProfileRow;

  const compId = profile.id;
  const normUser = cleanUsername || normalizePinterestUsername(profile.username);

  const boardsPromise = !effectiveFullSweep
    ? Promise.resolve([])
    : (async () => {
    const rows = await sql`
      SELECT
        cb.id, cb.competitor_id, cb.board_id, cb.name, cb.url,
        cb.pin_count, cb.follower_count, cb.section_count,
        cb.total_saves, cb.total_repins,
        cb.saves_gain_last_sweep, cb.repins_gain_last_sweep, cb.pins_gain_last_sweep,
        cb.last_pinned_at, cb.board_created_at, cb.last_swept_at,
        cb.created_at, cb.updated_at, cb.metadata
      FROM competitor_boards cb
      WHERE cb.competitor_id = ${compId}
      ORDER BY cb.pin_count DESC;
    `;
    if (rows && rows.length > 0) return rows;

    const rawBoards = await sql`
      SELECT
        COALESCE(NULLIF(TRIM(ump.board_name), ''), 'General') AS name,
        COUNT(*)::int AS pin_count,
        0::int AS follower_count,
        COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS total_saves,
        COALESCE(SUM(COALESCE(ump.repin_count, 0)), 0)::bigint AS total_repins,
        MAX(ump.created_at_pinterest) AS last_pinned_at,
        MIN(ump.created_at_pinterest) AS board_created_at
      FROM competitor_board_pins cbp
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${compId} AND ump.board_name IS NOT NULL AND TRIM(ump.board_name) <> ''
      GROUP BY name
      ORDER BY pin_count DESC;
    `;
    return (Array.isArray(rawBoards) ? rawBoards : []).map((b, idx) => ({
      id: idx + 1, competitor_id: compId, board_id: null, name: b.name,
      url: `https://www.pinterest.com/${normUser || profile.username}/${encodeURIComponent(b.name.toLowerCase().replace(/\s+/g, '-'))}/`,
      pin_count: b.pin_count, follower_count: 0, section_count: 0,
      total_saves: Number(b.total_saves || 0), total_repins: Number(b.total_repins || 0),
      saves_gain_last_sweep: 0, repins_gain_last_sweep: 0, pins_gain_last_sweep: 0,
      last_pinned_at: b.last_pinned_at, board_created_at: b.board_created_at,
      created_at: b.board_created_at, metadata: {}
    }));
  })();

  const snapshotsPromise = sql`
    SELECT id, competitor_id, monthly_reach, profile_views, follower_count, total_pins, total_boards, recorded_date, metadata, created_at
    FROM competitor_history_snapshots
    WHERE competitor_id = ${compId}
    ORDER BY recorded_date ASC, id ASC;
  `;

  const sanitizedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);
  let resolvedPrimaryDomain = '';
  if (sanitizedWebsiteUrl) {
    try {
      resolvedPrimaryDomain = new URL(sanitizedWebsiteUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
      resolvedPrimaryDomain = '';
    }
  }
  if (resolvedPrimaryDomain && isPinterestInternalDomain(resolvedPrimaryDomain)) resolvedPrimaryDomain = '';

  const scopePinFilterSql = wid !== null ? workspaceOwnsVisiblePinSql(sql, wid, 'ump') : sql`TRUE`;

  if (!resolvedPrimaryDomain) {
    const [domRow] = await sql`
      WITH direct_pins AS (
        SELECT DISTINCT ON (pin_id) pin_id, clean_domain, save_count
        FROM (
          SELECT cbp.pin_id, ump.clean_domain, ump.save_count, 0 AS src_priority
          FROM competitor_board_pins cbp
          JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${compId} AND ump.pin_id ~ '^[0-9]{10,30}$'
          UNION ALL
          SELECT ump.pin_id, ump.clean_domain, ump.save_count, 1 AS src_priority
          FROM universal_master_pins ump
          WHERE ${normUser} <> '' AND ump.pin_id ~ '^[0-9]{10,30}$'
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normUser}
            AND ${scopePinFilterSql}
        ) dp_raw
        ORDER BY pin_id, src_priority ASC
      )
      SELECT COALESCE(clean_domain, '') AS clean_dom
      FROM direct_pins
      WHERE COALESCE(clean_domain, '') <> ''
        AND NOT (LOWER(BTRIM(clean_domain)) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      GROUP BY clean_dom
      ORDER BY COUNT(*) DESC, SUM(COALESCE(save_count, 0)) DESC
      LIMIT 1;
    `;
    if (domRow?.clean_dom) {
      resolvedPrimaryDomain = domRow.clean_dom;
      profile.website_url = resolvedPrimaryDomain;
    }
  }

  const resolvedBrandPreviewAlias = deriveBrandPreviewAlias(resolvedPrimaryDomain);

  const aggregatesPromise = sql`
    WITH direct_pins AS (
      SELECT DISTINCT ON (pin_id)
        pin_id, save_count, repin_count, share_count, daily_save_velocity,
        delta_saves_24h, delta_repins_24h, destination_url, created_at_pinterest, first_discovered_at, clean_domain
      FROM (
        SELECT
          cbp.pin_id, ump.save_count, ump.repin_count, ump.share_count, ump.daily_save_velocity,
          ump.delta_saves_24h, ump.delta_repins_24h, ump.destination_url, ump.created_at_pinterest,
          ump.first_discovered_at, ump.clean_domain, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${compId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT
          ump.pin_id, ump.save_count, ump.repin_count, ump.share_count, ump.daily_save_velocity,
          ump.delta_saves_24h, ump.delta_repins_24h, ump.destination_url, ump.created_at_pinterest,
          ump.first_discovered_at, ump.clean_domain, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${scopePinFilterSql}
          AND (
            (${normUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normUser})
            OR (
              ${resolvedPrimaryDomain} <> ''
              AND ump.clean_domain = ${resolvedPrimaryDomain}
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR (${resolvedBrandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${resolvedBrandPreviewAlias})
              )
            )
          )
      ) dp_raw
      ORDER BY pin_id, src_priority ASC
    ),
    classified_cp AS (
      SELECT
        dp.*,
        (
          ${resolvedPrimaryDomain} = ''
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${resolvedPrimaryDomain})
          OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        ) AS is_official_domain,
        (COALESCE(dp.save_count, 0) >= 100 OR COALESCE(dp.daily_save_velocity, 0) >= 3.5) AS is_winning
      FROM direct_pins dp
    )
    SELECT
      COUNT(*)::int AS total_catalog_pins,
      COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_count,
      COALESCE(SUM(save_count), 0)::bigint AS total_saves,
      COALESCE(SUM(save_count) FILTER (WHERE is_official_domain = FALSE), 0)::bigint AS external_saves,
      COALESCE(SUM(repin_count), 0)::bigint AS total_repins,
      COALESCE(SUM(share_count), 0)::bigint AS total_shares,
      COALESCE(SUM(COALESCE(delta_saves_24h, daily_save_velocity, 0)), 0)::numeric AS live_delta_saves_24h,
      COUNT(*) FILTER (WHERE delta_saves_24h IS NOT NULL OR COALESCE(daily_save_velocity, 0) > 0)::int AS pins_with_delta_saves,
      COALESCE(SUM(COALESCE(delta_repins_24h, 0)), 0)::numeric AS live_delta_repins_24h,
      COUNT(*) FILTER (WHERE delta_repins_24h IS NOT NULL)::int AS pins_with_delta_repins,
      MIN(COALESCE(created_at_pinterest, first_discovered_at)) AS earliest_pin_at,
      MAX(COALESCE(created_at_pinterest, first_discovered_at)) AS latest_pin_at,
      COUNT(*) FILTER (WHERE created_at_pinterest >= NOW() - INTERVAL '30 days')::int AS pins_last_30d,
      COUNT(*) FILTER (WHERE created_at_pinterest IS NOT NULL)::int AS dated_pins_count,
      COUNT(*) FILTER (WHERE is_winning = TRUE)::int AS winning_pins_count,
      COUNT(DISTINCT NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/')) FILTER (WHERE NOT (LOWER(BTRIM(COALESCE(clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))::int AS official_urls_count,
      GREATEST(1.0, EXTRACT(EPOCH FROM (MAX(created_at_pinterest) - MIN(created_at_pinterest))) / 86400.0) AS span_days
    FROM classified_cp;
  `.then((rows) => rows?.[0] || {});

  const [rawBoards, snapshots, aggStats] = await Promise.all([boardsPromise, snapshotsPromise, aggregatesPromise]);

  let domainEcosystem = {
    primary_domain: resolvedPrimaryDomain || null,
    official_pins: Number(aggStats.total_catalog_pins || 0),
    official_saves: Number(aggStats.total_saves || 0),
    official_urls: Number(aggStats.official_urls_count || 0),
    external_pins: Number(aggStats.external_pins_count || 0),
    external_saves: Number(aggStats.external_saves || 0),
    curator_pins: 0,
    curator_saves: 0,
    ecosystem_total_pins: Number(aggStats.total_catalog_pins || 0),
    ecosystem_total_saves: Number(aggStats.total_saves || 0),
    ecosystem_unique_urls: Number(aggStats.official_urls_count || 0)
  };

  if (resolvedPrimaryDomain) {
    const [ecoRow] = await sql`
      WITH direct_pins AS (
        SELECT DISTINCT ON (pin_id) pin_id, save_count, destination_url, clean_domain
        FROM (
          SELECT cbp.pin_id, ump.save_count, ump.destination_url, ump.clean_domain, 0 AS src_priority
          FROM competitor_board_pins cbp
          JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${compId} AND ump.pin_id ~ '^[0-9]{10,30}$'
          UNION ALL
          SELECT ump.pin_id, ump.save_count, ump.destination_url, ump.clean_domain, 1 AS src_priority
          FROM universal_master_pins ump
          WHERE ump.pin_id ~ '^[0-9]{10,30}$'
            AND ${scopePinFilterSql}
            AND (
              (${normUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normUser})
              OR (
                ump.clean_domain = ${resolvedPrimaryDomain}
                AND (
                  LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                  OR (${resolvedBrandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${resolvedBrandPreviewAlias})
                )
              )
            )
        ) dp_raw
        ORDER BY pin_id, src_priority ASC
      ),
      combined AS (
        SELECT
          dp.pin_id, COALESCE(dp.save_count, 0)::bigint AS saves,
          NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(dp.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/') AS slug,
          'official' AS src
        FROM direct_pins dp
        WHERE LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${resolvedPrimaryDomain})
           OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        UNION ALL
        SELECT
          ump.pin_id, COALESCE(ump.save_count, 0)::bigint AS saves,
          NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(ump.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/') AS slug,
          'curator' AS src
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ump.clean_domain = ${resolvedPrimaryDomain}
          AND ${scopePinFilterSql}
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normUser}, ${resolvedBrandPreviewAlias})
          AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
      )
      SELECT
        COUNT(*) FILTER (WHERE src = 'curator')::int AS curator_pins,
        COALESCE(SUM(saves) FILTER (WHERE src = 'curator'), 0)::bigint AS curator_saves,
        COUNT(*)::int AS ecosystem_total_pins,
        COALESCE(SUM(saves), 0)::bigint AS ecosystem_total_saves,
        COUNT(DISTINCT slug) FILTER (WHERE slug IS NOT NULL AND slug <> '' AND slug <> '/')::int AS ecosystem_unique_urls
      FROM combined;
    `;
    if (ecoRow) {
      domainEcosystem = {
        ...domainEcosystem,
        curator_pins: Number(ecoRow.curator_pins || 0),
        curator_saves: Number(ecoRow.curator_saves || 0),
        ecosystem_total_pins: Number(ecoRow.ecosystem_total_pins || aggStats.total_catalog_pins || 0),
        ecosystem_total_saves: Number(ecoRow.ecosystem_total_saves || aggStats.total_saves || 0),
        ecosystem_unique_urls: Number(ecoRow.ecosystem_unique_urls || aggStats.official_urls_count || 0)
      };
    }
  }

  const { runningMaxReach, runningMaxViews } = healMonotonicSnapshots(snapshots, profile);
  if (Number(profile.monthly_reach || 0) === PINTEREST_CEILING_VALUE && runningMaxReach > PINTEREST_CEILING_VALUE) profile.monthly_reach = runningMaxReach;
  if (Number(profile.profile_views || 0) === PINTEREST_CEILING_VALUE && runningMaxViews > PINTEREST_CEILING_VALUE) profile.profile_views = runningMaxViews;

  const uniqueDetailBoardMap = new Map();
  for (const b of (rawBoards || [])) {
    const decodedName = decodeHtmlEntities(toSafePrimitiveString(b.name)).trim();
    const norm = decodedName.toLowerCase();
    if (!norm) continue;
    const existing = uniqueDetailBoardMap.get(norm);
    if (!existing || (!toSafePrimitiveString(b.board_id).startsWith('cb-') && toSafePrimitiveString(existing.board_id).startsWith('cb-'))) {
      uniqueDetailBoardMap.set(norm, { ...b, name: decodedName });
    }
  }
  const boards = Array.from(uniqueDetailBoardMap.values())
    .sort((a, b) => (b.pin_count || 0) - (a.pin_count || 0))
    .map((b) => {
      const meta = (typeof b.metadata === 'object' && b.metadata !== null) ? b.metadata : {};
      const boardCreatedAt = b.board_created_at || null;
      const rawVase = Array.isArray(b.board_vase) && b.board_vase.length > 0
        ? b.board_vase : (Array.isArray(meta.board_vase) ? meta.board_vase : []);
      const safeVase = decodeWireBoardVase(rawVase);
      return {
        ...b,
        name: b.name || '',
        url: sanitizeCreatorUrl(b.url, { allowRelative: true }),
        board_created_at: boardCreatedAt,
        board_age_days: computeBoardAgeDays(boardCreatedAt),
        section_count: Number(b.section_count ?? meta.section_count ?? 0),
        total_saves: Number(b.total_saves || 0),
        total_repins: Number(b.total_repins || 0),
        saves_gain_last_sweep: Number(b.saves_gain_last_sweep || 0),
        repins_gain_last_sweep: Number(b.repins_gain_last_sweep || 0),
        image_cover_url: sanitizeCreatorUrl(b.image_cover_url) || sanitizeCreatorUrl(meta.image_cover_url),
        board_vase: safeVase,
        description: decodeHtmlEntities(toSafePrimitiveString(b.description) || toSafePrimitiveString(meta.description))
      };
    });

  let profileMeta = profile.metadata;
  if (typeof profileMeta === 'string') { try { profileMeta = JSON.parse(profileMeta); } catch (_) { profileMeta = {}; } }
  const safeProfileMeta = sanitizeCreatorMetaObj(profileMeta);
  const summary = computeCreatorDetailSummary({ profile, profileMeta: safeProfileMeta, boards, snapshots, aggStats });
  const decodedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);

  return {
    has_full_sweep: effectiveFullSweep,
    profile: {
      ...profile,
      metadata: safeProfileMeta,
      display_name: profile.display_name ? decodeHtmlEntities(profile.display_name) : profile.username,
      ...(profile.custom_label !== undefined ? { custom_label: profile.custom_label != null ? decodeHtmlEntities(profile.custom_label) : profile.custom_label } : {}),
      avatar_url: sanitizeCreatorUrl(profile.avatar_url),
      bio: profile.bio ? decodeHtmlEntities(profile.bio) : profile.bio,
      website_url: decodedWebsiteUrl || null,
      handle: `@${profile.username}`,
      monthly_reach: summary.resolvedMonthlyReach,
      profile_views: summary.resolvedProfileViews,
      follower_count: Number(profile.follower_count || 0),
      following_count: Number(profile.following_count || 0),
      total_pins: Number(profile.total_pins || boards.reduce((acc, b) => acc + (b.pin_count || 0), 0) || summary.totalCatalog || 0),
      total_boards: (effectiveFullSweep && boards.length > 0) ? boards.length : Number(profile.total_boards || 0),
      website_domain: resolvedPrimaryDomain || (decodedWebsiteUrl ? decodedWebsiteUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : ''),
      verified_domain: Boolean(resolvedPrimaryDomain || decodedWebsiteUrl),
      notes: profile.bio ? decodeHtmlEntities(profile.bio) : (safeProfileMeta?.notes || 'No internal notes set for this competitor.'),
      last_pin_date: summary.latestPinDateStr
    },
    domain_ecosystem: domainEcosystem,
    top_urls_count: Number(domainEcosystem.ecosystem_unique_urls || domainEcosystem.official_urls || 0),
    account_age: { days: summary.accountAgeDays, created_at: summary.accountCreatedDateStr },
    strategy_age: { days: summary.strategyAgeDays, oldest_board_date: summary.oldestBoardDateStr },
    engagement: {
      total_saves: Number(aggStats.total_saves || 0),
      total_shares: Number(aggStats.total_shares || 0),
      delta_saves_24h: summary.deltaSaves24h,
      delta_repins_24h: summary.deltaRepins24h
    },
    pinning_velocity: {
      pins_per_day: summary.pinningVelocity, pins_added: summary.pinsAdded, days_span: summary.daysSpan,
      pacing_estimate: summary.pacingEstimate, winning_pins_count: summary.winningPinsCount,
      winning_hit_rate_pct: summary.winningHitRatePct, pins_per_winner: summary.pinsPerWinner
    },
    deltas: summary.deltas,
    snapshots: snapshots.map((s) => ({
      id: s.id, competitor_id: s.competitor_id,
      monthly_reach: Number(s.monthly_reach || 0), profile_views: Number(s.profile_views || 0),
      follower_count: Number(s.follower_count || 0), total_pins: Number(s.total_pins || 0),
      total_boards: Number(s.total_boards || 0), recorded_date: s.recorded_date,
      metadata: sanitizeCreatorMetaObj(s.metadata), created_at: s.created_at
    })),
    boards: boards.map((b) => ({
      id: b.id, board_id: b.board_id, name: b.name, url: b.url,
      image_cover_url: b.image_cover_url, board_vase: b.board_vase,
      pin_count: Number(b.pin_count || 0), follower_count: Number(b.follower_count || 0),
      section_count: Number(b.section_count || 0), total_saves: Number(b.total_saves || 0),
      total_repins: Number(b.total_repins || 0), saves_gain_last_sweep: Number(b.saves_gain_last_sweep || 0),
      repins_gain_last_sweep: Number(b.repins_gain_last_sweep || 0),
      last_pinned_at: b.last_pinned_at, board_created_at: b.board_created_at,
      board_age_days: b.board_age_days, created_at: b.board_created_at || b.created_at || null
    }))
  };
}
