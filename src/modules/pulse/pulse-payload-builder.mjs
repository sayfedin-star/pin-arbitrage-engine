/**
 * Global 24-Hour Algorithmic Pulse Phase C & D Payload Builders (`< 485 LOC`)
 * Extracted from src/modules/pulse/service.mjs.
 *
 * Re-exports `formatPinSummary`, `formatMatrixPinSummary`, `buildBreakoutAndSurgeFeeds`,
 * `buildCreatorBreakouts` from `./pulse-payload-sections.mjs` and
 * `stripVerbosePinFields`, `enforcePulsePayloadByteBudget` from `./pulse-budget.mjs`.
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import { PULSE_MAX_PAYLOAD_BYTES } from '../../lib/cache-registry.mjs';
import {
  extractCleanAnnotations,
  safeNum
} from './pulse-normalizers.mjs';
import {
  formatPinSummary,
  formatMatrixPinSummary,
  buildBreakoutAndSurgeFeeds,
  buildCreatorBreakouts
} from './pulse-payload-sections.mjs';
import {
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
} from './pulse-budget.mjs';

export {
  formatPinSummary,
  formatMatrixPinSummary,
  buildBreakoutAndSurgeFeeds,
  buildCreatorBreakouts,
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
};

const PINTEREST_INTERNAL_HOST_RE = /(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;
const PLACEHOLDER_DOMAINS = new Set([
  'uploaded by user',
  'uploaded-by-user',
  'uploaded by pinner',
  'organic',
  'none',
  'null',
  'undefined',
  'unknown',
  'n/a',
  'localhost'
]);

function resolveCanonicalPulseDomain(p) {
  const cleanRaw = String(p?.clean_domain || '').trim().toLowerCase().replace(/^www\./, '');
  if (cleanRaw && !PLACEHOLDER_DOMAINS.has(cleanRaw)) {
    return PINTEREST_INTERNAL_HOST_RE.test(cleanRaw) ? null : cleanRaw;
  }
  const fallbackRaw = String(p?.domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#:].*$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
  if (fallbackRaw && !PLACEHOLDER_DOMAINS.has(fallbackRaw)) {
    return PINTEREST_INTERNAL_HOST_RE.test(fallbackRaw) ? null : fallbackRaw;
  }
  if (p?.is_hydrated === true && (p.is_linkless === true || (p.is_linkless !== false && !p.destination_url))) {
    return 'uploaded by user';
  }
  return null;
}

/**
 * Section 6: Keyword Vacuums & Multi-Keyword Pixie Bridges
 */
export function buildVacuumsAndBridges({ allActivePins, vacuumKwMap, keywordPinStats }) {
  const bridgePins = allActivePins
    .filter(p => p.overlap_count >= 2)
    .sort((a, b) => {
      const aSurging = (a.effective_24h_gain > 0) ? 1 : 0;
      const bSurging = (b.effective_24h_gain > 0) ? 1 : 0;
      if (bSurging !== aSurging) return bSurging - aSurging;
      if (b.effective_24h_gain !== a.effective_24h_gain) return b.effective_24h_gain - a.effective_24h_gain;
      const aKwCount = a.keywords ? a.keywords.length : (a.overlap_count || 0);
      const bKwCount = b.keywords ? b.keywords.length : (b.overlap_count || 0);
      if (bKwCount !== aKwCount) return bKwCount - aKwCount;
      return (b.daily_save_velocity || 0) - (a.daily_save_velocity || 0);
    })
    .slice(0, 150)
    .map(formatPinSummary);

  let totalVacuumTop10_24h = 0;
  const decodedPinIds = new Set((allActivePins || []).filter(isWireDecoded).map((p) => String(p.pin_id)));
  const keywordVacuumOpportunities = Array.from(vacuumKwMap.values())
    .map(v => {
      const top10_24h = v.displaced_top10_24h_count;
      totalVacuumTop10_24h += top10_24h;
      const count24h = v.displaced_24h_count;
      const top10_7d = v.displaced_top10_7d_count;

      const kwStats = keywordPinStats.get(v.keyword_id) || {
        active_pins_count: 0,
        total_velocity: 0,
        top_pin: null
      };

      const vacuumScore = (top10_24h * 15) + (count24h * 5) + (top10_7d * 2);
      let urgency = 'STABLE';
      if (top10_24h >= 2) urgency = 'CRITICAL_VACUUM';
      else if (top10_24h >= 1) urgency = 'HIGH_VACUUM';
      else if (count24h >= 3) urgency = 'MODERATE_CHURN';

      return {
        keyword_id: v.keyword_id,
        keyword_text: decodeWireTextOnce(v.keyword_text || '', isWireDecoded(v)),
        displaced_24h_count: count24h,
        displaced_top10_24h_count: top10_24h,
        displaced_top10_7d_count: top10_7d,
        active_pins_count: kwStats.active_pins_count,
        avg_velocity: kwStats.active_pins_count > 0 ? Number((safeNum(kwStats.total_velocity) / kwStats.active_pins_count).toFixed(2)) : 0,
        top_pin: kwStats.top_pin ? (() => {
          const tp = kwStats.top_pin;
          const tpDec = isWireDecoded(tp) || decodedPinIds.has(String(tp.pin_id));
          return {
            ...tp,
            ...(tp.title != null ? { title: decodeWireTextOnce(tp.title, tpDec) } : {}),
            ...(tp.image_url != null ? { image_url: tpDec ? toSafePrimitiveString(tp.image_url) : (sanitizeHttpUrl(toSafePrimitiveString(tp.image_url), { allowRelative: false }) || '') } : {}),
            ...(tp.destination_url != null ? { destination_url: tpDec ? toSafePrimitiveString(tp.destination_url) : (sanitizeDestinationUrl(toSafePrimitiveString(tp.destination_url)) || '') } : {}),
            save_count: safeNum(tp.save_count),
            daily_save_velocity: safeNum(tp.daily_save_velocity)
          };
        })() : null,
        vacuum_score: vacuumScore,
        urgency
      };
    })
    .sort((a, b) => {
      if (b.vacuum_score !== a.vacuum_score) return b.vacuum_score - a.vacuum_score;
      return b.displaced_top10_24h_count - a.displaced_top10_24h_count;
    })
    .slice(0, 20);

  return {
    bridgePins,
    keywordVacuumOpportunities,
    totalVacuumTop10_24h
  };
}

/**
 * Section 7: Hidden Gems Telemetry (Winning Boards, Vacuum Hijacks, Domainless Virals,
 * Creation Methods, Color Palette, Top Arbitrage Domains)
 */
export function buildHiddenGemsTelemetry({
  boardStatsMap,
  vacuumHijackCandidates,
  domainlessViralCandidates,
  allActivePins,
  activeSerpRows,
  creationMethodMap,
  colorStatsMap,
  domainRollups,
  windowParam
}) {
  const decodedBoards = new Set((allActivePins || []).filter(isWireDecoded).map((p) => p.board_name).filter(Boolean));
  const winningBoards = Array.from(boardStatsMap.values())
    .map(b => ({
      board_name: decodeWireTextOnce(b.board_name || '', isWireDecoded(b) || decodedBoards.has(b.board_name)),
      creator_username: b.creator_username,
      pin_count: b.pin_count,
      total_velocity: Number(b.total_velocity.toFixed(2)),
      total_saves: b.total_saves,
      avg_velocity: b.pin_count > 0 ? Number((b.total_velocity / b.pin_count).toFixed(2)) : 0
    }))
    .sort((a, b) => {
      if (b.total_velocity !== a.total_velocity) return b.total_velocity - a.total_velocity;
      return b.pin_count - a.pin_count;
    })
    .slice(0, 10);

  const vacuumHijackPins = vacuumHijackCandidates.slice(0, 25).map(formatPinSummary);
  const domainlessViralPins = domainlessViralCandidates.slice(0, 100).map(formatPinSummary);

  const uniqueActiveSerpPinsCount = allActivePins.filter(p => p.sources && (p.sources.includes('active_serp') || p.sources.includes('campaign_tracked'))).length;
  const totalActiveSerpSlots = activeSerpRows[0]?.full_count || uniqueActiveSerpPinsCount;
  const totalActivePinsCount = uniqueActiveSerpPinsCount;
  const allActivePinsLen = Array.isArray(allActivePins) ? allActivePins.length : 0;
  const creationMethodBreakdown = Array.from(creationMethodMap.values())
    .map(cm => ({
      method: cm.method,
      pin_count: cm.pin_count,
      total_velocity: Number(cm.total_velocity.toFixed(2)),
      pct_of_active_serp: allActivePinsLen > 0 ? Number(((cm.pin_count / allActivePinsLen) * 100).toFixed(1)) : 0
    }))
    .sort((a, b) => b.pin_count - a.pin_count);

  const dominantColorPalette = Array.from(colorStatsMap.values())
    .map(c => ({
      color: c.color,
      pin_count: c.pin_count,
      count: c.pin_count,
      total_velocity: Number(c.total_velocity.toFixed(2)),
      avg_velocity: c.pin_count > 0 ? Number((c.total_velocity / c.pin_count).toFixed(2)) : 0,
      matching_pins: (c.matchingPins || []).slice(0, 3).map(formatMatrixPinSummary)
    }))
    .sort((a, b) => {
      const aMulti = a.pin_count >= 2 ? 1 : 0;
      const bMulti = b.pin_count >= 2 ? 1 : 0;
      if (bMulti !== aMulti) return bMulti - aMulti;
      if (b.total_velocity !== a.total_velocity) return b.total_velocity - a.total_velocity;
      return b.pin_count - a.pin_count;
    })
    .slice(0, 12);

  const domainRollupLookup = new Map();
  for (const dr of (domainRollups || [])) {
    if (dr && dr.domain) domainRollupLookup.set(String(dr.domain).toLowerCase(), dr);
  }

  const liveDomainMap = new Map();
  for (let i = 0; i < allActivePins.length; i++) {
    const p = allActivePins[i];
    if (p.is_repin === true) continue;
    // Prevent unranked creator_feed-only catalog pins from polluting top_arbitrage_domains
    const hasRankedOrTrackedSurface = Array.isArray(p.sources) && (
      p.sources.includes('active_serp') ||
      p.sources.includes('campaign_tracked') ||
      p.sources.includes('vault_surge') ||
      p.sources.includes('pinarchive_winner')
    );
    if (!hasRankedOrTrackedSurface) continue;

    const dom = resolveCanonicalPulseDomain(p);
    if (!dom) continue;

    let dEntry = liveDomainMap.get(dom);
    if (!dEntry) {
      dEntry = {
        domain: dom,
        total_pins: 0,
        active_serp_pins: 0,
        top10_pins: 0,
        total_saves: 0,
        total_velocity: 0,
        total_repins_delta: 0,
        kwSet: new Set(),
        matchingPins: []
      };
      liveDomainMap.set(dom, dEntry);
    }
    dEntry.total_pins++;
    if (p.sources && (p.sources.includes('active_serp') || p.sources.includes('campaign_tracked'))) dEntry.active_serp_pins++;
    if (p.best_rank != null && p.best_rank <= 10) dEntry.top10_pins++;
    dEntry.total_saves += (p.save_count || 0);
    const pinVel = (windowParam !== '24h' && p.window_saves_gain > 0)
      ? p.window_saves_gain
      : (p.daily_save_velocity > 0 ? p.daily_save_velocity : p.effective_24h_gain);
    dEntry.total_velocity += (pinVel || 0);
    dEntry.total_repins_delta += (p.delta_repins_24h || 0);
    for (let ki = 0; ki < (p.keywords || []).length; ki++) {
      dEntry.kwSet.add(p.keywords[ki].keyword_id);
    }
    if (dEntry.matchingPins.length < 6 && p.image_url) {
      dEntry.matchingPins.push(p);
    }
  }

  const topArbitrageDomains = Array.from(liveDomainMap.values())
    .map(d => {
      const rollup = domainRollupLookup.get(d.domain) || {};
      const totalVel = Number(d.total_velocity.toFixed(2));
      const avgVel = d.total_pins > 0 ? Number((d.total_velocity / d.total_pins).toFixed(2)) : Number(rollup.avg_velocity || 0);
      return {
        domain: d.domain,
        label: d.domain,
        total_pins: d.total_pins,
        pin_count: d.total_pins,
        active_serp_pins: d.active_serp_pins,
        top10_pins: d.top10_pins,
        keywords_count: d.kwSet.size,
        visibility_score: Number(rollup.visibility_score || (d.top10_pins * 10 + d.active_serp_pins * 2)),
        total_saves: d.total_saves,
        total_velocity: totalVel,
        avg_velocity: avgVel,
        total_repins_delta: d.total_repins_delta,
        ad_network: rollup.ad_network || 'unchecked',
        age_days: Number(rollup.age_days || 0),
        ...(rollup.age_years != null ? { age_years: Number(rollup.age_years) } : {}),
        arbitrage_score: Number(rollup.arbitrage_score || totalVel),
        matching_pins: d.matchingPins.slice(0, 3).map(formatMatrixPinSummary)
      };
    })
    .sort((a, b) => {
      if (b.total_velocity !== a.total_velocity) return b.total_velocity - a.total_velocity;
      if (b.total_repins_delta !== a.total_repins_delta) return b.total_repins_delta - a.total_repins_delta;
      return b.total_saves - a.total_saves;
    })
    .slice(0, 25);

  return {
    winningBoards,
    vacuumHijackPins,
    domainlessViralPins,
    creationMethodBreakdown,
    dominantColorPalette,
    topArbitrageDomains,
    totalActivePinsCount,
    totalActiveSerpSlots,
    liveDomainCount: liveDomainMap.size
  };
}

/**
 * Assembles the final KPI ribbon (reconciled 1-to-1 with returned lists & active window)
 * + full Pulse payload and enforces the 900 KB wire ceiling.
 */
export function assemblePulsePayload({
  folderId,
  windowParam,
  minAudience,
  totalActivePinsCount,
  totalActiveSerpSlots,
  pinsGainingCount,
  totalSavesVelocity,
  totalRepinsDelta,
  freshRocketCount,
  breakoutCreatorsCount,
  bridgePinsCount,
  sharedCapsulesCount,
  totalVacuumTop10_24h,
  domainlessViralTotalCount,
  vaultSurgeTotalCount,
  liveDomainCount,
  matviewKpis,
  breakoutPinsTop250,
  freshRocketPinsTop100,
  vaultSurgePinsFormatted,
  paWinners,
  singleAnnotations,
  pairCrossovers,
  tripletCrossovers,
  guidedCapsuleCrossovers,
  creatorBreakouts,
  bridgePins,
  keywordVacuumOpportunities,
  winningBoards,
  vacuumHijackPins,
  domainlessViralPins,
  creationMethodBreakdown,
  dominantColorPalette,
  topArbitrageDomains
}) {
  const isTruncated = Number(totalActiveSerpSlots || 0) > 2500;
  const reconciledTotalActiveSerpPins = Math.max(
    Number(totalActivePinsCount || 0),
    Number(matviewKpis?.total_active_serp_pins || 0)
  );
  const reconciledPinsGaining = isTruncated
    ? Math.max(Number(pinsGainingCount || 0), Number(matviewKpis?.pins_gaining_in_window || 0))
    : Number(pinsGainingCount || 0);
  const reconciledActivePinsWindow = matviewKpis
    ? Math.max(Number(matviewKpis.active_pins_24h || 0), reconciledPinsGaining)
    : Math.max(reconciledTotalActiveSerpPins, reconciledPinsGaining);
  const effectiveVelocityRaw = isTruncated
    ? Math.max(Number(totalSavesVelocity || 0), Number(matviewKpis?.total_delta_saves_24h || 0))
    : Number(totalSavesVelocity || 0);
  const reconciledVelocity = Number(effectiveVelocityRaw.toFixed(2));
  const listMaxVelocity = breakoutPinsTop250.length > 0
    ? Number(Math.max(...breakoutPinsTop250.map((p) => Number(
        windowParam !== '24h'
          ? (p.window_saves_gain ?? p.daily_save_velocity ?? 0)
          : (p.daily_save_velocity ?? p.effective_24h_gain ?? 0)
      ))).toFixed(2))
    : 0;
  const reconciledMaxVelocity = isTruncated
    ? Math.max(listMaxVelocity, Number(matviewKpis?.max_velocity_24h || 0))
    : listMaxVelocity;

  const kpis = {
    window: windowParam,
    total_active_serp_pins: reconciledTotalActiveSerpPins,
    total_active_serp_slots: totalActiveSerpSlots,
    pins_gaining_24h_count: reconciledPinsGaining,
    total_24h_saves_velocity: reconciledVelocity,
    total_window_saves_gain: reconciledVelocity,
    total_24h_repins_delta: totalRepinsDelta,
    fresh_rocket_pins_14d_count: freshRocketCount,
    breakout_creators_count: breakoutCreatorsCount,
    multi_keyword_bridge_pins_count: bridgePinsCount,
    shared_guided_capsules_count: sharedCapsulesCount,
    serp_vacuum_top10_24h_count: totalVacuumTop10_24h,
    domainless_viral_pins_count: domainlessViralTotalCount,
    vault_surge_pins_count: vaultSurgeTotalCount,
    active_pins_24h: reconciledActivePinsWindow,
    active_domains_24h: matviewKpis?.active_domains_24h ?? liveDomainCount,
    active_creators_24h: matviewKpis?.active_creators_24h ?? breakoutCreatorsCount,
    avg_velocity_24h: reconciledPinsGaining > 0 ? Number((reconciledVelocity / reconciledPinsGaining).toFixed(2)) : 0,
    max_velocity_24h: reconciledMaxVelocity,
    total_delta_saves_24h: Math.round(reconciledVelocity),
    matview_refreshed_at: matviewKpis?.refreshed_at ?? null,
    from_matview: Boolean(matviewKpis?.from_matview)
  };

  const payload = {
    success: true,
    generated_at: new Date().toISOString(),
    filters: {
      folder_id: folderId || 'all',
      window: windowParam,
      min_audience: minAudience
    },
    kpis,
    breakout_pins: breakoutPinsTop250,
    fresh_rocket_pins: freshRocketPinsTop100,
    vault_surge_pins: vaultSurgePinsFormatted,
    pinarchive_winners: paWinners.slice(0, 10).map((p) => {
      const pDec = isWireDecoded(p);
      return {
        pin_id: p.pin_id,
        account_username: p.account_username || '',
        title: decodeWireTextOnce(p.title || '', pDec).slice(0, 105),
        link: pDec ? toSafePrimitiveString(p.link) : (sanitizeDestinationUrl(toSafePrimitiveString(p.link)) || ''),
        domain: p.domain || '',
        board_name: decodeWireTextOnce(p.board_name || '', pDec),
        image_url: pDec ? toSafePrimitiveString(p.image_url) : (sanitizeHttpUrl(toSafePrimitiveString(p.image_url), { allowRelative: false }) || ''),
        dominant_color: p.dominant_color || null,
        saves: Number(p.saves || 0),
        repins: Number(p.repins || 0),
        comments: Number(p.comments || 0),
        velocity: Number(p.velocity || 0),
        annotations: extractCleanAnnotations(p.annotations).slice(0, 4),
        created_at_pinterest: p.created_at_pinterest || null,
        first_seen_at: p.first_seen_at || null,
        last_updated_at: p.last_updated_at || null
      };
    }),
    annotation_crossovers: {
      single_annotations: singleAnnotations,
      pair_crossovers: pairCrossovers,
      triplet_crossovers: tripletCrossovers
    },
    guided_capsule_crossovers: guidedCapsuleCrossovers,
    creator_breakouts: creatorBreakouts,
    keyword_vacuums_and_bridges: {
      bridge_pins: bridgePins,
      keyword_vacuum_opportunities: keywordVacuumOpportunities
    },
    hidden_gems_telemetry: {
      winning_boards: winningBoards,
      vacuum_hijack_pins: vacuumHijackPins,
      domainless_viral_pins: domainlessViralPins,
      creation_method_breakdown: creationMethodBreakdown,
      dominant_color_palette: dominantColorPalette,
      top_arbitrage_domains: topArbitrageDomains
    }
  };

  enforcePulsePayloadByteBudget(payload, PULSE_MAX_PAYLOAD_BYTES);

  return payload;
}
