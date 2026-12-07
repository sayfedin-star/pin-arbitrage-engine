/**
 * Global 24-Hour Algorithmic Pulse Phase C & D Payload Builders (`< 485 LOC`)
 * Extracted from src/modules/pulse/service.mjs.
 *
 * Re-exports `formatPinSummary`, `buildBreakoutAndSurgeFeeds`,
 * `buildCreatorBreakouts` from `./pulse-payload-sections.mjs` and
 * `stripVerbosePinFields`, `enforcePulsePayloadByteBudget` from `./pulse-budget.mjs`.
 */

import { PULSE_MAX_PAYLOAD_BYTES } from '../../lib/cache-registry.mjs';
import {
  formatPinSummary,
  buildBreakoutAndSurgeFeeds,
  buildCreatorBreakouts
} from './pulse-payload-sections.mjs';
import {
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
} from './pulse-budget.mjs';

export {
  formatPinSummary,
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
 * Computes the 3 scalar coverage KPIs (`totalActivePinsCount`, `totalActiveSerpSlots`, `liveDomainCount`)
 * required for `/radar` executive KPIs and truncation reconciliation (`isTruncated = totalActiveSerpSlots > 2500`).
 */
export function computePulseActiveCoverage({ allActivePins = [], activeSerpRows = [] } = {}) {
  const uniqueActiveSerpPinsCount = allActivePins.filter(
    (p) => p.sources && (p.sources.includes('active_serp') || p.sources.includes('campaign_tracked'))
  ).length;
  const totalActiveSerpSlots = activeSerpRows[0]?.full_count || uniqueActiveSerpPinsCount;
  const liveDomains = new Set();
  for (let i = 0; i < allActivePins.length; i++) {
    const p = allActivePins[i];
    if (p.is_repin === true) continue;
    const hasRankedOrTrackedSurface = Array.isArray(p.sources) && (
      p.sources.includes('active_serp') ||
      p.sources.includes('campaign_tracked') ||
      p.sources.includes('vault_surge') ||
      p.sources.includes('pinarchive_winner')
    );
    if (!hasRankedOrTrackedSurface) continue;
    const dom = resolveCanonicalPulseDomain(p);
    if (dom) liveDomains.add(dom);
  }
  return {
    totalActivePinsCount: uniqueActiveSerpPinsCount,
    totalActiveSerpSlots,
    liveDomainCount: liveDomains.size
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
  domainlessViralTotalCount,
  vaultSurgeTotalCount,
  liveDomainCount,
  matviewKpis,
  breakoutPinsTop250,
  freshRocketPinsTop100,
  vaultSurgePinsFormatted,
  creatorBreakouts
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
    domainless_viral_pins_count: domainlessViralTotalCount,
    vault_surge_pins_count: vaultSurgeTotalCount,
    active_pins_24h: reconciledActivePinsWindow,
    active_domains_24h: matviewKpis?.active_domains_24h ?? liveDomainCount,
    active_creators_24h: matviewKpis?.active_creators_24h ?? breakoutCreatorsCount,
    avg_velocity_24h: reconciledPinsGaining > 0 ? Number((reconciledVelocity / reconciledPinsGaining).toFixed(2)) : 0,
    max_velocity_24h: reconciledMaxVelocity,
    total_delta_saves_24h: Math.round(reconciledVelocity)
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
    creator_breakouts: creatorBreakouts
  };

  enforcePulsePayloadByteBudget(payload, PULSE_MAX_PAYLOAD_BYTES);

  return payload;
}
