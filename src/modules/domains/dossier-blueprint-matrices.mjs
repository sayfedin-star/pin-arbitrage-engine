/**
 * src/modules/domains/dossier-blueprint-matrices.mjs
 *
 * Money URL / Upload Board creative multiplier grouping and Keyword Monopoly carpet-bombing matrix
 * builders for Domain Deep Dossiers, projecting zero-404 creator status flags across Surfaces 5 & 6.
 */

import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { detectMarketingAngle } from './dossier-blueprint-analytics.mjs';
import { resolveCreatorStatusFlags } from './domain-creator-status.mjs';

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
    const hasMeasuredVel = p.velocity !== null && p.velocity !== undefined && Number.isFinite(Number(p.velocity));
    const measuredVel = hasMeasuredVel ? Math.max(0, Number(p.velocity)) : 0;

    if (p.creator_username && accountsMap.has(p.creator_username)) {
      const acc = accountsMap.get(p.creator_username);
      acc.pins_count++;
      acc.total_saves += p.saves;
      if (hasMeasuredVel) {
        acc.measured_velocity_pins = (acc.measured_velocity_pins || 0) + 1;
        acc.daily_velocity += measuredVel;
      }
      acc.gains_7d += Number(p.gains_7d || 0);
      if (p.best_rank !== null && p.best_rank <= 10) acc.top10_count++;
    }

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
          sample_url: isOrganicVault
            ? null
            : (p.destination_url || `https://${cleanDomain}${slugKey}`),
          pins_count: 0,
          active_pins_count: 0,
          vault_pins_count: 0,
          total_saves: 0,
          total_repins: 0,
          total_comments: 0,
          total_shares: 0,
          total_reactions: 0,
          url_global_saves: null,
          daily_velocity: 0,
          measured_velocity_pins: 0,
          delta_saves_24h: 0,
          delta_repins_24h: 0,
          gains_5d: 0,
          gains_7d: 0,
          gains_10d: 0,
          gains_15d: 0,
          best_rank: null,
          best_vault_rank: null,
          keywords_set: new Set(),
          pins: [],
          angles_targeted: new Set()
        });
      }
      const uGroup = urlGroupsMap.get(slugKey);
      uGroup.pins_count++;
      if (p.best_rank !== null) uGroup.active_pins_count++;
      else if (p.is_displaced) uGroup.vault_pins_count++;
      uGroup.total_saves += p.saves;
      uGroup.total_repins += Number(p.repins || 0);
      uGroup.total_comments += Number(p.comments || 0);
      uGroup.total_shares += Number(p.shares || 0);
      uGroup.total_reactions += Number(p.reactions || 0);
      if (p.url_global_saves && (!uGroup.url_global_saves || p.url_global_saves > uGroup.url_global_saves)) {
        uGroup.url_global_saves = p.url_global_saves;
      }
      if (hasMeasuredVel) {
        uGroup.measured_velocity_pins++;
        uGroup.daily_velocity += measuredVel;
      }
      uGroup.delta_saves_24h += Number(p.delta_saves_24h || 0);
      uGroup.delta_repins_24h += Number(p.delta_repins_24h || 0);
      uGroup.gains_5d += Number(p.gains_5d || 0);
      uGroup.gains_7d += Number(p.gains_7d || 0);
      uGroup.gains_10d += Number(p.gains_10d || 0);
      uGroup.gains_15d += Number(p.gains_15d || 0);

      if (p.best_rank !== null && (uGroup.best_rank === null || p.best_rank < uGroup.best_rank)) uGroup.best_rank = p.best_rank;
      if (p.best_vault_rank !== null && (uGroup.best_vault_rank === null || p.best_vault_rank < uGroup.best_vault_rank)) uGroup.best_vault_rank = p.best_vault_rank;
      for (const sa of p.serp_appearances) {
        if (sa.keyword_name) uGroup.keywords_set.add(sa.keyword_name);
      }

      const pinLocalKeywords = Array.isArray(p.serp_appearances)
        ? p.serp_appearances.map((sa) => sa.keyword_name).filter(Boolean)
        : [];
      const angleInfo = detectMarketingAngle({
        title: p.title,
        keywords: pinLocalKeywords,
        annotations: p.visual_annotations,
        alreadyDecoded: isWireDecoded(p)
      });
      uGroup.angles_targeted.add(angleInfo.angle);

      if (!uGroup.pins.some((existing) => String(existing.pin_id) === String(p.pin_id))) {
        const primarySa = Array.isArray(p.serp_appearances) && p.serp_appearances.length > 0
          ? (p.serp_appearances.find((sa) => !sa.is_displaced) || p.serp_appearances[0])
          : null;
        uGroup.pins.push({
          pin_id: p.pin_id,
          title: p.title,
          image_url: p.image_url,
          saves: p.saves,
          repins: p.repins,
          comments: p.comments,
          shares: p.shares,
          reactions: p.reactions,
          url_global_saves: p.url_global_saves,
          velocity: p.velocity,
          delta_saves_24h: p.delta_saves_24h,
          delta_repins_24h: p.delta_repins_24h,
          gains_5d: p.gains_5d,
          gains_7d: p.gains_7d,
          gains_10d: p.gains_10d,
          gains_15d: p.gains_15d,
          best_rank: p.best_rank,
          best_vault_rank: p.best_vault_rank,
          last_known_rank: primarySa?.rank_position || primarySa?.last_known_rank || null,
          primary_keyword: primarySa?.keyword_name || '',
          primary_keyword_slug: primarySa?.keyword_slug || (primarySa?.keyword_name ? toCanonicalKeywordSlug(primarySa.keyword_name) : ''),
          keywords_count: Array.isArray(p.serp_appearances) ? p.serp_appearances.length : 0,
          serp_appearances: p.serp_appearances,
          creator_username: p.creator_username,
          creator_is_tracked_in_workspace: creatorStatus.is_tracked_in_workspace,
          creator_is_personal_account: creatorStatus.is_personal_account,
          dominant_color: p.dominant_color,
          created_at_pinterest: p.created_at_pinterest,
          pin_age_days: p.pin_age_days,
          first_seen_at: p.first_seen_at,
          creation_method: p.creation_method,
          is_video: p.is_video,
          is_vulnerable: p.is_vulnerable,
          vulnerability_score: p.vulnerability_score,
          is_displaced: Boolean(p.is_displaced && p.best_rank === null),
          detected_angle: angleInfo.angle,
          intent_tag: angleInfo.intent_tag,
          badge_color: angleInfo.badge_color
        });
      }
    }

    const finalized = {
      ...p,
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
    return b.saves - a.saves;
  });

  const moneyUrls = Array.from(urlGroupsMap.values())
    .map((u) => {
      const pinDates = u.pins
        .map((p) => (p.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : null))
        .filter((t) => t !== null && isFinite(t));
      const newestPinDate = pinDates.length > 0 ? new Date(Math.max(...pinDates)).toISOString() : null;
      const oldestPinDate = pinDates.length > 0 ? new Date(Math.min(...pinDates)).toISOString() : null;
      const pinAges = u.pins.map((p) => p.pin_age_days).filter((d) => d !== null && Number.isFinite(d));
      return {
        clean_slug: u.clean_slug,
        ...(u.is_upload_board ? { board_name: u.board_name, is_upload_board: true } : { is_upload_board: false }),
        sample_url: u.sample_url,
        pins_count: u.pins_count,
        active_pins_count: u.active_pins_count,
        vault_pins_count: u.vault_pins_count,
        total_saves: u.total_saves,
        total_repins: u.total_repins,
        total_comments: u.total_comments,
        total_shares: u.total_shares,
        total_reactions: u.total_reactions,
        url_global_saves: u.url_global_saves,
        daily_velocity: u.measured_velocity_pins > 0 ? Number(u.daily_velocity.toFixed(1)) : null,
        delta_saves_24h: u.delta_saves_24h,
        delta_repins_24h: u.delta_repins_24h,
        gains_5d: u.gains_5d,
        gains_7d: u.gains_7d,
        gains_10d: u.gains_10d,
        gains_15d: u.gains_15d,
        best_rank: u.best_rank,
        best_vault_rank: u.best_vault_rank,
        keywords: Array.from(u.keywords_set),
        created_at_pinterest: newestPinDate,
        newest_pin_date: newestPinDate,
        oldest_pin_date: oldestPinDate,
        min_pin_age_days: pinAges.length > 0 ? Math.min(...pinAges) : null,
        max_pin_age_days: pinAges.length > 0 ? Math.max(...pinAges) : null,
        angles_targeted: Array.from(u.angles_targeted),
        angle_multiplier: u.angles_targeted.size,
        is_vulnerable: u.pins.some((p) => p.is_vulnerable),
        pins: u.pins.sort((a, b) => b.saves - a.saves)
      };
    })
    .sort((a, b) => b.pins_count - a.pins_count || b.total_saves - a.total_saves);

  return { allPins, urlGroupsMap, moneyUrls };
}

export function buildKeywordMonopolyMatrix(keywordMatrixMap, { creatorStatusMap = null } = {}) {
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

      const enrichedSlots = k.slots_detail.map((slot) => {
        const st = resolveCreatorStatusFlags(slot.creator_username, creatorStatusMap);
        return {
          ...slot,
          creator_is_tracked_in_workspace: st.is_tracked_in_workspace,
          creator_is_personal_account: st.is_personal_account
        };
      });
      const sortedSlots = enrichedSlots.sort((a, b) => (a.rank_position || 999) - (b.rank_position || 999) || (a.last_known_rank || 999) - (b.last_known_rank || 999) || b.saves - a.saves);
      const activeSlotsPool = sortedSlots.filter((s) => !s.is_displaced && s.rank_position != null);
      const candidatePool = activeSlotsPool.length > 0 ? activeSlotsPool : sortedSlots;
      const topSlot = candidatePool.reduce((max, s) => (s.saves > (max?.saves || 0) ? s : max), candidatePool[0] || null);
      const shareDenom = activeSlotsPool.length > 0 ? Math.max(1, k.active_total_saves) : Math.max(1, k.total_saves);
      const topSlotSharePct = topSlot ? Math.round((topSlot.saves / shareDenom) * 100) : 0;

      const slotDates = sortedSlots
        .map((s) => (s.created_at_pinterest ? new Date(s.created_at_pinterest).getTime() : null))
        .filter((t) => t !== null && isFinite(t));
      const newestPinDate = slotDates.length > 0 ? new Date(Math.max(...slotDates)).toISOString() : null;
      const oldestPinDate = slotDates.length > 0 ? new Date(Math.min(...slotDates)).toISOString() : null;
      const slotAges = sortedSlots.map((s) => s.pin_age_days).filter((d) => d !== null && Number.isFinite(d));

      return {
        keyword_id: k.keyword_id,
        keyword_name: k.keyword_name,
        keyword_slug: k.keyword_slug || toCanonicalKeywordSlug(k.keyword_name),
        active_slots: k.active_slots,
        displaced_slots: k.displaced_slots,
        best_rank: k.best_rank,
        best_vault_rank: k.best_vault_rank,
        ranks: k.ranks.sort((a, b) => a - b),
        vault_ranks: k.vault_ranks.sort((a, b) => a - b),
        total_saves: k.total_saves,
        active_total_saves: k.active_total_saves,
        daily_velocity: (k.measured_velocity_pins || 0) > 0 ? Number(k.daily_velocity.toFixed(1)) : null,
        delta_saves_24h: k.delta_saves_24h,
        gains_7d: k.gains_7d,
        newest_pin_date: newestPinDate,
        oldest_pin_date: oldestPinDate,
        min_pin_age_days: slotAges.length > 0 ? Math.min(...slotAges) : null,
        max_pin_age_days: slotAges.length > 0 ? Math.max(...slotAges) : null,
        unique_urls_count: uniqueCount,
        strategy,
        strategy_label: strategyLabel,
        serp_share_pct: Number(((k.active_slots / 50) * 100).toFixed(1)),
        is_decaying_monopoly: k.is_decaying_monopoly,
        top_slot_attribution: topSlot,
        top_slot_share_pct: topSlotSharePct,
        slots: sortedSlots
      };
    })
    .sort((a, b) => b.active_slots - a.active_slots || (a.best_rank || 999) - (b.best_rank || 999) || (a.best_vault_rank || 999) - (b.best_vault_rank || 999));
}
