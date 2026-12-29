/**
 * Global 24-Hour Algorithmic Pulse Phase C & D Payload Builders + Byte-Budget Guard (`< 280 LOC`)
 * Extracted from src/modules/pulse/service.mjs with integrated payload byte-budget enforcement.
 */

import { PULSE_MAX_PAYLOAD_BYTES } from '../../lib/cache-registry.mjs';
import { clampPgVarchar } from '../../domain/pg-payload-guards.mjs';
import { PINTEREST_INTERNAL_HOST_RE } from '../../domain/pin-intelligence-domain.mjs';
import {
  buildBreakoutAndSurgeFeeds
} from './pulse-payload-sections.mjs';

const PULSE_MIN_PAYLOAD_BYTES = 4096;

export {
  buildBreakoutAndSurgeFeeds,
  enforcePulsePayloadByteBudget as enforcePulsePayloadByteBudgetForTest
};

function stripVerbosePinFields(items) {
  if (!Array.isArray(items)) return false;
  let stripped = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if ('description' in item) {
      if (item.description !== undefined) stripped = true;
      delete item.description;
    }
    if ('alt_text' in item) {
      if (item.alt_text !== undefined) stripped = true;
      delete item.alt_text;
    }
    if (typeof item.title === 'string' && item.title.length > 105) {
      item.title = clampPgVarchar(item.title, 105);
      stripped = true;
    }
    if (Array.isArray(item.annotations) && item.annotations.length > 4) {
      item.annotations = item.annotations.slice(0, 4);
      stripped = true;
    }
    if (Array.isArray(item.visual_annotations) && item.visual_annotations.length > 4) {
      item.visual_annotations = item.visual_annotations.slice(0, 4);
      stripped = true;
    }
    if (Array.isArray(item.keywords) && item.keywords.length > 2) {
      item.keywords = item.keywords.slice(0, 2);
      stripped = true;
    }
    if (Array.isArray(item.campaigns) && item.campaigns.length > 3) {
      item.campaigns = item.campaigns.slice(0, 3);
      stripped = true;
    }
  }
  return stripped;
}

/**
 * Programmatically enforces the `< 900 KB` JSON byte budget on `/api/pulse/24h` payloads
 * and emits the exact typed `payload.truncation` telemetry contract.
 */
function enforcePulsePayloadByteBudget(payload, maxBytes = PULSE_MAX_PAYLOAD_BYTES) {
  if (!payload || typeof payload !== 'object') return payload;
  const limit = (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0)
    ? Math.max(PULSE_MIN_PAYLOAD_BYTES, Math.floor(maxBytes))
    : PULSE_MAX_PAYLOAD_BYTES;

  const breakoutTotal = Array.isArray(payload.breakout_pins) ? payload.breakout_pins.length : 0;
  const freshRocketTotal = Array.isArray(payload.fresh_rocket_pins) ? payload.fresh_rocket_pins.length : 0;
  const vaultSurgeTotal = Array.isArray(payload.vault_surge_pins) ? payload.vault_surge_pins.length : 0;
  const serpSlotsTruncated = Number(payload?.kpis?.total_active_serp_slots || 0) > 2500;

  let strippedVerboseFields = false;
  let trimRounds = 0;
  let envelopeOverflow = false;

  const syncTruncationAndMeasure = () => {
    const breakoutReturned = Array.isArray(payload.breakout_pins) ? payload.breakout_pins.length : 0;
    const freshRocketReturned = Array.isArray(payload.fresh_rocket_pins) ? payload.fresh_rocket_pins.length : 0;
    const vaultSurgeReturned = Array.isArray(payload.vault_surge_pins) ? payload.vault_surge_pins.length : 0;
    const isTruncated = Boolean(
      strippedVerboseFields ||
      breakoutReturned < breakoutTotal ||
      freshRocketReturned < freshRocketTotal ||
      vaultSurgeReturned < vaultSurgeTotal ||
      serpSlotsTruncated ||
      envelopeOverflow
    );
    payload.truncation = {
      is_truncated: isTruncated,
      stripped_verbose_fields: strippedVerboseFields,
      trim_rounds: trimRounds,
      payload_bytes: 0,
      max_bytes: limit,
      breakout_pins_total: breakoutTotal,
      breakout_pins_returned: breakoutReturned,
      fresh_rocket_pins_total: freshRocketTotal,
      fresh_rocket_pins_returned: freshRocketReturned,
      vault_surge_pins_total: vaultSurgeTotal,
      vault_surge_pins_returned: vaultSurgeReturned
    };
    const baseBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8') - 1;
    let exactBytes = baseBytes + 1;
    for (let i = 0; i < 4; i++) {
      const candidate = baseBytes + String(exactBytes).length;
      if (candidate === exactBytes) break;
      exactBytes = candidate;
    }
    payload.truncation.payload_bytes = exactBytes;
    let verified = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    for (let i = 0; i < 2 && verified !== payload.truncation.payload_bytes; i++) {
      payload.truncation.payload_bytes = verified;
      verified = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    }
    return verified;
  };

  let measuredBytes = syncTruncationAndMeasure();
  if (measuredBytes < limit) {
    return payload;
  }

  const s1 = stripVerbosePinFields(payload.breakout_pins);
  const s2 = stripVerbosePinFields(payload.fresh_rocket_pins);
  const s3 = stripVerbosePinFields(payload.vault_surge_pins);
  if (s1 || s2 || s3) {
    strippedVerboseFields = true;
    measuredBytes = syncTruncationAndMeasure();
    if (measuredBytes < limit) {
      return payload;
    }
  }

  const trimTargets = [
    () => [payload, 'vault_surge_pins'],
    () => [payload, 'fresh_rocket_pins'],
    () => [payload, 'breakout_pins']
  ];

  for (let round = 0; round < 32; round++) {
    let trimmedAny = false;
    for (const resolveTarget of trimTargets) {
      const [container, key] = resolveTarget();
      if (!container || !Array.isArray(container[key]) || container[key].length === 0) continue;
      const currentLen = container[key].length;
      const nextLen = currentLen <= 1 ? 0 : Math.floor(currentLen * 0.6);
      if (nextLen < currentLen) {
        container[key] = container[key].slice(0, nextLen);
        trimmedAny = true;
      }
    }
    if (!trimmedAny) break;
    trimRounds += 1;
    measuredBytes = syncTruncationAndMeasure();
    if (measuredBytes < limit) break;
  }

  if (measuredBytes >= limit && !payload.truncation.is_truncated) {
    envelopeOverflow = true;
    syncTruncationAndMeasure();
  }

  return payload;
}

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
