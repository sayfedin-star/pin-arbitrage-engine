/**
 * Global 24-Hour Algorithmic Pulse Phase C & D Payload Builders (`< 200 LOC`)
 * Extracted from src/modules/pulse/service.mjs.
 *
 * Re-exports `formatPinSummary`, `buildBreakoutAndSurgeFeeds` from `./pulse-payload-sections.mjs`
 * and `stripVerbosePinFields`, `enforcePulsePayloadByteBudget` from `./pulse-budget.mjs`.
 */

import { PULSE_MAX_PAYLOAD_BYTES } from '../../lib/cache-registry.mjs';
import { PINTEREST_INTERNAL_HOST_RE } from '../domains/domain-constants.mjs';
import {
  formatPinSummary,
  buildBreakoutAndSurgeFeeds
} from './pulse-payload-sections.mjs';
import {
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
} from './pulse-budget.mjs';

export {
  formatPinSummary,
  buildBreakoutAndSurgeFeeds,
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
};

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
 * Assembles the final KPI ribbon (uncapped single-pass SQL counters reconciled with active window)
 * + pure 3-lens Breakout Radar payload and enforces the 900 KB wire ceiling.
 * Stores `generated_at` inside the returned object so cached payloads produce identical Weak ETags.
 */
export function assemblePulsePayload({
  folderId,
  windowParam,
  totalActivePinsCount,
  totalActiveSerpSlots,
  pinsGainingCount,
  totalSavesVelocity,
  totalRepinsDelta,
  freshRocketCount,
  freshRocket14dCount = 0,
  domainlessViralTotalCount,
  vaultSurgeTotalCount,
  liveDomainCount,
  activeCreatorsCount = 0,
  matviewKpis,
  breakoutPinsTop250,
  freshRocketPinsTop100,
  vaultSurgePinsFormatted,
  generatedAt = null
}) {
  const reconciledTotalActiveSerpPins = matviewKpis
    ? Math.max(Number(totalActivePinsCount || 0), Number(matviewKpis.total_active_serp_pins || 0))
    : Number(totalActivePinsCount || 0);
  const reconciledTotalActiveSerpSlots = matviewKpis?.total_active_serp_slots !== undefined
    ? Math.max(Number(totalActiveSerpSlots || 0), Number(matviewKpis.total_active_serp_slots || 0))
    : Number(totalActiveSerpSlots || 0);
  const reconciledPinsGaining = matviewKpis
    ? Math.max(Number(pinsGainingCount || 0), Number(matviewKpis.pins_gaining_in_window || 0))
    : Number(pinsGainingCount || 0);
  const reconciledActivePinsWindow = matviewKpis
    ? Math.max(Number(matviewKpis.active_pins_24h || 0), reconciledPinsGaining)
    : Math.max(reconciledTotalActiveSerpPins, reconciledPinsGaining);
  const sqlWindowGain = matviewKpis
    ? Number(matviewKpis.total_window_saves_gain ?? matviewKpis.total_delta_saves_24h ?? 0)
    : 0;
  const effectiveVelocityRaw = matviewKpis
    ? Math.max(Number(totalSavesVelocity || 0), sqlWindowGain)
    : Number(totalSavesVelocity || 0);
  const reconciledVelocity = Number(effectiveVelocityRaw.toFixed(2));
  const listMaxVelocity = breakoutPinsTop250.length > 0
    ? Number(Math.max(...breakoutPinsTop250.map((p) => Number(
        windowParam !== '24h'
          ? (p.window_saves_gain ?? p.daily_save_velocity ?? 0)
          : (p.daily_save_velocity ?? p.effective_24h_gain ?? 0)
      ))).toFixed(2))
    : 0;
  const reconciledMaxVelocity = matviewKpis
    ? Math.max(listMaxVelocity, Number(matviewKpis.max_velocity_24h || 0))
    : listMaxVelocity;
  const reconciledFresh30 = matviewKpis?.fresh_rocket_pins_30d_count !== undefined
    ? Math.max(Number(freshRocketCount || 0), Number(matviewKpis.fresh_rocket_pins_30d_count || 0))
    : Number(freshRocketCount || 0);
  const reconciledFresh14 = matviewKpis?.fresh_rocket_pins_14d_count !== undefined
    ? Math.max(Number(freshRocket14dCount || 0), Number(matviewKpis.fresh_rocket_pins_14d_count || 0))
    : Number(freshRocket14dCount || 0);
  const reconciledVaultSurges = matviewKpis?.vault_surge_pins_count !== undefined
    ? Math.max(Number(vaultSurgeTotalCount || 0), Number(matviewKpis.vault_surge_pins_count || 0))
    : Number(vaultSurgeTotalCount || 0);
  const reconciledDomainless = matviewKpis?.domainless_viral_pins_count !== undefined
    ? Math.max(Number(domainlessViralTotalCount || 0), Number(matviewKpis.domainless_viral_pins_count || 0))
    : Number(domainlessViralTotalCount || 0);
  const reconciledRepinsDelta = matviewKpis?.total_24h_repins_delta !== undefined
    ? Math.max(Number(totalRepinsDelta || 0), Number(matviewKpis.total_24h_repins_delta || 0))
    : Number(totalRepinsDelta || 0);

  const kpis = {
    window: windowParam,
    total_active_serp_pins: reconciledTotalActiveSerpPins,
    total_active_serp_slots: reconciledTotalActiveSerpSlots,
    pins_gaining_24h_count: reconciledPinsGaining,
    total_24h_saves_velocity: reconciledVelocity,
    total_window_saves_gain: reconciledVelocity,
    total_24h_repins_delta: reconciledRepinsDelta,
    fresh_rocket_pins_30d_count: reconciledFresh30,
    fresh_rocket_pins_14d_count: reconciledFresh14,
    domainless_viral_pins_count: reconciledDomainless,
    vault_surge_pins_count: reconciledVaultSurges,
    active_pins_24h: reconciledActivePinsWindow,
    active_domains_24h: matviewKpis?.active_domains_24h ?? liveDomainCount,
    active_creators_24h: matviewKpis?.active_creators_24h ?? activeCreatorsCount,
    avg_velocity_24h: reconciledPinsGaining > 0 ? Number((reconciledVelocity / reconciledPinsGaining).toFixed(2)) : 0,
    max_velocity_24h: reconciledMaxVelocity,
    total_delta_saves_24h: Math.round(reconciledVelocity)
  };

  const payload = {
    success: true,
    generated_at: typeof generatedAt === 'string' && generatedAt ? generatedAt : new Date().toISOString(),
    filters: {
      folder_id: folderId || 'all',
      window: windowParam
    },
    kpis,
    breakout_pins: breakoutPinsTop250,
    fresh_rocket_pins: freshRocketPinsTop100,
    vault_surge_pins: vaultSurgePinsFormatted
  };

  enforcePulsePayloadByteBudget(payload, PULSE_MAX_PAYLOAD_BYTES);

  return payload;
}
