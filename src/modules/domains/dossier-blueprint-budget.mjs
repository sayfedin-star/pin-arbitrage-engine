/**
 * src/modules/domains/dossier-blueprint-budget.mjs
 *
 * Deterministic `< 65 KB` (`< 65 * 1024` UTF-8 bytes) wire-budget enforcer for
 * normalized Domain Deep Dossier responses. Preserves executive `summary` KPIs,
 * `age_info`, `ad_info`, and `pin_ids` / `slot_refs` referential integrity.
 */

const DOSSIER_WIRE_BUDGET_BYTES = 65 * 1024;

function measureDossierBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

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

function pruneDossierCollections(dossier, baseline, pinCap, urlCap, kwCap, acctCap) {
  if (Array.isArray(baseline.ranked_pins)) {
    dossier.ranked_pins = baseline.ranked_pins.slice(0, pinCap);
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
  if (measureDossierBytes(dossier) < maxBytes) return dossier;

  if (Array.isArray(dossier.ranked_pins)) {
    dossier.ranked_pins = dossier.ranked_pins.map((p) => compactRankedPin(p, { maxTitle: 0, maxAnns: 4, maxSerp: 6, stripText: true }));
  }
  if (measureDossierBytes(dossier) < maxBytes) return dossier;

  if (Array.isArray(dossier.ranked_pins)) {
    dossier.ranked_pins = dossier.ranked_pins.map((p) => compactRankedPin(p, { maxTitle: 100, maxAnns: 2, maxSerp: 3, stripText: true }));
  }
  if (Array.isArray(dossier.money_urls)) {
    dossier.money_urls = dossier.money_urls.map((u) => (
      Array.isArray(u?.keywords) && u.keywords.length > 6 ? { ...u, keywords: u.keywords.slice(0, 6) } : u
    ));
  }
  if (measureDossierBytes(dossier) < maxBytes) return dossier;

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
    [0, 0, 0, 0]
  ]) {
    pruneDossierCollections(dossier, baseline, pinCap, urlCap, kwCap, acctCap);
    if (measureDossierBytes(dossier) < maxBytes) return dossier;
  }

  return dossier;
}
