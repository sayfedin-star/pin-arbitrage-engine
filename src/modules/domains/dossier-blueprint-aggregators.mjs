/**
 * src/modules/domains/dossier-blueprint-aggregators.mjs
 *
 * Pin consolidation across SERP rankings, master catalog, and campaign-tracked pins
 * with L0 HTML entity decoding and post-decode destination URL sanitization.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin, computeSameTrackSerpRankDelta } from '../../domain/dual-serp-origin.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  decodeSafeDomainUrl,
  decodeSafeDomainImageUrl,
  extractCleanSlug,
  unpackVisualAnnotations,
  computePinAgeDays
} from './dossier-blueprint-matrices.mjs';
import { normalizeRollupVelocity } from './domain-velocity-sentinel.mjs';

function posRank(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function bestPositiveRank(authRank, guestRank) {
  const a = posRank(authRank);
  const g = posRank(guestRank);
  if (a !== null && g !== null) return Math.min(a, g);
  return a ?? g;
}

function mergeDisplacedOrigin(prev, next) {
  if (!next) return prev || null;
  if (!prev || prev === next) return next;
  return 'dual';
}

function toNullableFiniteNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function consolidateDomainPins({ serpPins = [], umpPins = [], kId = null, isOrganicVault = false }) {
  const pinsMap = new Map();
  const keywordMatrixMap = new Map();
  const accountsMap = new Map();
  const pinOfficialUsers = [];

  const registerPin = (row, sourcePillar) => {
    const pid = String(row.pin_id || '').trim();
    if (!pid) return;
    const rawUser = String(row.creator_username || '').replace(/^@+/, '').trim();
    const cleanUser = rawUser.toLowerCase();
    const existingPinEntry = pinsMap.get(pid);
    const shouldRegisterAccount = cleanUser && (
      sourcePillar === 'serp' ||
      sourcePillar === 'displaced' ||
      !existingPinEntry ||
      !existingPinEntry.creator_username ||
      existingPinEntry.creator_username === cleanUser
    );
    if (shouldRegisterAccount && !accountsMap.has(cleanUser)) {
      accountsMap.set(cleanUser, {
        username: cleanUser,
        ...(row.creator_display_name ? { display_name: decodeHtmlEntities(row.creator_display_name) } : {}),
        pins_count: 0,
        total_saves: 0,
        daily_velocity: 0,
        measured_velocity_pins: 0,
        gains_7d: 0,
        top10_count: 0
      });
    }

    const parsedAnnotations = unpackVisualAnnotations(row.visual_annotations);
    const decodedTitle = row.title ? decodeHtmlEntities(row.title) : '';
    const decodedDescription = row.description ? decodeHtmlEntities(row.description) : '';
    const decodedAltText = row.alt_text ? decodeHtmlEntities(row.alt_text) : '';
    const decodedBoardName = row.board_name ? decodeHtmlEntities(row.board_name) : '';
    const safeDestUrl = decodeSafeDomainUrl(row.destination_url || '');
    const cleanSlug = extractCleanSlug({ destinationUrl: safeDestUrl, boardName: decodedBoardName, isOrganicVault, boardNameDecoded: true });

    const rowAspectRatio = row.aspect_ratio || row.metadata?.aspect_ratio || '2:3';
    const rowCreatedAt = row.created_at_pinterest || null;
    const rowAgeDays = computePinAgeDays(rowCreatedAt);
    const rowOfficialUser = extractDomainOfficialUser(row);
    if (rowOfficialUser) pinOfficialUsers.push(rowOfficialUser);
    const rowUrlGlobalSaves = row.url_global_saves != null && Number(row.url_global_saves) > 0
      ? Number(row.url_global_saves)
      : null;

    if (!pinsMap.has(pid)) {
      pinsMap.set(pid, markWireDecoded({
        pin_id: pid,
        title: decodedTitle || `Pin #${pid}`,
        description: decodedDescription,
        alt_text: decodedAltText,
        destination_url: safeDestUrl,
        clean_slug: cleanSlug,
        image_url: decodeSafeDomainImageUrl(row.image_url || ''),
        creator_username: cleanUser,
        ...(row.creator_display_name ? { creator_display_name: decodeHtmlEntities(row.creator_display_name) } : {}),
        ...(rowOfficialUser ? { domain_official_user: rowOfficialUser } : {}),
        board_name: decodedBoardName,
        saves: Number(row.saves || 0),
        raw_saves: row.saves != null ? Number(row.saves) : null,
        is_hydrated: Boolean(row.is_hydrated ?? (row.saves != null)),
        repins: row.repins != null ? Number(row.repins) : null,
        comments: Number(row.comments || 0),
        shares: Number(row.shares || 0),
        reactions: Number(row.reactions || 0),
        url_global_saves: rowUrlGlobalSaves,
        velocity: normalizeRollupVelocity(row.velocity),
        repin_velocity: toNullableFiniteNum(row.repin_velocity),
        delta_saves_24h: Number(row.delta_saves_24h || 0),
        delta_repins_24h: Number(row.delta_repins_24h || 0),
        gains_7d: Number(row.gains_7d || 0),
        dominant_color: row.dominant_color || '#888888',
        visual_annotations: parsedAnnotations,
        aspect_ratio: rowAspectRatio,
        creation_method: row.creation_method || null,
        is_video: Boolean(row.is_video),
        has_alt_text: Boolean(decodedAltText.trim()),
        created_at_pinterest: rowCreatedAt,
        pin_age_days: rowAgeDays,
        first_discovered_at: row.first_discovered_at || null,
        first_seen_at: row.first_seen_at || null,
        best_rank: null,
        best_grace_rank: null,
        best_vault_rank: null,
        best_vault_guest_rank: null,
        serp_presence: null,
        is_grace: false,
        displaced_origin: null,
        is_displaced: false,
        is_vulnerable: false,
        vulnerability_score: 0,
        serp_appearances: [],
        pillars: new Set([sourcePillar])
      }));
    } else {
      const existing = pinsMap.get(pid);
      if (sourcePillar === 'master' || sourcePillar === 'serp' || sourcePillar === 'tracked') {
        if (Number(row.saves || 0) > 0) existing.saves = Number(row.saves);
        if (row.saves != null && existing.raw_saves == null) existing.raw_saves = Number(row.saves);
        if (row.is_hydrated) existing.is_hydrated = true;
        if (row.repins != null && Number(row.repins) > 0) existing.repins = Number(row.repins);
        else if (existing.repins == null && row.repins != null) existing.repins = Number(row.repins);
        const rowVel = normalizeRollupVelocity(row.velocity);
        if (rowVel !== null && (existing.velocity === null || rowVel > existing.velocity)) existing.velocity = rowVel;
        const rowRepinVel = toNullableFiniteNum(row.repin_velocity);
        if (rowRepinVel !== null && (existing.repin_velocity === null || rowRepinVel > existing.repin_velocity)) existing.repin_velocity = rowRepinVel;
        if (Number(row.delta_saves_24h || 0) !== 0) existing.delta_saves_24h = Number(row.delta_saves_24h);
        if (Number(row.delta_repins_24h || 0) !== 0) existing.delta_repins_24h = Number(row.delta_repins_24h);
        if (Number(row.gains_7d || 0) !== 0) existing.gains_7d = Number(row.gains_7d);
        if (Number(row.comments || 0) > 0) existing.comments = Number(row.comments);
        if (Number(row.shares || 0) > 0) existing.shares = Number(row.shares);
        if (Number(row.reactions || 0) > 0) existing.reactions = Number(row.reactions);
      } else {
        if (!existing.saves && Number(row.saves || 0) > 0) existing.saves = Number(row.saves);
        if (existing.repins == null && row.repins != null) existing.repins = Number(row.repins);
        else if (!existing.repins && Number(row.repins || 0) > 0) existing.repins = Number(row.repins);
        const rowVel = normalizeRollupVelocity(row.velocity);
        if (rowVel !== null && (existing.velocity === null || (existing.velocity === 0 && rowVel > 0) || rowVel > existing.velocity)) existing.velocity = rowVel;
        if (!existing.gains_7d && Number(row.gains_7d || 0) !== 0) existing.gains_7d = Number(row.gains_7d);
      }
      if (rowUrlGlobalSaves && (!existing.url_global_saves || rowUrlGlobalSaves > existing.url_global_saves)) {
        existing.url_global_saves = rowUrlGlobalSaves;
      }
      if ((!existing.title || existing.title === `Pin #${pid}`) && decodedTitle) existing.title = decodedTitle;
      if (!existing.description && decodedDescription) existing.description = decodedDescription;
      if (!existing.alt_text && decodedAltText) {
        existing.alt_text = decodedAltText;
        existing.has_alt_text = Boolean(decodedAltText.trim());
      }
      if (!existing.board_name && decodedBoardName) existing.board_name = decodedBoardName;
      const safeImg = decodeSafeDomainImageUrl(row.image_url || '');
      if (!existing.image_url && safeImg) existing.image_url = safeImg;
      if (!existing.creator_username && cleanUser) existing.creator_username = cleanUser;
      if (!existing.domain_official_user && rowOfficialUser) existing.domain_official_user = rowOfficialUser;
      if (!existing.creation_method && row.creation_method) existing.creation_method = row.creation_method;
      if (!existing.is_video && row.is_video) existing.is_video = true;
      if (!existing.created_at_pinterest && rowCreatedAt) {
        existing.created_at_pinterest = rowCreatedAt;
        existing.pin_age_days = rowAgeDays;
      }
      if (!existing.first_discovered_at && row.first_discovered_at) existing.first_discovered_at = row.first_discovered_at;
      if ((!existing.destination_url || existing.clean_slug === '/') && safeDestUrl) {
        existing.destination_url = safeDestUrl;
        existing.clean_slug = cleanSlug;
      }
      if (parsedAnnotations.length > 0 && existing.visual_annotations.length === 0) {
        existing.visual_annotations = parsedAnnotations;
      }
      if (row.dominant_color && existing.dominant_color === '#888888') {
        existing.dominant_color = row.dominant_color;
      }
      existing.pillars.add(sourcePillar);
    }

    if ((sourcePillar === 'serp' || sourcePillar === 'displaced') && row.keyword_id) {
      const pEntry = pinsMap.get(pid);
      const rawAuthRank = posRank(row.rank_position);
      const rawGuestRank = posRank(row.guest_rank_position);
      const activeRank = bestPositiveRank(rawAuthRank, rawGuestRank);
      const effectiveDisplaced = Boolean(row.is_displaced) && activeRank === null;
      const authRank = effectiveDisplaced ? null : rawAuthRank;
      const guestRank = effectiveDisplaced ? null : rawGuestRank;
      const prevRank = bestPositiveRank(row.prev_rank_position, row.prev_guest_rank_position);
      const lastKnownAuth = posRank(row.last_known_rank);
      const lastKnownGuest = posRank(row.last_known_guest_rank);
      const rawPresence = typeof row.serp_presence === 'string' ? row.serp_presence.trim().toLowerCase() : '';
      const isGrace = !effectiveDisplaced && activeRank === null && (rawPresence === 'grace' || lastKnownAuth !== null || lastKnownGuest !== null);
      const effectivePresence = effectiveDisplaced
        ? (rawPresence === 'guest_unresolved' ? 'guest_unresolved' : 'displaced')
        : (isGrace ? 'grace' : (rawPresence && rawPresence !== 'displaced' && rawPresence !== 'grace'
          ? rawPresence : (authRank !== null && guestRank !== null ? 'dual' : (authRank !== null ? 'auth_only' : (guestRank !== null ? 'guest_only' : null)))));
      const displacedOrigin = effectiveDisplaced
        ? deriveDisplacedOrigin({ ...row, rank_position: null, guest_rank_position: null, last_known_rank: lastKnownAuth, last_known_guest_rank: lastKnownGuest, is_displaced: true })
        : null;
      const rankDelta = effectiveDisplaced
        ? null
        : computeSameTrackSerpRankDelta({
            authRank,
            prevAuthRank: row.prev_rank_position,
            guestRank,
            prevGuestRank: row.prev_guest_rank_position
          });
      const decodedKwName = row.keyword_name ? decodeHtmlEntities(row.keyword_name) : `Keyword #${row.keyword_id}`;
      const kwSlug = toCanonicalKeywordSlug(row.keyword_slug || decodedKwName);

      if (activeRank !== null) {
        if (pEntry.best_rank === null || activeRank < pEntry.best_rank) pEntry.best_rank = activeRank;
        pEntry.is_displaced = false;
        pEntry.is_grace = false;
        pEntry.serp_presence = effectivePresence;
      } else if (isGrace) {
        const graceRank = bestPositiveRank(lastKnownAuth, lastKnownGuest);
        if (graceRank !== null && (pEntry.best_grace_rank === null || graceRank < pEntry.best_grace_rank)) pEntry.best_grace_rank = graceRank;
        if (pEntry.best_rank === null) {
          pEntry.is_grace = true;
          pEntry.serp_presence = 'grace';
        }
        pEntry.is_displaced = false;
      }
      if (effectiveDisplaced) {
        if (lastKnownAuth !== null && (pEntry.best_vault_rank === null || lastKnownAuth < pEntry.best_vault_rank)) pEntry.best_vault_rank = lastKnownAuth;
        if (lastKnownGuest !== null && (pEntry.best_vault_guest_rank === null || lastKnownGuest < pEntry.best_vault_guest_rank)) pEntry.best_vault_guest_rank = lastKnownGuest;
        if (displacedOrigin) pEntry.displaced_origin = mergeDisplacedOrigin(pEntry.displaced_origin, displacedOrigin);
        if (pEntry.best_rank === null && !pEntry.is_grace) {
          pEntry.is_displaced = true;
          if (!pEntry.serp_presence) pEntry.serp_presence = 'displaced';
        }
      }
      if (row.first_seen_at && (!pEntry.first_seen_at || new Date(row.first_seen_at).getTime() < new Date(pEntry.first_seen_at).getTime())) {
        pEntry.first_seen_at = row.first_seen_at;
      }

      const rowVel = normalizeRollupVelocity(row.velocity);
      let vulnScore = 0;
      if (activeRank !== null && activeRank <= 10) {
        const s = Number(row.saves || 0);
        const v = rowVel ?? 0;
        if (s >= 10000 && v <= 1.0) vulnScore = 95;
        else if (s >= 5000 && v <= 2.0) vulnScore = 88;
        else if (s >= 3000 && v <= 3.0) vulnScore = 78;
        else if (s >= 1000 && v <= 1.0) vulnScore = 65;
        else if (s >= 500 && v <= 0.5) vulnScore = 40;
      }
      pEntry.vulnerability_score = Math.max(pEntry.vulnerability_score || 0, vulnScore);
      pEntry.is_vulnerable = pEntry.vulnerability_score >= 70;

      pEntry.serp_appearances.push({
        keyword_id: Number(row.keyword_id),
        keyword_name: decodedKwName,
        keyword_slug: kwSlug,
        rank_position: activeRank,
        auth_rank_position: authRank,
        guest_rank_position: guestRank,
        serp_presence: effectivePresence,
        prev_rank_position: prevRank,
        rank_delta: rankDelta,
        last_known_rank: lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        displaced_origin: displacedOrigin,
        is_displaced: effectiveDisplaced,
        first_seen_at: row.first_seen_at || null,
        displaced_date: effectiveDisplaced ? (row.displaced_date || null) : null,
        vacuum_opportunity_score: row.vacuum_opportunity_score != null ? Number(row.vacuum_opportunity_score) : null
      });

      const kwKey = Number(row.keyword_id);
      if (!keywordMatrixMap.has(kwKey)) {
        keywordMatrixMap.set(kwKey, {
          keyword_id: kwKey,
          keyword_name: decodedKwName,
          keyword_slug: kwSlug,
          active_slots: 0,
          grace_slots: 0,
          displaced_slots: 0,
          best_rank: null,
          best_grace_rank: null,
          best_vault_rank: null,
          best_vault_guest_rank: null,
          ranks: [],
          grace_ranks: [],
          vault_ranks: [],
          vault_guest_ranks: [],
          total_saves: 0,
          active_total_saves: 0,
          daily_velocity: 0,
          measured_velocity_pins: 0,
          delta_saves_24h: 0,
          gains_7d: 0,
          pin_ids_seen: new Set(),
          unique_urls: new Set(),
          slot_refs: [],
          is_decaying_monopoly: false
        });
      }
      const kwEntry = keywordMatrixMap.get(kwKey);
      kwEntry.total_saves += Number(row.saves || 0);
      if (activeRank !== null) kwEntry.active_total_saves += Number(row.saves || 0);
      if (!kwEntry.pin_ids_seen.has(pid)) {
        kwEntry.pin_ids_seen.add(pid);
        if (rowVel !== null) {
          kwEntry.measured_velocity_pins++;
          kwEntry.daily_velocity += Math.max(0, rowVel);
        }
        kwEntry.delta_saves_24h += Number(row.delta_saves_24h || 0);
        kwEntry.gains_7d += Number(row.gains_7d || 0);
      }
      if (safeDestUrl) kwEntry.unique_urls.add(cleanSlug);

      kwEntry.slot_refs.push({
        pin_id: pid,
        rank_position: activeRank,
        guest_rank_position: guestRank,
        is_displaced: effectiveDisplaced,
        serp_presence: effectivePresence,
        last_known_rank: lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        displaced_origin: displacedOrigin
      });
      if (pEntry.is_vulnerable) kwEntry.is_decaying_monopoly = true;

      if (activeRank !== null) {
        kwEntry.active_slots++;
        kwEntry.ranks.push(activeRank);
        if (kwEntry.best_rank === null || activeRank < kwEntry.best_rank) kwEntry.best_rank = activeRank;
      } else if (effectiveDisplaced) {
        kwEntry.displaced_slots++;
        if (lastKnownAuth !== null) {
          kwEntry.vault_ranks.push(lastKnownAuth);
          if (kwEntry.best_vault_rank === null || lastKnownAuth < kwEntry.best_vault_rank) kwEntry.best_vault_rank = lastKnownAuth;
        }
        if (lastKnownGuest !== null) {
          kwEntry.vault_guest_ranks.push(lastKnownGuest);
          if (kwEntry.best_vault_guest_rank === null || lastKnownGuest < kwEntry.best_vault_guest_rank) kwEntry.best_vault_guest_rank = lastKnownGuest;
        }
      } else if (isGrace) {
        kwEntry.grace_slots++;
        const graceRank = bestPositiveRank(lastKnownAuth, lastKnownGuest);
        if (graceRank !== null) {
          kwEntry.grace_ranks.push(graceRank);
          if (kwEntry.best_grace_rank === null || graceRank < kwEntry.best_grace_rank) kwEntry.best_grace_rank = graceRank;
        }
      }
    }
  };

  for (const r of serpPins) registerPin(r, 'serp');

  for (const r of (umpPins || [])) {
    const pid = String(r.pin_id || '').trim();
    if (!pid) continue;
    if (pinsMap.has(pid)) {
      registerPin(r, 'master');
    } else if (kId === null) {
      registerPin(r, 'tracked');
    }
  }

  return { pinsMap, keywordMatrixMap, accountsMap, pinOfficialUsers };
}
