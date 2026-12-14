/**
 * scripts/lib/verify-live-evaluators.mjs
 *
 * Pure read-only live verification evaluators, byte budget constants,
 * and Markdown summary formatter extracted from `scripts/verify-live-readonly.mjs`.
 */

export const BYTE_BUDGETS = Object.freeze({
  pulse24hMaxBytes: 900 * 1024, // 900 KiB (921,600 B)
  pinHtmlMaxBytes: 195 * 1024, // 195 KiB (199,680 B)
  foldersHtmlMaxBytes: 215 * 1024, // 215 KiB (220,160 B)
  keywordsHtmlMaxBytes: 245 * 1024, // 245 KiB (250,880 B)
  discoverHtmlMaxBytes: 225 * 1024, // 225 KiB (230,400 B)
  radarHtmlMaxBytes: 150 * 1024, // 150 KiB (153,600 B)
  taxonomyPayloadMaxBytes: 150 * 1024 // 150 KiB (153,600 B)
});

export const RETIRED_PULSE_WINDOWS = Object.freeze(['5d', '7d', '10d', '15d', '30d']);

export const DEAD_SYMBOLS = Object.freeze({
  folders: ['isSettingsModalOpen', 'newborn-inbox', 'Tracked Newborn', 'Tracked Related'],
  discover: ['settingsDrawerOpen', 'startRunPolling', '/api/newborn/snowball', '/api/newborn/auto-run'],
  radar: ['Creator Hub', 'Domain Radar', 'loadDomains'],
  keywords: ['fleetDispatchScope', 'formatSharedMatrixVolume'],
  pin: ['x-html']
});

export function byteLengthUtf8(str) {
  return Buffer.byteLength(String(str ?? ''), 'utf8');
}

export function formatKiB(bytes) {
  return `${(Number(bytes || 0) / 1024).toFixed(2)} KiB`;
}

const ALLOWED_READONLY_METHODS = new Set(['GET', 'HEAD']);

export async function fetchReadOnly(
  baseUrl,
  pathname,
  { apiKey, workspaceId = null, method = 'GET', redirect = 'follow', timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}
) {
  const verb = String(method || 'GET').trim().toUpperCase();
  if (!ALLOWED_READONLY_METHODS.has(verb)) {
    throw new Error(`Read-only verifier forbids HTTP method "${verb}" (strictly GET/HEAD only).`);
  }
  const url = `${baseUrl.replace(/\/+$/, '')}${pathname}`;
  const headers = {
    Accept: 'application/json, text/html;q=0.9, text/css;q=0.8, application/javascript;q=0.8',
    'User-Agent': 'PAE-ReadOnly-Verifier/2.0'
  };
  if (apiKey) headers['x-api-key'] = apiKey;
  if (workspaceId != null) {
    headers['x-workspace-id'] = String(workspaceId);
    headers.Cookie = `pae_workspace_id=${workspaceId}`;
  }
  const res = await fetchImpl(url, {
    method: verb,
    headers,
    redirect,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = verb === 'HEAD' ? '' : await res.text();
  const bytes = byteLengthUtf8(text);
  let json = null;
  if (verb !== 'HEAD') {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    location: res.headers.get('location') || '',
    contentType: res.headers.get('content-type') || '',
    bytes,
    text,
    json
  };
}

export function shaMatches(actual, expected) {
  const a = String(actual || '').trim().toLowerCase();
  const e = String(expected || '').trim().toLowerCase();
  if (!e) return /^[0-9a-f]{7,40}$/.test(a);
  if (!a || !/^[0-9a-f]{7,40}$/.test(a)) return false;
  return a.startsWith(e) || e.startsWith(a);
}

export function evaluateHtmlBudgetsAndSymbols({ path: routePath, html, maxBytes, forbiddenSymbols = [], requiredSubstrings = [] }) {
  const bytes = byteLengthUtf8(html);
  const foundForbidden = forbiddenSymbols.filter((sym) => html.includes(sym));
  const missingRequired = requiredSubstrings.filter((sub) => !html.includes(sub));
  const pass = bytes < maxBytes && foundForbidden.length === 0 && missingRequired.length === 0;
  return {
    route: routePath,
    bytes,
    kib: formatKiB(bytes),
    maxBytes,
    withinBudget: bytes < maxBytes,
    foundForbidden,
    missingRequired,
    pass
  };
}

function extractPulsePinSamples(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const buckets = [
    payload.breakout_pins,
    payload.fresh_rocket_pins,
    payload.vault_surge_pins,
    payload.fresh_rockets,
    payload.trending_pins,
    payload.top_movers,
    payload.pins,
    payload.items
  ];
  const out = [];
  for (const list of buckets) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') out.push(item);
        if (out.length >= 25) return out;
      }
    }
  }
  return out;
}

export function evaluatePulsePayload(payload, rawBytes, windowKey = '24h') {
  const pins = extractPulsePinSamples(payload);
  const withFiniteSaves = pins.filter((p) => Number.isFinite(Number(p.save_count)));
  const withFiniteVelocity = pins.filter((p) => {
    const rawVel = p.window_saves_gain ?? p.daily_save_velocity ?? p.delta_saves_24h;
    return rawVel === null || rawVel === undefined || Number.isFinite(Number(rawVel));
  });
  const withinBudget = (windowKey === '24h' || windowKey === '3d')
    ? rawBytes < BYTE_BUDGETS.pulse24hMaxBytes
    : true;
  const pass = Boolean(payload?.success !== false) && withinBudget && (pins.length === 0 || (withFiniteSaves.length > 0 && withFiniteVelocity.length > 0));
  return {
    window: windowKey,
    bytes: rawBytes,
    kib: formatKiB(rawBytes),
    withinBudget,
    sampleCount: pins.length,
    finiteSavesCount: withFiniteSaves.length,
    finiteVelocityCount: withFiniteVelocity.length,
    pass
  };
}

export function evaluateTaxonomyPayload(payload, rawBytes) {
  const bytes = Number(rawBytes || 0);
  const withinBudget = bytes < BYTE_BUDGETS.taxonomyPayloadMaxBytes;
  const okSuccess = Boolean(payload && payload.success !== false);
  return {
    bytes,
    kib: formatKiB(bytes),
    maxBytes: BYTE_BUDGETS.taxonomyPayloadMaxBytes,
    withinBudget,
    pass: okSuccess && withinBudget
  };
}

export function evaluateCreatorsPayload(payload) {
  const overview = payload?.overview || {};
  const hasCompetitorsArray = Array.isArray(payload?.competitors);
  const competitors = hasCompetitorsArray ? payload.competitors : [];
  const pinsTracked = Number(overview.pins_tracked ?? overview.total_pins_tracked ?? 0);
  const audience = Number(overview.combined_reach ?? overview.total_audience ?? 0);
  const impressions = Number(overview.total_impressions ?? 0);
  const withMetrics = competitors.filter(
    (c) => Number.isFinite(Number(c.monthly_reach ?? c.monthly_views ?? c.profile_views ?? 0))
  );
  const pass = Boolean(payload?.success)
    && hasCompetitorsArray
    && Number.isFinite(pinsTracked)
    && pinsTracked >= 0
    && Number.isFinite(audience)
    && audience >= 0
    && Number.isFinite(impressions)
    && impressions >= 0
    && withMetrics.length === competitors.length;

  return {
    competitorsCount: competitors.length,
    pinsTracked,
    pinsTrackedBillions: Number((pinsTracked / 1e9).toFixed(2)),
    audience,
    impressions,
    pass
  };
}

export function evaluateDomainsPayload(payload) {
  const hasDomainsArray = Array.isArray(payload?.domains);
  const domains = hasDomainsArray ? payload.domains : [];
  const withVelocity = domains.filter((d) => {
    const raw = d?.avg_velocity ?? d?.velocity_24h ?? d?.total_saves_24h ?? d?.delta_saves_24h ?? 0;
    return raw === null || Number.isFinite(Number(raw));
  });
  const pass = Boolean(payload?.success) && hasDomainsArray && withVelocity.length === domains.length;
  return {
    domainsCount: domains.length,
    totalDomains: Number(payload?.total_domains ?? payload?.total ?? domains.length),
    withFiniteVelocity: withVelocity.length,
    pass
  };
}

export function evaluateWorkspaceSettingsPayload(payload) {
  const settings = payload?.settings || {};
  const minRepins = Number(
    settings?.min_repin_count
    ?? settings?.pin_graph_rules?.min_repins
    ?? NaN
  );
  const maxBoards = Number(
    settings?.extraction_targets?.boards?.max_boards
    ?? settings?.boards?.max_boards
    ?? NaN
  );
  const pass = Boolean(payload?.success) && Number.isFinite(minRepins) && Number.isFinite(maxBoards);
  return {
    workspaceId: Number(payload?.workspace_id || 1),
    minRepins,
    maxBoards,
    pass
  };
}

export function selectSecondaryWorkspaceId(payload) {
  const list = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
  const alt = list.find((w) => Number.isInteger(Number(w?.id)) && Number(w.id) > 1);
  return alt ? Number(alt.id) : null;
}

export function selectRepresentativeKeywordId(payload) {
  const list = Array.isArray(payload?.keywords)
    ? payload.keywords
    : (Array.isArray(payload) ? payload : []);
  let bestId = null;
  let bestScore = -1;
  for (const item of list) {
    const id = Number(item?.id ?? item?.keyword_id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const score = Number(item?.active_pin_count ?? item?.pin_count ?? item?.total_pins ?? 0);
    if (bestId === null || score > bestScore) {
      bestId = id;
      bestScore = Number.isFinite(score) ? score : 0;
    }
  }
  return bestId;
}

export function evaluateCookieWriteOnlyPayload(payload) {
  const rawPreview = String(payload?.preview || '');
  const leakedRaw = rawPreview !== '' && rawPreview !== '[CONFIGURED]';
  const hasRawField = Boolean(payload?.cookie || payload?.raw_cookie || payload?.pinterest_cookie);
  const pass = Boolean(payload?.success) && !leakedRaw && !hasRawField;
  return {
    hasCookie: Boolean(payload?.has_cookie),
    preview: rawPreview,
    zoneRoutingMode: payload?.zone_routing_mode || 'unknown',
    leakedSecret: leakedRaw || hasRawField,
    pass
  };
}

export function evaluatePgReadOnlyPayload(rawPgRo) {
  const trimmed = String(rawPgRo || '').trim();
  if (!trimmed) {
    return {
      pass: false,
      reason: 'MISSING_PG_RO_OUTPUT',
      parsed: null
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const unencryptedCookies = Number(parsed?.unencrypted_cookies ?? -1);
    const anchorsDropped = parsed?.anchors_dropped === true;
    const ruleProfilesDropped = parsed?.rule_profiles_dropped !== false;
    const pass = unencryptedCookies === 0 && anchorsDropped && ruleProfilesDropped;
    return {
      pass,
      reason: pass ? 'OK' : `unencrypted_cookies=${unencryptedCookies}, anchors_dropped=${String(parsed?.anchors_dropped)}, rule_profiles_dropped=${String(parsed?.rule_profiles_dropped)}`,
      parsed
    };
  } catch {
    return {
      pass: false,
      reason: 'INVALID_PG_RO_JSON',
      parsed: null
    };
  }
}

export function formatMarkdownSummary(report) {
  const lines = [
    `## PAE v6 Live Read-Only Verification (${report.allPassed ? 'PASS' : 'FAIL'})`,
    '',
    `- **Target**: \`${report.target}\``,
    `- **Timestamp**: \`${report.timestamp}\``,
    `- **Mode**: \`READ-ONLY (ZERO MUTATIONS)\``,
    `- **Deployed Commit**: \`${report.commit || 'unknown'}\``,
    ...(Array.isArray(report.workspacesChecked) && report.workspacesChecked.length > 0
      ? [`- **Workspaces Swept**: \`[${report.workspacesChecked.join(', ')}]\``]
      : []),
    '',
    '| Check | Status | Details |',
    '| --- | --- | --- |'
  ];
  for (const c of report.checks) {
    const icon = c.pass ? 'PASS' : 'FAIL';
    const detail = String(c.detail || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${c.name} | ${icon} | ${detail} |`);
  }
  return lines.join('\n') + '\n';
}
