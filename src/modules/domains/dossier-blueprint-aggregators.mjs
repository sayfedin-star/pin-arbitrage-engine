/**
 * src/modules/domains/dossier-blueprint-aggregators.mjs
 *
 * Pin consolidation across SERP rankings, master catalog, and campaign-tracked pins
 * with L0 HTML entity decoding and post-decode destination URL sanitization.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  decodeSafeDomainUrl,
  decodeSafeDomainImageUrl,
  extractCleanSlug,
  unpackVisualAnnotations,
  computePinAgeDays
} from './dossier-blueprint-analytics.mjs';

function bestPositiveRank(authRank, guestRank) {
  const a = authRank != null && Number(authRank) > 0 ? Number(authRank) : null;
  const g = guestRank != null && Number(guestRank) > 0 ? Number(guestRank) : null;
  if (a !== null && g !== null) return Math.min(a, g);
  return a ?? g;
}

export function consolidateDomainPins({ serpPins = [], umpPins = [], kId = null, isOrganicVault = false }) {
  const pinsMap = new Map();
  const keywordMatrixMap = new Map();
  const accountsMap = new Map();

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
        board_name: decodedBoardName,
        saves: Number(row.saves || 0),
        raw_saves: row.saves != null ? Number(row.saves) : null,
        is_hydrated: Boolean(row.is_hydrated ?? (row.saves != null)),
        repins: row.repins != null ? Number(row.repins) : null,
        comments: Number(row.comments || 0),
        shares: Number(row.shares || 0),
        reactions: Number(row.reactions || 0),
        url_global_saves: rowUrlGlobalSaves,
        velocity: Number(row.velocity || 0),
        repin_velocity: Number(row.repin_velocity || 0),
        delta_saves_24h: Number(row.delta_saves_24h || 0),
        delta_repins_24h: Number(row.delta_repins_24h || 0),
        gains_5d: Number(row.gains_5d || 0),
        gains_7d: Number(row.gains_7d || 0),
        gains_10d: Number(row.gains_10d || 0),
        gains_15d: Number(row.gains_15d || 0),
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
        best_vault_rank: null,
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
        if (Number(row.velocity || 0) > 0) existing.velocity = Number(row.velocity);
        if (Number(row.repin_velocity || 0) > 0) existing.repin_velocity = Number(row.repin_velocity);
        if (Number(row.delta_saves_24h || 0) !== 0) existing.delta_saves_24h = Number(row.delta_saves_24h);
        if (Number(row.delta_repins_24h || 0) !== 0) existing.delta_repins_24h = Number(row.delta_repins_24h);
        if (Number(row.gains_5d || 0) !== 0) existing.gains_5d = Number(row.gains_5d);
        if (Number(row.gains_7d || 0) !== 0) existing.gains_7d = Number(row.gains_7d);
        if (Number(row.gains_10d || 0) !== 0) existing.gains_10d = Number(row.gains_10d);
        if (Number(row.gains_15d || 0) !== 0) existing.gains_15d = Number(row.gains_15d);
        if (Number(row.comments || 0) > 0) existing.comments = Number(row.comments);
        if (Number(row.shares || 0) > 0) existing.shares = Number(row.shares);
        if (Number(row.reactions || 0) > 0) existing.reactions = Number(row.reactions);
      } else {
        if (!existing.saves && Number(row.saves || 0) > 0) existing.saves = Number(row.saves);
        if (existing.repins == null && row.repins != null) existing.repins = Number(row.repins);
        else if (!existing.repins && Number(row.repins || 0) > 0) existing.repins = Number(row.repins);
        if (!existing.velocity && Number(row.velocity || 0) > 0) existing.velocity = Number(row.velocity);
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
      const authRank = !row.is_displaced && row.rank_position != null && Number(row.rank_position) > 0 ? Number(row.rank_position) : null;
      const guestRank = !row.is_displaced && row.guest_rank_position != null && Number(row.guest_rank_position) > 0 ? Number(row.guest_rank_position) : null;
      const activeRank = !row.is_displaced ? bestPositiveRank(row.rank_position, row.guest_rank_position) : null;
      const prevRank = bestPositiveRank(row.prev_rank_position, row.prev_guest_rank_position);
      const lastKnown = bestPositiveRank(row.last_known_rank, row.last_known_guest_rank);
      const rankDelta = (prevRank != null && activeRank != null) ? (prevRank - activeRank) : null;
      const decodedKwName = row.keyword_name ? decodeHtmlEntities(row.keyword_name) : `Keyword #${row.keyword_id}`;

      if (activeRank !== null && (pEntry.best_rank === null || activeRank < pEntry.best_rank)) pEntry.best_rank = activeRank;
      if (lastKnown !== null && (pEntry.best_vault_rank === null || lastKnown < pEntry.best_vault_rank)) pEntry.best_vault_rank = lastKnown;
      if (row.is_displaced && pEntry.best_rank === null) pEntry.is_displaced = true;
      if (row.first_seen_at && (!pEntry.first_seen_at || new Date(row.first_seen_at).getTime() < new Date(pEntry.first_seen_at).getTime())) {
        pEntry.first_seen_at = row.first_seen_at;
      }

      let vulnScore = 0;
      if (activeRank !== null && activeRank <= 10) {
        const s = Number(row.saves || 0);
        const v = Number(row.velocity || 0);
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
        rank_position: activeRank,
        auth_rank_position: authRank,
        guest_rank_position: guestRank,
        serp_presence: row.serp_presence || null,
        prev_rank_position: prevRank,
        rank_delta: rankDelta,
        last_known_rank: lastKnown,
        is_displaced: Boolean(row.is_displaced),
        first_seen_at: row.first_seen_at || null,
        displaced_date: row.displaced_date || null,
        vacuum_opportunity_score: row.vacuum_opportunity_score != null ? Number(row.vacuum_opportunity_score) : null
      });

      const kwKey = Number(row.keyword_id);
      if (!keywordMatrixMap.has(kwKey)) {
        keywordMatrixMap.set(kwKey, {
          keyword_id: kwKey,
          keyword_name: decodedKwName,
          active_slots: 0,
          displaced_slots: 0,
          best_rank: null,
          best_vault_rank: null,
          ranks: [],
          vault_ranks: [],
          total_saves: 0,
          active_total_saves: 0,
          daily_velocity: 0,
          delta_saves_24h: 0,
          gains_7d: 0,
          pin_ids_seen: new Set(),
          unique_urls: new Set(),
          slots_detail: [],
          is_decaying_monopoly: false
        });
      }
      const kwEntry = keywordMatrixMap.get(kwKey);
      kwEntry.total_saves += Number(row.saves || 0);
      if (activeRank !== null) kwEntry.active_total_saves += Number(row.saves || 0);
      if (!kwEntry.pin_ids_seen.has(pid)) {
        kwEntry.pin_ids_seen.add(pid);
        kwEntry.daily_velocity += Math.max(0, Number(row.velocity || 0));
        kwEntry.delta_saves_24h += Number(row.delta_saves_24h || 0);
        kwEntry.gains_7d += Number(row.gains_7d || 0);
      }
      if (safeDestUrl) kwEntry.unique_urls.add(cleanSlug);

      const slotDetail = {
        pin_id: pid,
        rank_position: activeRank,
        auth_rank_position: authRank,
        guest_rank_position: guestRank,
        serp_presence: row.serp_presence || null,
        prev_rank_position: prevRank,
        rank_delta: rankDelta,
        last_known_rank: lastKnown,
        is_displaced: Boolean(row.is_displaced),
        saves: Number(row.saves || 0),
        repins: row.repins != null ? Number(row.repins) : null,
        velocity: Number(row.velocity || 0),
        delta_saves_24h: Number(row.delta_saves_24h || 0),
        gains_7d: Number(row.gains_7d || 0),
        created_at_pinterest: pEntry.created_at_pinterest,
        pin_age_days: pEntry.pin_age_days,
        first_seen_at: row.first_seen_at || null,
        title: pEntry.title,
        clean_slug: cleanSlug,
        creator_username: cleanUser,
        is_vulnerable: pEntry.is_vulnerable
      };
      kwEntry.slots_detail.push(slotDetail);
      if (slotDetail.is_vulnerable) kwEntry.is_decaying_monopoly = true;

      if (activeRank !== null) {
        kwEntry.active_slots++;
        kwEntry.ranks.push(activeRank);
        if (kwEntry.best_rank === null || activeRank < kwEntry.best_rank) kwEntry.best_rank = activeRank;
      } else {
        kwEntry.displaced_slots++;
        if (lastKnown !== null) {
          kwEntry.vault_ranks.push(lastKnown);
          if (kwEntry.best_vault_rank === null || lastKnown < kwEntry.best_vault_rank) kwEntry.best_vault_rank = lastKnown;
        }
      }
    }
  };

  for (const r of serpPins) registerPin(r, 'serp');

  const catalogOnlyMap = new Map();
  const enrichOrCollectCatalogRow = (row, sourcePillar) => {
    const pid = String(row.pin_id || '').trim();
    if (!pid) return;
    if (pinsMap.has(pid)) {
      registerPin(row, sourcePillar);
      return;
    }
    if (row.is_active_surface === true) {
      registerPin(row, 'tracked');
      return;
    }
    if (kId === null && !catalogOnlyMap.has(pid)) {
      const rawUser = String(row.creator_username || '').replace(/^@+/, '').trim().toLowerCase();
      if (rawUser) {
        if (!accountsMap.has(rawUser)) {
          accountsMap.set(rawUser, {
            username: rawUser,
            ...(row.creator_display_name ? { display_name: decodeHtmlEntities(row.creator_display_name) } : {}),
            pins_count: 0,
            total_saves: 0,
            daily_velocity: 0,
            gains_7d: 0,
            top10_count: 0
          });
        }
        const acc = accountsMap.get(rawUser);
        acc.pins_count++;
        acc.total_saves += Number(row.saves || 0);
        acc.daily_velocity += Math.max(0, Number(row.velocity || 0));
        acc.gains_7d += Number(row.gains_7d || 0);
      }
      const decodedTitle = row.title ? decodeHtmlEntities(row.title) : '';
      const decodedDescription = row.description ? decodeHtmlEntities(row.description) : '';
      const decodedAltText = row.alt_text ? decodeHtmlEntities(row.alt_text) : '';
      const decodedBoardName = row.board_name ? decodeHtmlEntities(row.board_name) : '';
      const safeDestUrl = decodeSafeDomainUrl(row.destination_url || '');
      const cleanSlug = extractCleanSlug({ destinationUrl: safeDestUrl, boardName: decodedBoardName, isOrganicVault, boardNameDecoded: true });
      const createdIso = row.created_at_pinterest || null;
      catalogOnlyMap.set(pid, markWireDecoded({
        pin_id: pid,
        title: decodedTitle || `Pin #${pid}`,
        description: decodedDescription,
        alt_text: decodedAltText,
        destination_url: safeDestUrl,
        clean_slug: cleanSlug,
        image_url: decodeSafeDomainImageUrl(row.image_url || ''),
        creator_username: rawUser,
        board_name: decodedBoardName,
        saves: Number(row.saves || 0),
        raw_saves: row.saves != null ? Number(row.saves) : null,
        is_hydrated: Boolean(row.is_hydrated ?? (row.saves != null)),
        repins: row.repins != null ? Number(row.repins) : null,
        comments: Number(row.comments || 0),
        shares: Number(row.shares || 0),
        reactions: Number(row.reactions || 0),
        url_global_saves: row.url_global_saves != null && Number(row.url_global_saves) > 0 ? Number(row.url_global_saves) : null,
        velocity: Number(row.velocity || 0),
        repin_velocity: Number(row.repin_velocity || 0),
        delta_saves_24h: Number(row.delta_saves_24h || 0),
        delta_repins_24h: Number(row.delta_repins_24h || 0),
        gains_5d: Number(row.gains_5d || 0),
        gains_7d: Number(row.gains_7d || 0),
        gains_10d: Number(row.gains_10d || 0),
        gains_15d: Number(row.gains_15d || 0),
        dominant_color: row.dominant_color || '#888888',
        visual_annotations: unpackVisualAnnotations(row.visual_annotations),
        aspect_ratio: row.aspect_ratio || row.metadata?.aspect_ratio || '2:3',
        creation_method: row.creation_method || null,
        is_video: Boolean(row.is_video),
        has_alt_text: Boolean(decodedAltText.trim()),
        created_at_pinterest: createdIso,
        pin_age_days: computePinAgeDays(createdIso),
        first_discovered_at: row.first_discovered_at || null,
        best_rank: null,
        best_vault_rank: null,
        is_displaced: false,
        is_catalog_only: true,
        is_vulnerable: false,
        vulnerability_score: 0,
        serp_appearances: [],
        pillars: [sourcePillar]
      }));
    }
  };

  for (const r of (umpPins || [])) {
    enrichOrCollectCatalogRow(r, r.is_active_surface === true ? 'tracked' : 'catalog');
  }

  const catalogOnlyVisualPins = Array.from(catalogOnlyMap.values())
    .sort((a, b) => b.saves - a.saves);

  return { pinsMap, keywordMatrixMap, accountsMap, catalogOnlyVisualPins };
}
