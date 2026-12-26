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
  extractCleanSlug
} from './dossier-blueprint-matrices.mjs';
import {
  unpackVisualAnnotations,
  computePinAgeDays
} from './dossier-blueprint-visual-dna.mjs';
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
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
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
        measured_gains_7d_pins: 0,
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
    const parsedSaves = toNullableFiniteNum(row.saves);
    const rowIsHydrated = row.is_hydrated === false ? false : (parsedSaves !== null);
    const effectiveSaves = rowIsHydrated ? parsedSaves : null;
    const rowRepins = toNullableFiniteNum(row.repins);
    const rowVel = normalizeRollupVelocity(row.velocity);
    const rowRepinVel = toNullableFiniteNum(row.repin_velocity);
    const rowDeltaSaves24h = toNullableFiniteNum(row.delta_saves_24h);
    const rowDeltaRepins24h = toNullableFiniteNum(row.delta_repins_24h);
    const rowGains7d = toNullableFiniteNum(row.gains_7d);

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
        saves: effectiveSaves,
        raw_saves: effectiveSaves,
        is_hydrated: rowIsHydrated,
        repins: rowRepins,
        comments: Number(row.comments || 0),
        shares: Number(row.shares || 0),
        reactions: Number(row.reactions || 0),
        url_global_saves: rowUrlGlobalSaves,
        velocity: rowVel,
        repin_velocity: rowRepinVel,
        delta_saves_24h: rowDeltaSaves24h,
        delta_repins_24h: rowDeltaRepins24h,
        gains_7d: rowGains7d,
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
      const mergeMax = (cur, next) => (next !== null && (cur === null || next > cur) ? next : cur);
      if (sourcePillar === 'master' || sourcePillar === 'serp' || sourcePillar === 'tracked') {
        existing.saves = mergeMax(existing.saves, effectiveSaves);
        existing.raw_saves = mergeMax(existing.raw_saves, effectiveSaves);
        if (rowIsHydrated) existing.is_hydrated = true;
        existing.repins = mergeMax(existing.repins, rowRepins);
        existing.velocity = mergeMax(existing.velocity, rowVel);
        existing.repin_velocity = mergeMax(existing.repin_velocity, rowRepinVel);
        existing.delta_saves_24h = mergeMax(existing.delta_saves_24h, rowDeltaSaves24h);
        existing.delta_repins_24h = mergeMax(existing.delta_repins_24h, rowDeltaRepins24h);
        existing.gains_7d = mergeMax(existing.gains_7d, rowGains7d);
        if (Number(row.comments || 0) > 0) existing.comments = Number(row.comments);
        if (Number(row.shares || 0) > 0) existing.shares = Number(row.shares);
        if (Number(row.reactions || 0) > 0) existing.reactions = Number(row.reactions);
      } else {
        existing.saves = mergeMax(existing.saves, effectiveSaves);
        existing.raw_saves = mergeMax(existing.raw_saves, effectiveSaves);
        if (rowIsHydrated) existing.is_hydrated = true;
        existing.repins = mergeMax(existing.repins, rowRepins);
        existing.velocity = mergeMax(existing.velocity, rowVel);
        existing.delta_saves_24h = mergeMax(existing.delta_saves_24h, rowDeltaSaves24h);
        existing.delta_repins_24h = mergeMax(existing.delta_repins_24h, rowDeltaRepins24h);
        existing.gains_7d = mergeMax(existing.gains_7d, rowGains7d);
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

      let vulnScore = 0;
      if (activeRank !== null && activeRank <= 10) {
        const s = effectiveSaves ?? 0;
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
          measured_delta_24h_pins: 0,
          gains_7d: 0,
          measured_gains_7d_pins: 0,
          pin_ids_seen: new Set(),
          unique_urls: new Set(),
          slot_refs: [],
          is_decaying_monopoly: false
        });
      }
      const kwEntry = keywordMatrixMap.get(kwKey);
      kwEntry.total_saves += effectiveSaves ?? 0;
      if (activeRank !== null) kwEntry.active_total_saves += effectiveSaves ?? 0;
      if (!kwEntry.pin_ids_seen.has(pid)) {
        kwEntry.pin_ids_seen.add(pid);
        if (rowVel !== null) {
          kwEntry.measured_velocity_pins++;
          kwEntry.daily_velocity += Math.max(0, rowVel);
        }
        if (rowDeltaSaves24h !== null) {
          kwEntry.measured_delta_24h_pins++;
          kwEntry.delta_saves_24h += rowDeltaSaves24h;
        }
        if (rowGains7d !== null) {
          kwEntry.measured_gains_7d_pins++;
          kwEntry.gains_7d += rowGains7d;
        }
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
