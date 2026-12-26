/**
 * src/modules/domains/dossier-blueprint-matrices.mjs
 *
 * Pure Domain Deep Dossier URL/slug sanitizers, Money URL / Upload Board creative
 * multiplier grouping, and Keyword Monopoly carpet-bombing matrix builders
 * (with zero-404 creator status flags and null-honest unmeasured metrics across Surfaces 5 & 6).
 */

import { toNullableInt, toNullableNumber } from '../../lib/validators.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import { resolveCreatorStatusFlags } from './domain-official-owners-pure.mjs';
import {
  detectMarketingAngle,
  computeDateAgeBounds
} from './dossier-blueprint-visual-dna.mjs';
import {
  compareNullableDesc,
  createNullableSum,
  addNullableSum,
  finalizeNullableSum
} from './dossier-blueprint-metrics.mjs';

/**
 * Single-pass L0 HTML entity decode + strict destination URL sanitization.
 */
export function decodeSafeDomainUrl(rawUrl) {
  return (rawUrl && typeof rawUrl === 'string') ? (sanitizeDestinationUrl(rawUrl) || '') : '';
}

export function decodeSafeDomainImageUrl(rawUrl) {
  return (rawUrl && typeof rawUrl === 'string') ? (sanitizeHttpUrl(rawUrl, { allowRelative: false }) || '') : '';
}

export function extractCleanSlug({ destinationUrl = '', boardName = '', isOrganicVault = false, boardNameDecoded = false } = {}) {
  if (isOrganicVault) {
    const cleanBoard = decodeWireTextOnce(boardName || '', boardNameDecoded).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return cleanBoard ? `/${cleanBoard}` : '/direct-uploads';
  }
  const safeUrl = decodeSafeDomainUrl(destinationUrl);
  if (safeUrl) {
    try {
      const u = new URL(safeUrl.startsWith('http') ? safeUrl : `https://${safeUrl}`);
      return (u.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    } catch (_) {}
  }
  return '/';
}

export function buildMoneyUrlsAndFinalizePins({
  pinsMap,
  accountsMap,
  cleanDomain,
  isOrganicVault,
  creatorStatusMap = null
}) {
  const urlGroupsMap = new Map();
  const rawPins = Array.from(pinsMap.values());
  const hasNonRootArticleSlug = !isOrganicVault && rawPins.some((p) => p.clean_slug && p.clean_slug !== '/');

  const allPins = rawPins.map((p) => {
    const creatorStatus = resolveCreatorStatusFlags(p.creator_username, creatorStatusMap);
    const parsedPinSaves = toNullableNumber(p.saves);

    if (p.creator_username && accountsMap.has(p.creator_username)) {
      const acc = accountsMap.get(p.creator_username);
      acc.pins_count++;
      if (!acc._saves) acc._saves = createNullableSum();
      if (!acc._vel) acc._vel = createNullableSum();
      if (!acc._gains7d) acc._gains7d = createNullableSum();
      addNullableSum(acc._saves, parsedPinSaves);
      addNullableSum(acc._vel, p.velocity, { clampNonNeg: true });
      addNullableSum(acc._gains7d, p.gains_7d);
      if (p.best_rank !== null && p.best_rank <= 10) acc.top10_count++;
    }

    const pinLocalKeywords = Array.isArray(p.serp_appearances)
      ? p.serp_appearances.map((sa) => sa.keyword_name).filter(Boolean)
      : [];
    const angleInfo = detectMarketingAngle({
      title: p.title, keywords: pinLocalKeywords, annotations: p.visual_annotations, alreadyDecoded: isWireDecoded(p)
    });

    const isRealArticle = isOrganicVault
      ? Boolean(p.title || p.pin_id)
      : (hasNonRootArticleSlug ? Boolean(p.clean_slug && p.clean_slug !== '/') : Boolean(p.clean_slug));

    if (isRealArticle) {
      const slugKey = p.clean_slug || (isOrganicVault ? '/direct-uploads' : '/');
      if (!urlGroupsMap.has(slugKey)) {
        const boardLabel = isOrganicVault ? (p.board_name || 'Direct Uploads') : null;
        urlGroupsMap.set(slugKey, {
          clean_slug: slugKey,
          ...(isOrganicVault ? { board_name: boardLabel, is_upload_board: true } : { is_upload_board: false }),
          sample_url: isOrganicVault ? null : (p.destination_url || `https://${cleanDomain}${slugKey}`),
          pins_count: 0, active_pins_count: 0, vault_pins_count: 0,
          _saves: createNullableSum(), _repins: createNullableSum(),
          _comments: createNullableSum(), _shares: createNullableSum(), _reactions: createNullableSum(),
          url_global_saves: null,
          _vel: createNullableSum(), _delta24h: createNullableSum(),
          _deltaRepins24h: createNullableSum(), _gains7d: createNullableSum(),
          best_rank: null, best_grace_rank: null, best_vault_rank: null, best_vault_guest_rank: null, displaced_origin: null,
          keywords_set: new Set(), pin_meta: [], _pinIdSet: new Set(), angles_targeted: new Set()
        });
      }
      const uGroup = urlGroupsMap.get(slugKey);
      uGroup.pins_count++;
      if (p.best_rank !== null) uGroup.active_pins_count++;
      else if (p.is_displaced) uGroup.vault_pins_count++;
      addNullableSum(uGroup._saves, parsedPinSaves);
      addNullableSum(uGroup._repins, p.repins);
      addNullableSum(uGroup._comments, p.comments);
      addNullableSum(uGroup._shares, p.shares);
      addNullableSum(uGroup._reactions, p.reactions);
      if (p.url_global_saves && (!uGroup.url_global_saves || p.url_global_saves > uGroup.url_global_saves)) {
        uGroup.url_global_saves = p.url_global_saves;
      }
      addNullableSum(uGroup._vel, p.velocity, { clampNonNeg: true });
      addNullableSum(uGroup._delta24h, p.delta_saves_24h);
      addNullableSum(uGroup._deltaRepins24h, p.delta_repins_24h);
      addNullableSum(uGroup._gains7d, p.gains_7d);

      if (p.best_rank !== null && (uGroup.best_rank === null || p.best_rank < uGroup.best_rank)) uGroup.best_rank = p.best_rank;
      if (p.best_grace_rank != null && (uGroup.best_grace_rank === null || p.best_grace_rank < uGroup.best_grace_rank)) uGroup.best_grace_rank = p.best_grace_rank;
      if (p.best_vault_rank !== null && (uGroup.best_vault_rank === null || p.best_vault_rank < uGroup.best_vault_rank)) uGroup.best_vault_rank = p.best_vault_rank;
      if (p.best_vault_guest_rank != null && (uGroup.best_vault_guest_rank === null || p.best_vault_guest_rank < uGroup.best_vault_guest_rank)) uGroup.best_vault_guest_rank = p.best_vault_guest_rank;
      if (p.displaced_origin) uGroup.displaced_origin = (!uGroup.displaced_origin || uGroup.displaced_origin === p.displaced_origin) ? p.displaced_origin : 'dual';
      for (const sa of p.serp_appearances) {
        if (sa.keyword_name) uGroup.keywords_set.add(sa.keyword_name);
      }
      uGroup.angles_targeted.add(angleInfo.angle);

      const pidKey = String(p.pin_id);
      if (!uGroup._pinIdSet.has(pidKey)) {
        uGroup._pinIdSet.add(pidKey);
        uGroup.pin_meta.push({
          pin_id: p.pin_id,
          saves: parsedPinSaves,
          created_at_pinterest: p.created_at_pinterest,
          pin_age_days: p.pin_age_days,
          is_vulnerable: Boolean(p.is_vulnerable)
        });
      }
    }

    const primarySa = Array.isArray(p.serp_appearances) && p.serp_appearances.length > 0
      ? (p.serp_appearances.find((sa) => !sa.is_displaced) || p.serp_appearances[0])
      : null;

    const pinDisplaced = Boolean(p.is_displaced && p.best_rank === null && !p.is_grace);
    const finalized = {
      ...p,
      last_known_rank: primarySa?.last_known_rank ?? null,
      last_known_guest_rank: primarySa?.last_known_guest_rank ?? null,
      serp_presence: p.serp_presence || primarySa?.serp_presence || null,
      displaced_origin: pinDisplaced ? (primarySa?.displaced_origin ?? p.displaced_origin ?? null) : null,
      primary_keyword: primarySa?.keyword_name || '',
      primary_keyword_slug: primarySa?.keyword_slug || (primarySa?.keyword_name ? toCanonicalKeywordSlug(primarySa.keyword_name) : ''),
      keywords_count: Array.isArray(p.serp_appearances) ? p.serp_appearances.length : 0,
      is_displaced: pinDisplaced,
      detected_angle: angleInfo.angle,
      intent_tag: angleInfo.intent_tag,
      badge_color: angleInfo.badge_color,
      creator_is_tracked_in_workspace: creatorStatus.is_tracked_in_workspace,
      creator_is_personal_account: creatorStatus.is_personal_account,
      pillars: Array.from(p.pillars)
    };
    return isWireDecoded(p) ? markWireDecoded(finalized) : finalized;
  });

  allPins.sort((a, b) => {
    if (a.best_rank !== null && b.best_rank !== null) return a.best_rank - b.best_rank;
    if (a.best_rank !== null) return -1;
    if (b.best_rank !== null) return 1;
    return compareNullableDesc(a.saves, b.saves);
  });

  const moneyUrls = Array.from(urlGroupsMap.values())
    .map((u) => {
      const bounds = computeDateAgeBounds(u.pin_meta);
      const sortedMeta = u.pin_meta.sort((a, b) => compareNullableDesc(a.saves, b.saves));
      return {
        clean_slug: u.clean_slug,
        ...(u.is_upload_board ? { board_name: u.board_name, is_upload_board: true } : { is_upload_board: false }),
        sample_url: u.sample_url,
        pins_count: u.pins_count, active_pins_count: u.active_pins_count, vault_pins_count: u.vault_pins_count,
        total_saves: finalizeNullableSum(u._saves, { decimals: 0 }),
        total_repins: finalizeNullableSum(u._repins, { decimals: 0 }),
        total_comments: finalizeNullableSum(u._comments, { decimals: 0 }),
        total_shares: finalizeNullableSum(u._shares, { decimals: 0 }),
        total_reactions: finalizeNullableSum(u._reactions, { decimals: 0 }),
        url_global_saves: u.url_global_saves,
        daily_velocity: finalizeNullableSum(u._vel, { decimals: 1 }),
        delta_saves_24h: finalizeNullableSum(u._delta24h, { decimals: 0 }),
        delta_repins_24h: finalizeNullableSum(u._deltaRepins24h, { decimals: 0 }),
        gains_7d: finalizeNullableSum(u._gains7d, { decimals: 0 }),
        best_rank: u.best_rank, best_grace_rank: u.best_grace_rank ?? null, best_vault_rank: u.best_vault_rank, best_vault_guest_rank: u.best_vault_guest_rank,
        displaced_origin: u.best_rank === null && u.best_grace_rank == null ? u.displaced_origin : null,
        keywords: Array.from(u.keywords_set),
        created_at_pinterest: bounds.newestPinDate,
        newest_pin_date: bounds.newestPinDate, oldest_pin_date: bounds.oldestPinDate,
        min_pin_age_days: bounds.minPinAgeDays, max_pin_age_days: bounds.maxPinAgeDays,
        angles_targeted: Array.from(u.angles_targeted), angle_multiplier: u.angles_targeted.size,
        is_vulnerable: sortedMeta.some((p) => p.is_vulnerable),
        pin_ids: sortedMeta.map((p) => p.pin_id)
      };
    })
    .sort((a, b) => b.pins_count - a.pins_count || compareNullableDesc(a.total_saves, b.total_saves));

  return { allPins, urlGroupsMap, moneyUrls };
}

export function buildKeywordMonopolyMatrix(keywordMatrixMap, { pinsMap = null } = {}) {
  return Array.from(keywordMatrixMap.values())
    .map((k) => {
      const uniqueCount = k.unique_urls.size;
      let strategy = 'SINGLE_SLOT';
      let strategyLabel = 'Single Slot';
      if (k.active_slots > 1 && uniqueCount === 1) {
        strategy = 'URL_FLOODING';
        strategyLabel = 'URL Creative Flooding';
      } else if (k.active_slots > 1 && (k.active_slots / Math.max(1, uniqueCount)) >= 1.5) {
        strategy = 'HYBRID_FLOODING';
        strategyLabel = 'Hybrid Domination';
      } else if (uniqueCount > 1) {
        strategy = 'TOPIC_CLUSTER';
        strategyLabel = 'Topic Cluster';
      }

      const rawRefs = Array.isArray(k.slot_refs) ? k.slot_refs : [];
      const resolvePin = (pid) => (pinsMap ? pinsMap.get(String(pid)) : null);
      const resolveSa = (pid) => {
        const pin = resolvePin(pid);
        return Array.isArray(pin?.serp_appearances) ? pin.serp_appearances.find((a) => Number(a.keyword_id) === Number(k.keyword_id)) || null : null;
      };
      const sortedSlotRefs = rawRefs
        .map((ref) => {
          const sa = (ref.last_known_rank === undefined || ref.last_known_guest_rank === undefined || ref.displaced_origin === undefined) ? resolveSa(ref.pin_id) : null;
          const displaced = Boolean(ref.is_displaced);
          return {
            pin_id: String(ref.pin_id),
            rank_position: ref.rank_position ?? null,
            guest_rank_position: ref.guest_rank_position ?? null,
            is_displaced: displaced,
            serp_presence: ref.serp_presence || null,
            last_known_rank: ref.last_known_rank !== undefined ? (ref.last_known_rank ?? null) : (sa?.last_known_rank ?? null),
            last_known_guest_rank: ref.last_known_guest_rank !== undefined ? (ref.last_known_guest_rank ?? null) : (sa?.last_known_guest_rank ?? null),
            displaced_origin: displaced ? (ref.displaced_origin !== undefined ? (ref.displaced_origin ?? null) : (sa?.displaced_origin ?? null)) : null
          };
        })
        .sort((a, b) => ((a.is_displaced ? 2 : (a.rank_position != null ? 0 : 1)) - (b.is_displaced ? 2 : (b.rank_position != null ? 0 : 1))) || (a.rank_position || 999) - (b.rank_position || 999) || (a.last_known_rank || 999) - (b.last_known_rank || 999) || (a.last_known_guest_rank || 999) - (b.last_known_guest_rank || 999) || compareNullableDesc(resolvePin(a.pin_id)?.saves, resolvePin(b.pin_id)?.saves));

      const totalSaves = k._total_saves
        ? finalizeNullableSum(k._total_saves, { decimals: 0 })
        : toNullableInt(k.total_saves);
      const activeTotalSaves = k._active_total_saves
        ? finalizeNullableSum(k._active_total_saves, { decimals: 0 })
        : toNullableInt(k.active_total_saves);
      const dailyVelocity = k._vel
        ? finalizeNullableSum(k._vel, { decimals: 1 })
        : ((k.measured_velocity_pins || 0) > 0 ? Number(Number(k.daily_velocity).toFixed(1)) : null);
      const deltaSaves24h = k._delta24h
        ? finalizeNullableSum(k._delta24h, { decimals: 0 })
        : ((k.measured_delta_24h_pins || 0) > 0 ? Math.round(Number(k.delta_saves_24h)) : null);
      const gains7d = k._gains7d
        ? finalizeNullableSum(k._gains7d, { decimals: 0 })
        : ((k.measured_gains_7d_pins || 0) > 0 ? Math.round(Number(k.gains_7d)) : null);

      const activePool = sortedSlotRefs.filter((s) => !s.is_displaced && s.rank_position != null);
      const gracePool = sortedSlotRefs.filter((s) => !s.is_displaced && s.rank_position == null && (s.serp_presence === 'grace' || s.last_known_rank != null || s.last_known_guest_rank != null));
      const candidatePool = activePool.length > 0 ? activePool : (gracePool.length > 0 ? gracePool : sortedSlotRefs);
      const topSlotRef = candidatePool.reduce((max, s) => {
        if (!max) return s;
        return compareNullableDesc(resolvePin(s.pin_id)?.saves, resolvePin(max.pin_id)?.saves) < 0 ? s : max;
      }, candidatePool[0] || null);
      const topSlotSaves = topSlotRef ? toNullableNumber(resolvePin(topSlotRef.pin_id)?.saves) : null;
      const denomSaves = activePool.length > 0 ? activeTotalSaves : totalSaves;
      const topSlotSharePct = (topSlotRef && topSlotSaves !== null && denomSaves !== null && denomSaves > 0)
        ? Math.round((topSlotSaves / denomSaves) * 100)
        : 0;
      const slotPins = sortedSlotRefs.map((r) => resolvePin(r.pin_id)).filter(Boolean);
      const bounds = computeDateAgeBounds(slotPins);

      return {
        keyword_id: k.keyword_id, keyword_name: k.keyword_name, keyword_slug: k.keyword_slug || toCanonicalKeywordSlug(k.keyword_name),
        active_slots: k.active_slots, grace_slots: k.grace_slots || 0, displaced_slots: k.displaced_slots,
        best_rank: k.best_rank, best_grace_rank: k.best_grace_rank ?? null, best_vault_rank: k.best_vault_rank, best_vault_guest_rank: k.best_vault_guest_rank ?? null,
        ranks: k.ranks.sort((a, b) => a - b), grace_ranks: (k.grace_ranks || []).sort((a, b) => a - b),
        vault_ranks: k.vault_ranks.sort((a, b) => a - b), vault_guest_ranks: (k.vault_guest_ranks || []).sort((a, b) => a - b),
        total_saves: totalSaves, active_total_saves: activeTotalSaves,
        daily_velocity: dailyVelocity,
        delta_saves_24h: deltaSaves24h,
        gains_7d: gains7d,
        newest_pin_date: bounds.newestPinDate, oldest_pin_date: bounds.oldestPinDate,
        min_pin_age_days: bounds.minPinAgeDays, max_pin_age_days: bounds.maxPinAgeDays,
        unique_urls_count: uniqueCount, strategy, strategy_label: strategyLabel,
        serp_share_pct: Number(((k.active_slots / 50) * 100).toFixed(1)),
        is_decaying_monopoly: k.is_decaying_monopoly,
        top_slot_pin_id: topSlotRef ? topSlotRef.pin_id : null,
        top_slot_share_pct: topSlotSharePct,
        slot_refs: sortedSlotRefs
      };
    })
    .sort((a, b) => b.active_slots - a.active_slots || (b.grace_slots || 0) - (a.grace_slots || 0) || (a.best_rank || 999) - (b.best_rank || 999) || (a.best_grace_rank || 999) - (b.best_grace_rank || 999) || (a.best_vault_rank || 999) - (b.best_vault_rank || 999) || (a.best_vault_guest_rank || 999) - (b.best_vault_guest_rank || 999));
}
