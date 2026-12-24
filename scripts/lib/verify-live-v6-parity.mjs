/**
 * scripts/lib/verify-live-v6-parity.mjs
 *
 * Pure V6 Read-Only Parity, Wire Cap, Banned DOM Token & Zero Self-Ref Pin Evaluators.
 * Strictly zero third-party imports (Node built-ins only).
 */

const WIRE_PAYLOAD_CAP_BYTES = 65 * 1024;

const BANNED_LEGACY_DOM_TOKENS = Object.freeze([
  'Monthly Reach',
  'Profile Views',
  'Visual Lens',
  'Ungrouped',
  'UNASSIGNED',
  'all_creators',
  'min_folder_age_days',
  'max_daily_velocity',
  'skip_rising_velocity',
  'tracked_only_pins_count',
  'surging_24h_count',
  'breakout_baby_domains_count',
  'vacuum_pins_count',
  'super_pins_count',
  'filteredPinsList',
  'pinMatchesMatrixItem'
]);

const BANNED_LEGACY_SHORTHAND_RE = /\b_isSh\b/;

const FORBIDDEN_UMP_METADATA_KEYS = new Set([
  'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
  'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
  'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta', 'delta_saves_24h', 'delta_repins_24h',
  'board_url', 'image_signature', 'method', 'creation_method', 'board_id',
  'is_product', 'is_video', 'is_repin', 'root_pin_id', 'has_explicit_repin_flag'
]);

function toNonNegIntOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function getNestedValue(obj, pathStr) {
  const parts = String(pathStr || '').split('.');
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function extractRoomPayload(entry) {
  if (!entry || typeof entry !== 'object') return { status: null, json: null };
  if ('status' in entry && ('json' in entry || 'payload' in entry)) {
    return { status: Number(entry.status), json: entry.json ?? entry.payload ?? null };
  }
  return { status: 200, json: entry };
}

function extractRoomTotal(entry, countPaths = [], arrayPaths = []) {
  const { status, json } = extractRoomPayload(entry);
  if (status !== null && status !== 200) {
    return { ok: false, status, count: null, reason: `HTTP ${status}` };
  }
  if (!json || typeof json !== 'object') {
    return { ok: false, status: status ?? 200, count: null, reason: 'EMPTY_PAYLOAD' };
  }
  for (const p of countPaths) {
    const val = toNonNegIntOrNull(getNestedValue(json, p));
    if (val !== null) return { ok: true, status: status ?? 200, count: val, reason: 'OK' };
  }
  for (const p of arrayPaths) {
    const arr = getNestedValue(json, p);
    if (Array.isArray(arr)) return { ok: true, status: status ?? 200, count: arr.length, reason: 'OK' };
  }
  return { ok: false, status: status ?? 200, count: null, reason: 'MISSING_ROOM_TOTAL' };
}

const ROOM_PARITY_SPECS = Object.freeze([
  {
    room: 'keywords',
    headerKeys: ['keyword_count'],
    countPaths: ['total', 'pagination.total', 'keyword_count', 'item_count'],
    arrayPaths: ['keywords', 'items']
  },
  {
    room: 'crossover',
    headerKeys: ['unique_pins_count', 'total_unique_pins', 'pin_count'],
    countPaths: ['crossover.summary.total_unique_pins', 'crossover.total_unique_pins', 'summary.total_unique_pins', 'total_unique_pins', 'pagination.total', 'total'],
    arrayPaths: ['crossover.pins', 'pins']
  },
  {
    room: 'promotedAds',
    headerKeys: ['promoted_ads_count'],
    countPaths: ['unfiltered_total', 'summary.total_promoted_ads', 'summary.promoted_ads_count', 'total_ads', 'promoted_ads_count', 'pagination.total', 'total'],
    arrayPaths: ['promoted_pins', 'promoted_ads', 'ads', 'items']
  },
  {
    room: 'taxonomy',
    headerKeys: ['taxonomy_terms_count'],
    countPaths: ['telemetry.campaign_total_unique_slugs', 'telemetry.total_unique_slugs', 'surface_counts.total_unique_slugs', 'taxonomy.total_unique_slugs', 'total_unique_slugs', 'summary.taxonomy_terms_count', 'total'],
    arrayPaths: ['terms', 'slugs']
  },
  {
    room: 'creators',
    headerKeys: ['discovered_creator_count', 'creator_count'],
    countPaths: ['totals.total_creators', 'pagination.total', 'summary.total_creators', 'summary.discovered_creator_count', 'discovered_creator_count', 'total'],
    arrayPaths: ['creators', 'items']
  },
  {
    room: 'domains',
    headerKeys: ['domain_count'],
    countPaths: ['overview.total_domains', 'total_domains', 'summary.total_domains', 'summary.domain_count', 'pagination.total', 'total'],
    arrayPaths: ['domains', 'items']
  },
  {
    room: 'pinnedDomains',
    headerKeys: ['pinned_domain_count'],
    countPaths: ['summary.pinned_domain_count', 'pinned_domain_count', 'pagination.total', 'total'],
    arrayPaths: ['pinned_domains', 'domains', 'items']
  },
  {
    room: 'newbornInbox',
    headerKeys: ['newborn_inbox_count'],
    countPaths: ['total', 'pagination.total', 'count'],
    arrayPaths: ['candidates', 'items']
  },
  {
    room: 'pinGraphSeeds',
    headerKeys: ['pin_graph_seeds_count'],
    countPaths: ['total', 'pagination.total', 'count'],
    arrayPaths: ['seeds', 'items']
  }
]);

export function evaluateCampaignHeaderRoomParity({ folderPayload = null, folder = null, rooms = {} } = {}) {
  const f = folder && typeof folder === 'object'
    ? folder
    : (folderPayload?.folder && typeof folderPayload.folder === 'object' ? folderPayload.folder : folderPayload);
  const hc = f?.header_counts && typeof f.header_counts === 'object' ? f.header_counts : f;

  const checkedRooms = [];
  const mismatches = [];

  if (!f || typeof f !== 'object' || !hc || typeof hc !== 'object') {
    return {
      pass: false,
      checkedRooms,
      mismatches: [{ room: 'folder', reason: 'MISSING_HEADER_COUNTS', headerCount: null, roomCount: null }],
      detail: 'missing campaign folder or header_counts'
    };
  }

  for (const spec of ROOM_PARITY_SPECS) {
    const entry = rooms?.[spec.room];
    if (entry === undefined || entry === null) continue;

    let headerCount = null;
    for (const k of spec.headerKeys) {
      headerCount = toNonNegIntOrNull(hc[k] ?? f[k]);
      if (headerCount !== null) break;
    }

    const extracted = extractRoomTotal(entry, spec.countPaths, spec.arrayPaths);
    checkedRooms.push({
      room: spec.room,
      headerCount,
      roomCount: extracted.count,
      status: extracted.status
    });

    if (!extracted.ok) {
      mismatches.push({
        room: spec.room,
        reason: extracted.reason,
        headerCount,
        roomCount: extracted.count
      });
    } else if (headerCount === null) {
      mismatches.push({
        room: spec.room,
        reason: 'MISSING_HEADER_COUNT',
        headerCount: null,
        roomCount: extracted.count
      });
    } else if (headerCount !== extracted.count) {
      mismatches.push({
        room: spec.room,
        reason: 'COUNT_MISMATCH',
        headerCount,
        roomCount: extracted.count
      });
    }
  }

  const pass = checkedRooms.length > 0 && mismatches.length === 0;
  const detail = pass
    ? `rooms=${checkedRooms.map((r) => `${r.room}:${r.headerCount}`).join(',')}`
    : (checkedRooms.length === 0
      ? 'no room payloads provided for parity evaluation'
      : `mismatches=[${mismatches.map((m) => `${m.room}(hdr=${m.headerCount},room=${m.roomCount},${m.reason})`).join(', ')}]`);

  return { pass, checkedRooms, mismatches, detail };
}

export function evaluateWirePayloadCap(payloadOrBytes, { maxBytes = WIRE_PAYLOAD_CAP_BYTES, label = 'wire' } = {}) {
  let bytes = 0;
  if (typeof payloadOrBytes === 'number' && Number.isFinite(payloadOrBytes)) {
    bytes = Math.max(0, Math.trunc(payloadOrBytes));
  } else if (typeof payloadOrBytes === 'string') {
    bytes = Buffer.byteLength(payloadOrBytes, 'utf8');
  } else if (payloadOrBytes !== null && payloadOrBytes !== undefined) {
    bytes = Buffer.byteLength(JSON.stringify(payloadOrBytes), 'utf8');
  }
  const pass = bytes < maxBytes;
  return {
    label,
    bytes,
    maxBytes,
    kib: `${(bytes / 1024).toFixed(1)} KiB`,
    pass
  };
}

export function evaluateBannedLegacyDomTokens(html, { extraBannedTokens = [] } = {}) {
  const source = String(html || '');
  const foundTokens = [];
  for (const token of BANNED_LEGACY_DOM_TOKENS) {
    if (source.includes(token)) foundTokens.push(token);
  }
  for (const token of extraBannedTokens) {
    if (token && source.includes(String(token))) foundTokens.push(String(token));
  }
  if (BANNED_LEGACY_SHORTHAND_RE.test(source)) {
    foundTokens.push('_isSh');
  }
  return {
    foundTokens,
    pass: foundTokens.length === 0,
    detail: foundTokens.length > 0 ? `bannedDom=[${foundTokens.join(',')}]` : ''
  };
}

function parseMetaObject(rawMeta) {
  if (!rawMeta) return null;
  if (typeof rawMeta === 'object' && !Array.isArray(rawMeta)) return rawMeta;
  if (typeof rawMeta === 'string') {
    const trimmed = rawMeta.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function collectPinCandidates(payload, pgRows) {
  const rows = [];
  const pushList = (arr) => {
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item === 'object') rows.push(item);
      }
    }
  };
  if (Array.isArray(payload)) {
    pushList(payload);
  } else if (payload && typeof payload === 'object') {
    if (payload.pin_id || payload.root_pin_id || payload.canonical_pin_id || payload.metadata) {
      rows.push(payload);
    }
    if (payload.pin && typeof payload.pin === 'object') rows.push(payload.pin);
    if (payload.creative && typeof payload.creative === 'object') {
      rows.push({ ...payload.creative, pin_id: payload.creative.pin_id ?? payload.pin_id });
    }
    pushList(payload.pins);
    pushList(payload.crossover?.pins);
    pushList(payload.breakout_pins);
    pushList(payload.fresh_rocket_pins);
    pushList(payload.vault_surge_pins);
    pushList(payload.items);
    pushList(payload.candidates);
    pushList(payload.samples);
    pushList(payload.promoted_ads);
    pushList(payload.promoted_pins);
    pushList(payload.rows);
    pushList(payload.related_pins?.items);
    pushList(payload.related_pins?.reverse_edges);
  }
  pushList(pgRows);
  return rows;
}

export function evaluateZeroSelfRefPins(payload = null, { pgRows = null } = {}) {
  const selfRefPinIds = [];
  const forbiddenMetadataFindings = [];
  let pgSelfRefCount = 0;
  let pgForbiddenKeyCount = 0;

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (payload.self_ref_pins_count !== undefined) pgSelfRefCount += Math.max(0, Number(payload.self_ref_pins_count) || 0);
    if (payload.self_canonical_pins_count !== undefined) pgSelfRefCount += Math.max(0, Number(payload.self_canonical_pins_count) || 0);
    if (payload.forbidden_metadata_keys_count !== undefined) pgForbiddenKeyCount += Math.max(0, Number(payload.forbidden_metadata_keys_count) || 0);
  }

  const rows = collectPinCandidates(payload, pgRows);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const pinId = String(row.pin_id ?? row.id ?? '').trim();
    const rootPinId = String(row.root_pin_id ?? '').trim();
    const canonicalPinId = String(row.canonical_pin_id ?? '').trim();
    if (pinId && ((rootPinId && rootPinId === pinId) || (canonicalPinId && canonicalPinId === pinId))) {
      selfRefPinIds.push(pinId);
    }

    const meta = parseMetaObject(row.metadata);
    if (meta) {
      const metaRootId = String(meta.root_pin_id ?? '').trim();
      if (pinId && metaRootId && metaRootId === pinId && !selfRefPinIds.includes(pinId)) {
        selfRefPinIds.push(pinId);
      }
      const badKeys = Object.keys(meta).filter((k) => FORBIDDEN_UMP_METADATA_KEYS.has(k));
      if (badKeys.length > 0) {
        forbiddenMetadataFindings.push({ pinId: pinId || `row_${i}`, keys: badKeys });
      }
    }
  }

  const pass =
    selfRefPinIds.length === 0 &&
    forbiddenMetadataFindings.length === 0 &&
    pgSelfRefCount === 0 &&
    pgForbiddenKeyCount === 0;

  const detail = pass
    ? `inspected=${rows.length}, selfRef=0, forbiddenMetaKeys=0`
    : `selfRef=${selfRefPinIds.length + pgSelfRefCount}${selfRefPinIds.length ? `(${selfRefPinIds.slice(0, 3).join(',')})` : ''}, forbiddenMeta=${forbiddenMetadataFindings.length + pgForbiddenKeyCount}${forbiddenMetadataFindings.length ? `(${forbiddenMetadataFindings[0].keys.slice(0, 3).join(',')})` : ''}`;

  return {
    inspectedCount: rows.length,
    selfRefPinIds,
    forbiddenMetadataFindings,
    pgSelfRefCount,
    pgForbiddenKeyCount,
    pass,
    detail
  };
}

const RETIRED_DOMAIN_DOSSIER_KEYS = Object.freeze([
  'all_creators', 'slots_detail', 'gains_5d', 'gains_10d', 'gains_15d'
]);

export const CAMPAIGN_SETTINGS_G1_MARKERS = Object.freeze([
  'Inherited from /settings', 'pruneForm.scope', 'min_days_tracked', 'max_daily_save_velocity', 'min_pin_age_days'
]);

export function evaluateExternalDomainDossierContract(
  payload,
  rawBytes,
  { expectedDomain = null, expectedWorkspaceId = null, maxBytes = WIRE_PAYLOAD_CAP_BYTES } = {}
) {
  const wire = evaluateWirePayloadCap(rawBytes, { maxBytes, label: 'domainDossier' });
  const domain = String(payload?.domain || '').trim().toLowerCase();
  const domainMatch = !expectedDomain || domain === String(expectedDomain).trim().toLowerCase();
  const wsIsolated = expectedWorkspaceId == null || payload?.workspace_id === undefined || Number(payload.workspace_id) === Number(expectedWorkspaceId);
  const rankedPins = Array.isArray(payload?.ranked_pins) ? payload.ranked_pins : null;
  const moneyUrls = Array.isArray(payload?.money_urls) ? payload.money_urls : null;
  const keywordMonopoly = Array.isArray(payload?.keyword_monopoly) ? payload.keyword_monopoly : null;
  const rankedPinIds = new Set((rankedPins || []).map((p) => String(p?.pin_id || '').trim()).filter(Boolean));
  const retiredKeyFindings = [];
  const checkRetiredObj = (obj, loc) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of RETIRED_DOMAIN_DOSSIER_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) retiredKeyFindings.push(`${loc}.${key}`);
    }
  };
  checkRetiredObj(payload, 'root');
  checkRetiredObj(payload?.summary, 'summary');
  for (const p of (rankedPins || [])) checkRetiredObj(p, 'ranked_pins');
  for (const a of (Array.isArray(payload?.accounts) ? payload.accounts : [])) checkRetiredObj(a, 'accounts');
  let moneyUrlsNormalized = Boolean(moneyUrls);
  for (const u of (moneyUrls || [])) {
    checkRetiredObj(u, 'money_urls');
    if (u && Object.prototype.hasOwnProperty.call(u, 'pins')) retiredKeyFindings.push('money_urls.pins');
    if (!u || !Array.isArray(u.pin_ids) || !u.pin_ids.every((id) => rankedPinIds.has(String(id)))) moneyUrlsNormalized = false;
  }
  let keywordMonopolyNormalized = Boolean(keywordMonopoly);
  for (const k of (keywordMonopoly || [])) {
    checkRetiredObj(k, 'keyword_monopoly');
    if (k && Object.prototype.hasOwnProperty.call(k, 'slots')) retiredKeyFindings.push('keyword_monopoly.slots');
    if (!k || !Array.isArray(k.slot_refs) || !k.slot_refs.every((r) => r && rankedPinIds.has(String(r.pin_id)))) keywordMonopolyNormalized = false;
  }
  const pass = Boolean(
    payload?.success === true && wire.pass && domainMatch && wsIsolated &&
    rankedPins && moneyUrlsNormalized && keywordMonopolyNormalized && retiredKeyFindings.length === 0
  );
  const detail = [
    wire.kib, `pins=${rankedPins ? rankedPins.length : -1}`, `urls=${moneyUrls ? moneyUrls.length : -1}`,
    `kws=${keywordMonopoly ? keywordMonopoly.length : -1}`,
    `norm=${moneyUrlsNormalized && keywordMonopolyNormalized ? 'ok' : 'fail'}`,
    ...(retiredKeyFindings.length ? [`retired=[${retiredKeyFindings.slice(0, 5).join(',')}]`] : ['retired=0'])
  ].join(', ');
  return {
    pass, domain, bytes: wire.bytes, kib: wire.kib, withinBudget: wire.pass, domainMatch, wsIsolated,
    rankedPinsCount: rankedPins ? rankedPins.length : -1, moneyUrlsCount: moneyUrls ? moneyUrls.length : -1,
    keywordMonopolyCount: keywordMonopoly ? keywordMonopoly.length : -1,
    moneyUrlsNormalized, keywordMonopolyNormalized, retiredKeyFindings, detail
  };
}
