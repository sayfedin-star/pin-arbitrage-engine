/**
 * src/modules/pulse/pulse-budget.mjs
 *
 * Wire byte-budget guard (`< 900 KiB`) for `/api/pulse/24h` payloads.
 * Extracted from `src/modules/pulse/pulse-payload-builder.mjs` to enforce `< 485 LOC`.
 */

import { PULSE_MAX_PAYLOAD_BYTES } from '../../lib/cache-registry.mjs';

export function stripVerbosePinFields(items) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if ('description' in item) delete item.description;
    if ('alt_text' in item) delete item.alt_text;
    if (typeof item.title === 'string' && item.title.length > 105) {
      item.title = item.title.slice(0, 105);
    }
    if (Array.isArray(item.annotations) && item.annotations.length > 4) {
      item.annotations = item.annotations.slice(0, 4);
    }
    if (Array.isArray(item.visual_annotations) && item.visual_annotations.length > 4) {
      item.visual_annotations = item.visual_annotations.slice(0, 4);
    }
    if (Array.isArray(item.keywords) && item.keywords.length > 2) {
      item.keywords = item.keywords.slice(0, 2);
    }
  }
}

/**
 * Programmatically enforces the `< 900 KB` JSON byte budget on `/api/pulse/24h` payloads.
 */
export function enforcePulsePayloadByteBudget(payload, maxBytes = PULSE_MAX_PAYLOAD_BYTES) {
  if (!payload || typeof payload !== 'object') return payload;
  const limit = Math.max(1024, Number(maxBytes) || PULSE_MAX_PAYLOAD_BYTES);

  const measureBytes = () => Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (measureBytes() < limit) {
    return payload;
  }

  stripVerbosePinFields(payload.breakout_pins);
  stripVerbosePinFields(payload.fresh_rocket_pins);
  stripVerbosePinFields(payload.vault_surge_pins);
  stripVerbosePinFields(payload.pinarchive_winners);
  stripVerbosePinFields(payload.keyword_vacuums_and_bridges?.bridge_pins);
  stripVerbosePinFields(payload.hidden_gems_telemetry?.vacuum_hijack_pins);
  stripVerbosePinFields(payload.hidden_gems_telemetry?.domainless_viral_pins);
  if (Array.isArray(payload.creator_breakouts)) {
    for (const cb of payload.creator_breakouts) {
      if (Array.isArray(cb?.driver_pins)) stripVerbosePinFields(cb.driver_pins);
    }
  }
  if (measureBytes() < limit) {
    return payload;
  }

  const trimTargets = [
    () => [payload.hidden_gems_telemetry, 'vacuum_hijack_pins'],
    () => [payload.hidden_gems_telemetry, 'domainless_viral_pins'],
    () => [payload.keyword_vacuums_and_bridges, 'bridge_pins'],
    () => [payload.keyword_vacuums_and_bridges, 'keyword_vacuum_opportunities'],
    () => [payload.annotation_crossovers, 'triplet_crossovers'],
    () => [payload.annotation_crossovers, 'pair_crossovers'],
    () => [payload.annotation_crossovers, 'single_annotations'],
    () => [payload, 'guided_capsule_crossovers'],
    () => [payload.hidden_gems_telemetry, 'winning_boards'],
    () => [payload.hidden_gems_telemetry, 'top_arbitrage_domains'],
    () => [payload, 'vault_surge_pins'],
    () => [payload, 'fresh_rocket_pins'],
    () => [payload, 'creator_breakouts'],
    () => [payload, 'pinarchive_winners'],
    () => [payload, 'breakout_pins']
  ];

  for (let round = 0; round < 16; round++) {
    if (measureBytes() < limit) break;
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
  }

  if (payload.kpis && Array.isArray(payload.creator_breakouts)) {
    payload.kpis.breakout_creators_count = payload.creator_breakouts.length;
  }

  return payload;
}
