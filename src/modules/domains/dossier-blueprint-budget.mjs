/**
 * src/modules/domains/dossier-blueprint-budget.mjs
 *
 * Deterministic `< 65 KB` (`< 65 * 1024` UTF-8 bytes) wire-budget enforcer for
 * normalized Domain Deep Dossier responses. Preserves executive `summary` KPIs,
 * `age_info`, `ad_info`, `#1 Money URL` + surviving top `money_urls` /
 * `keyword_monopoly` representative pins, and `pin_ids` / `slot_refs` integrity.
 */

import { WIRE_BUDGET_BYTES, measureUtf8JsonBytes } from '../../lib/wire-budget.mjs';

const DOSSIER_WIRE_BUDGET_BYTES = WIRE_BUDGET_BYTES;

function compactRankedPin(pin, { maxTitle = 0, maxAnns = 4, maxSerp = 6, stripText = true } = {}) {
  if (!pin || typeof pin !== 'object') return pin;
  const out = { ...pin };
  if (stripText) {
    delete out.description;
    delete out.alt_text;
    delete out.first_discovered_at;
    delete out.domain_official_user;
    delete out.pillars;
    delete out.has_alt_text;
    delete out.raw_saves;
    delete out.repin_velocity;
    delete out.vulnerability_score;
    delete out.creator_display_name;
  }
  if (maxTitle > 0 && typeof out.title === 'string' && out.title.length > maxTitle) {
    out.title = out.title.slice(0, maxTitle - 1).trimEnd() + '\u2026';
  }
  if (Array.isArray(out.visual_annotations) && out.visual_annotations.length > maxAnns) {
    out.visual_annotations = out.visual_annotations.slice(0, maxAnns);
  }
  if (Array.isArray(out.serp_appearances) && out.serp_appearances.length > maxSerp) {
    out.serp_appearances = out.serp_appearances.slice(0, maxSerp);
  }
  return out;
}

function resolveSurvivingTopSlot(k, slotRefs, livePinById) {
  const existingTopId = k.top_slot_pin_id != null ? String(k.top_slot_pin_id) : '';
  if (existingTopId && slotRefs.some((r) => String(r.pin_id) === existingTopId)) {
    return {
      top_slot_pin_id: existingTopId,
      top_slot_share_pct: k.top_slot_share_pct
    };
  }
  const activePool = slotRefs.filter((r) => !r.is_displaced && r.rank_position != null);
  const candidatePool = activePool.length > 0 ? activePool : slotRefs;
  let bestRef = candidatePool[0] || null;
  let bestSaves = bestRef ? Number(livePinById.get(String(bestRef.pin_id))?.saves || 0) : -1;
  for (let i = 1; i < candidatePool.length; i++) {
    const ref = candidatePool[i];
    const saves = Number(livePinById.get(String(ref.pin_id))?.saves || 0);
    if (saves > bestSaves) {
      bestRef = ref;
      bestSaves = saves;
    }
  }
  if (!bestRef) return { top_slot_pin_id: null, top_slot_share_pct: 0 };
  const denom = activePool.length > 0
    ? Math.max(1, Number(k.active_total_saves || k.total_saves || 1))
    : Math.max(1, Number(k.total_saves || 1));
  return {
    top_slot_pin_id: String(bestRef.pin_id),
    top_slot_share_pct: Math.min(100, Math.round((Math.max(0, bestSaves) / denom) * 100))
  };
}

function isBetterRepPin(candidate, currentBest) {
  if (!currentBest) return true;
  const candActive = candidate.best_rank !== null && candidate.best_rank !== undefined && !candidate.is_displaced;
  const bestActive = currentBest.best_rank !== null && currentBest.best_rank !== undefined && !currentBest.is_displaced;
  if (candActive !== bestActive) return candActive;
  return Number(candidate.saves || 0) > Number(currentBest.saves || 0);
}

function pickMoneyUrlRepPinId(u, pinById, selectedIds) {
  if (!u || !Array.isArray(u.pin_ids)) return null;
  for (const rawId of u.pin_ids) {
    const id = String(rawId || '');
    if (id && selectedIds.has(id)) return id;
  }
  let bestId = null;
  let bestPin = null;
  for (const rawId of u.pin_ids) {
    const id = String(rawId || '');
    const pin = pinById.get(id);
    if (!pin) continue;
    if (isBetterRepPin(pin, bestPin)) {
      bestId = id;
      bestPin = pin;
    }
  }
  return bestId;
}

function pickKeywordRepPinId(k, pinById, selectedIds) {
  if (!k || !Array.isArray(k.slot_refs)) return null;
  for (const ref of k.slot_refs) {
    const id = String(ref?.pin_id || '');
    if (id && selectedIds.has(id)) return id;
  }
  const topId = k.top_slot_pin_id != null ? String(k.top_slot_pin_id) : '';
  if (topId && pinById.has(topId) && k.slot_refs.some((r) => String(r?.pin_id || '') === topId)) {
    return topId;
  }
  let bestId = null;
  let bestPin = null;
  for (const ref of k.slot_refs) {
    const id = String(ref?.pin_id || '');
    const pin = pinById.get(id);
    if (!pin) continue;
    if (isBetterRepPin(pin, bestPin)) {
      bestId = id;
      bestPin = pin;
    }
  }
  return bestId;
}

function selectPrioritizedRankedPins(baseline, pinCap, urlCap, kwCap) {
  const allPins = Array.isArray(baseline.ranked_pins) ? baseline.ranked_pins : [];
  if (pinCap <= 0 || allPins.length === 0) return [];
  if (allPins.length <= pinCap) return allPins.slice();

  const pinById = new Map();
  for (const p of allPins) {
    const pid = String(p?.pin_id || '');
    if (pid && !pinById.has(pid)) pinById.set(pid, p);
  }

  const selectedIds = new Set();
  const tryAdd = (id) => {
    if (id && pinById.has(id) && selectedIds.size < pinCap) selectedIds.add(id);
  };

  const urls = Array.isArray(baseline.money_urls) ? baseline.money_urls : [];
  const kws = Array.isArray(baseline.keyword_monopoly) ? baseline.keyword_monopoly : [];
  const urlTarget = Math.min(urlCap, urls.length);
  const kwTarget = Math.min(kwCap, kws.length);

  // Tier 1: Always guarantee #1 Money URL's #1 representative pin inside pinCap first.
  if (urlTarget > 0) tryAdd(pickMoneyUrlRepPinId(urls[0], pinById, selectedIds));
  if (kwTarget > 0 && selectedIds.size < pinCap) tryAdd(pickKeywordRepPinId(kws[0], pinById, selectedIds));

  // Tier 2: Interleave surviving top money_urls and keyword_monopoly so each gets >= 1 rep pin.
  const maxPairs = Math.max(urlTarget, kwTarget);
  for (let i = 1; i < maxPairs && selectedIds.size < pinCap; i++) {
    if (i < urlTarget) tryAdd(pickMoneyUrlRepPinId(urls[i], pinById, selectedIds));
    if (i < kwTarget && selectedIds.size < pinCap) tryAdd(pickKeywordRepPinId(kws[i], pinById, selectedIds));
  }

  // Tier 3: Fill remaining pinCap slots in canonical ranked_pins order.
  for (const p of allPins) {
    if (selectedIds.size >= pinCap) break;
    const pid = String(p?.pin_id || '');
    if (pid) selectedIds.add(pid);
  }

  const seen = new Set();
  const out = [];
  for (const p of allPins) {
    const pid = String(p?.pin_id || '');
    if (!pid || !selectedIds.has(pid) || seen.has(pid)) continue;
    seen.add(pid);
    out.push(p);
  }
  return out;
}

function pruneDossierCollections(dossier, baseline, pinCap, urlCap, kwCap, acctCap) {
  if (Array.isArray(baseline.ranked_pins)) {
    dossier.ranked_pins = selectPrioritizedRankedPins(baseline, pinCap, urlCap, kwCap);
  }
  const livePinById = new Map();
  if (Array.isArray(dossier.ranked_pins)) {
    for (const p of dossier.ranked_pins) {
      const pid = String(p?.pin_id || '');
      if (pid) livePinById.set(pid, p);
    }
  }
  if (Array.isArray(baseline.money_urls)) {
    const liveUrls = [];
    for (const u of baseline.money_urls) {
      if (liveUrls.length >= urlCap) break;
      if (!u || typeof u !== 'object') continue;
      if (Array.isArray(u.pin_ids)) {
        const livePinIds = u.pin_ids.filter((id) => livePinById.has(String(id)));
        if (livePinIds.length === 0) continue;
        liveUrls.push({ ...u, pin_ids: livePinIds });
      } else if (livePinById.size > 0) {
        liveUrls.push(u);
      }
    }
    dossier.money_urls = liveUrls;
  }
  if (Array.isArray(baseline.keyword_monopoly)) {
    const liveKeywords = [];
    for (const k of baseline.keyword_monopoly) {
      if (liveKeywords.length >= kwCap) break;
      if (!k || typeof k !== 'object') continue;
      if (Array.isArray(k.slot_refs)) {
        const slotRefs = k.slot_refs.filter((r) => r && livePinById.has(String(r.pin_id)));
        if (slotRefs.length === 0) continue;
        const { top_slot_pin_id, top_slot_share_pct } = resolveSurvivingTopSlot(k, slotRefs, livePinById);
        liveKeywords.push({ ...k, slot_refs: slotRefs, top_slot_pin_id, top_slot_share_pct });
      } else if (livePinById.size > 0) {
        liveKeywords.push(k);
      }
    }
    dossier.keyword_monopoly = liveKeywords;
  }
  if (Array.isArray(baseline.accounts)) {
    dossier.accounts = baseline.accounts.slice(0, acctCap);
  }
}

export function enforceDossierWireBudget(dossier, maxBytes = DOSSIER_WIRE_BUDGET_BYTES) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  if (measureUtf8JsonBytes(dossier) < maxBytes) return dossier;

  if (Array.isArray(dossier.ranked_pins)) {
    dossier.ranked_pins = dossier.ranked_pins.map((p) => compactRankedPin(p, { maxTitle: 0, maxAnns: 4, maxSerp: 6, stripText: true }));
  }
  if (measureUtf8JsonBytes(dossier) < maxBytes) return dossier;

  if (Array.isArray(dossier.ranked_pins)) {
    dossier.ranked_pins = dossier.ranked_pins.map((p) => compactRankedPin(p, { maxTitle: 100, maxAnns: 2, maxSerp: 3, stripText: true }));
  }
  if (Array.isArray(dossier.money_urls)) {
    dossier.money_urls = dossier.money_urls.map((u) => (
      Array.isArray(u?.keywords) && u.keywords.length > 6 ? { ...u, keywords: u.keywords.slice(0, 6) } : u
    ));
  }
  if (measureUtf8JsonBytes(dossier) < maxBytes) return dossier;

  const baseline = {
    ranked_pins: Array.isArray(dossier.ranked_pins) ? dossier.ranked_pins : null,
    money_urls: Array.isArray(dossier.money_urls) ? dossier.money_urls : null,
    keyword_monopoly: Array.isArray(dossier.keyword_monopoly) ? dossier.keyword_monopoly : null,
    accounts: Array.isArray(dossier.accounts) ? dossier.accounts : null
  };

  for (const [pinCap, urlCap, kwCap, acctCap] of [
    [90, 45, 45, 25],
    [60, 30, 30, 20],
    [40, 20, 20, 15],
    [25, 15, 15, 10],
    [15, 10, 10, 8],
    [8, 6, 6, 5],
    [4, 4, 4, 4],
    [2, 2, 2, 2],
    [1, 1, 1, 1],
    [0, 0, 0, 0]
  ]) {
    pruneDossierCollections(dossier, baseline, pinCap, urlCap, kwCap, acctCap);
    if (measureUtf8JsonBytes(dossier) < maxBytes) return dossier;
  }

  return dossier;
}
