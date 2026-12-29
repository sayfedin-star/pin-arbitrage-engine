/**
 * scripts/lib/verify-live-evaluators.mjs
 *
 * Pure host-agnostic read-only live verification evaluators, byte budget constants,
 * and Markdown summary formatter.
 */

import { cancelResponseBody } from '../../src/lib/bounded-response.mjs';
import { isCiRedactionEnabled, redactCredentialSecrets } from '../../src/lib/ci-redaction.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { WAKE_SHIELD_PROTOCOL_REV } from '../instabox/probes.mjs';
import { renderMarkdownTable, roundTo, toPositiveIntOrNull } from './fleet-matrix.mjs';

export { WAKE_SHIELD_PROTOCOL_REV };

export const BYTE_BUDGETS = Object.freeze({
  pulse24hMaxBytes: 900 * 1024, // 900 KiB (921,600 B)
  pinHtmlMaxBytes: 195 * 1024, // 195 KiB (199,680 B)
  foldersHtmlMaxBytes: 215 * 1024, // 215 KiB (220,160 B)
  keywordsHtmlMaxBytes: 245 * 1024, // 245 KiB (250,880 B)
  discoverHtmlMaxBytes: 225 * 1024, // 225 KiB (230,400 B)
  radarHtmlMaxBytes: 150 * 1024, // 150 KiB (153,600 B)
  taxonomyPayloadMaxBytes: 65 * 1024 // 65 KiB (66,560 B)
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
  { apiKey, workspaceId = null, method = 'GET', redirect = 'error', timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}
) {
  const verb = String(method || 'GET').trim().toUpperCase();
  if (!ALLOWED_READONLY_METHODS.has(verb)) {
    throw new Error(`Read-only verifier forbids HTTP method "${verb}" (strictly GET/HEAD only).`);
  }
  const url = `${String(baseUrl || '').trim().replace(/\/+$/, '')}${pathname}`;
  assertSafeAuthenticatedUrl(url, { label: 'APP_PUBLIC_URL' });
  const headers = {
    Accept: 'application/json, text/html;q=0.9, text/css;q=0.8, application/javascript;q=0.8',
    'User-Agent': 'PAE-ReadOnly-Verifier/2.0'
  };
  if (apiKey) headers['x-api-key'] = apiKey;
  if (workspaceId != null) {
    headers['x-workspace-id'] = String(workspaceId);
    headers.Cookie = `pae_workspace_id=${workspaceId}`;
  }
  const effectiveRedirect = apiKey ? (redirect === 'manual' ? 'manual' : 'error') : redirect;
  const res = await fetchImpl(url, { method: verb, headers, redirect: effectiveRedirect, signal: AbortSignal.timeout(timeoutMs) });
  let text = '';
  if (verb === 'HEAD') {
    await cancelResponseBody(res);
  } else {
    text = await res.text();
  }
  const bytes = byteLengthUtf8(text);
  let json = null;
  if (verb !== 'HEAD') {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return {
    status: res.status,
    location: res.headers.get('location') || '',
    contentType: res.headers.get('content-type') || '',
    cfRay: res.headers.get('cf-ray') || '',
    wakeShieldRev: res.headers.get('x-pae-wake-shield-rev') || '',
    wakeShieldCronReady: res.headers.get('x-pae-wake-shield-cron-ready') || '',
    bytes, text, json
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
  return { route: routePath, bytes, kib: formatKiB(bytes), maxBytes, withinBudget: bytes < maxBytes, foundForbidden, missingRequired, pass };
}

function extractPulsePinSamples(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const buckets = [
    payload.breakout_pins, payload.fresh_rocket_pins, payload.vault_surge_pins,
    payload.fresh_rockets, payload.trending_pins, payload.top_movers, payload.pins, payload.items
  ];
  const out = [];
  for (const list of buckets) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object') out.push(item);
      if (out.length >= 25) return out;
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
  const withinBudget = (windowKey === '24h' || windowKey === '3d') ? rawBytes < BYTE_BUDGETS.pulse24hMaxBytes : true;
  const pass = Boolean(payload?.success !== false) && withinBudget && (pins.length === 0 || (withFiniteSaves.length > 0 && withFiniteVelocity.length > 0));
  return { window: windowKey, bytes: rawBytes, kib: formatKiB(rawBytes), withinBudget, sampleCount: pins.length, finiteSavesCount: withFiniteSaves.length, finiteVelocityCount: withFiniteVelocity.length, pass };
}

export function evaluateTaxonomyPayload(payload, rawBytes) {
  const bytes = Number(rawBytes || 0);
  const withinBudget = bytes < BYTE_BUDGETS.taxonomyPayloadMaxBytes;
  return { bytes, kib: formatKiB(bytes), maxBytes: BYTE_BUDGETS.taxonomyPayloadMaxBytes, withinBudget, pass: Boolean(payload && payload.success !== false) && withinBudget };
}

export function evaluateCreatorsPayload(payload) {
  const overview = payload?.overview || {};
  const hasCompetitorsArray = Array.isArray(payload?.competitors);
  const competitors = hasCompetitorsArray ? payload.competitors : [];
  const pinsTracked = Number(overview.pins_tracked ?? overview.total_pins_tracked ?? 0);
  const audience = Number(overview.combined_reach ?? overview.total_audience ?? 0);
  const impressions = Number(overview.total_impressions ?? 0);
  const withMetrics = competitors.filter((c) => Number.isFinite(Number(c.monthly_reach ?? c.monthly_views ?? c.profile_views ?? 0)));
  const pass = Boolean(payload?.success) && hasCompetitorsArray && Number.isFinite(pinsTracked) && pinsTracked >= 0
    && Number.isFinite(audience) && audience >= 0 && Number.isFinite(impressions) && impressions >= 0
    && withMetrics.length === competitors.length;
  return { competitorsCount: competitors.length, pinsTracked, pinsTrackedBillions: roundTo(pinsTracked / 1e9, 2), audience, impressions, pass };
}

export function evaluateDomainsPayload(payload) {
  const hasDomainsArray = Array.isArray(payload?.domains);
  const domains = hasDomainsArray ? payload.domains : [];
  const withVelocity = domains.filter((d) => {
    const raw = d?.avg_velocity ?? d?.velocity_24h ?? d?.total_saves_24h ?? d?.delta_saves_24h ?? 0;
    return raw === null || Number.isFinite(Number(raw));
  });
  return {
    domainsCount: domains.length,
    totalDomains: Number(payload?.total_domains ?? payload?.total ?? domains.length),
    withFiniteVelocity: withVelocity.length,
    pass: Boolean(payload?.success) && hasDomainsArray && withVelocity.length === domains.length
  };
}

const RETIRED_SETTINGS_WIRE_KEYS = Object.freeze([
  'taxonomy_daily_harvest_limit', 'taxonomy_interactive_sync_limit', 'execution_mode',
  'default_taxonomy_refresh_days', 'related_pins_status', 'has_cookie', 'cookie_health', 'pool_size',
  'min_save_count', 'default_capsule_mode', 'newborn_max_daily_campaigns', 'extraction_targets',
  'watchlist_pins_related_limit', 'watchlist_pins_auto_related_enabled',
  'taxonomy_annotation_cooldown_days', 'taxonomy_unmapped_retry_days',
  'taxonomy_min_annotation_pins', 'empty_annotation_retry_enabled', 'empty_annotation_retry_days'
]);
const RETIRED_PIN_GRAPH_WIRE_KEYS = Object.freeze(['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']);
const RETIRED_SETTINGS_ENVELOPE_KEYS = Object.freeze([
  'schedule', 'related_pins_status', 'valid_newborn_cadence_days',
  'guest_only_discovery', 'default_taxonomy_refresh_days'
]);

export function evaluateWorkspaceSettingsPayload(payload) {
  const settings = payload?.settings || {};
  const minRepins = Number(settings?.min_repin_count ?? settings?.pin_graph_rules?.min_repins ?? NaN);
  const defaultSerpTopN = Number(settings?.default_serp_top_n ?? NaN);
  const serpTopNValid = Number.isInteger(defaultSerpTopN) && defaultSerpTopN >= 5 && defaultSerpTopN <= 50;
  const hasOwn = (obj, k) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k));
  const hasRetiredKeys =
    RETIRED_SETTINGS_WIRE_KEYS.some((k) => hasOwn(settings, k))
    || RETIRED_PIN_GRAPH_WIRE_KEYS.some((k) => hasOwn(settings?.pin_graph_rules, k))
    || RETIRED_SETTINGS_ENVELOPE_KEYS.some((k) => hasOwn(payload, k));
  const guard = payload?.zone_a_guard && typeof payload.zone_a_guard === 'object' ? payload.zone_a_guard : null;
  const guardValid = !guard || (
    guard.parallel_mode === true
    && !Object.prototype.hasOwnProperty.call(guard, 'daily_cap')
    && !Object.prototype.hasOwnProperty.call(guard, 'lease_active')
  );
  const taxRefreshOk = !hasOwn(settings, 'taxonomy_refresh_days') || [0, 7, 14, 30].includes(Number(settings.taxonomy_refresh_days));
  const taxScopeOk = !hasOwn(settings, 'taxonomy_scope_include_related') || typeof settings.taxonomy_scope_include_related === 'boolean';
  return {
    workspaceId: Number(payload?.workspace_id || 1),
    minRepins,
    defaultSerpTopN,
    serpTopNValid,
    parallelMode: guard ? guard.parallel_mode === true : null,
    hasRetiredKeys,
    guardValid,
    pass: Boolean(payload?.success) && Number.isFinite(minRepins) && serpTopNValid && !hasRetiredKeys && guardValid && taxRefreshOk && taxScopeOk
  };
}

export function selectSecondaryWorkspaceId(payload) {
  const list = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
  const alt = list.find((w) => {
    const id = toPositiveIntOrNull(w?.id);
    return id !== null && id > 1;
  });
  return alt ? Number(alt.id) : null;
}

export function selectRepresentativeKeywordId(payload) {
  const list = Array.isArray(payload?.keywords) ? payload.keywords : (Array.isArray(payload) ? payload : []);
  let bestId = null;
  let bestScore = -1;
  for (const item of list) {
    const id = toPositiveIntOrNull(item?.id ?? item?.keyword_id);
    if (id === null) continue;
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
  const hasRawField = Boolean(payload?.cookie || payload?.raw_cookie || payload?.pinterest_cookie || payload?.cookie_enc || payload?.cookie_fingerprint);
  const cookiesList = Array.isArray(payload?.cookies) ? payload.cookies : [];
  const leakedItemSecret = cookiesList.some((c) => Boolean(
    c && typeof c === 'object' && (c.cookie_enc || c.cookie_fingerprint || c.cookie || c.raw_cookie || c.pinterest_cookie)
  ));
  return {
    hasCookie: Boolean(payload?.has_cookie),
    preview: rawPreview,
    zoneRoutingMode: payload?.zone_routing_mode || 'unknown',
    leakedSecret: leakedRaw || hasRawField || leakedItemSecret,
    pass: Boolean(payload?.success) && !leakedRaw && !hasRawField && !leakedItemSecret
  };
}

function isLoopbackUrlTarget(targetUrl) {
  const raw = String(targetUrl || '').trim();
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

function readResponseHeaderInsensitive(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '').trim();
  const lower = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return String(v ?? '').trim();
  }
  return '';
}

/**
 * Pure read-only evaluator detecting Cloudflare proxy trust misconfiguration:
 * fails loudly when a loopback target receives `CF-Ray` while `TRUST_CLOUDFLARE_HEADER !== '1'`
 * (or when any target receiving `CF-Ray` explicitly disables `TRUST_CLOUDFLARE_HEADER='0'`).
 */
export function evaluateCloudflareProxyTrustConfig({
  targetUrl = '',
  cfRayHeader = '',
  responseHeaders = null,
  trustCloudflareHeader = ''
} = {}) {
  const cfRay = String(cfRayHeader || readResponseHeaderInsensitive(responseHeaders, 'cf-ray') || '').trim();
  const hasCfRay = cfRay.length > 0;
  const isLoopback = isLoopbackUrlTarget(targetUrl);
  const trustVal = String(trustCloudflareHeader ?? '').trim();
  const trustEnabled = trustVal === '1';

  if (hasCfRay && ((isLoopback && !trustEnabled) || trustVal === '0')) {
    return {
      pass: false,
      isLoopback,
      hasCfRay: true,
      cfRay,
      trustCloudflareHeader: trustVal,
      reason: 'LOOPBACK_CF_RAY_WITHOUT_TRUST_CLOUDFLARE_HEADER',
      detail: `Received CF-Ray (${cfRay}) on ${isLoopback ? 'loopback' : 'target'} while TRUST_CLOUDFLARE_HEADER=${trustVal ? JSON.stringify(trustVal) : 'unset'} (expected "1")`
    };
  }
  return {
    pass: true,
    isLoopback,
    hasCfRay,
    cfRay,
    trustCloudflareHeader: trustVal,
    reason: hasCfRay ? 'OK' : 'NO_CF_RAY_OBSERVED',
    detail: hasCfRay
      ? (trustEnabled
          ? `CF-Ray (${cfRay}) observed with TRUST_CLOUDFLARE_HEADER=1 enabled`
          : `Remote target via Cloudflare (cf-ray=${cfRay}; origin TRUST_CLOUDFLARE_HEADER verified on host)`)
      : `No CF-Ray observed (loopback=${isLoopback})`
  };
}

export function evaluateWakeShieldEdgeRevision({
  cfRayHeader = '',
  wakeShieldRevHeader = '',
  responseHeaders = null,
  expectedRev = WAKE_SHIELD_PROTOCOL_REV
} = {}) {
  const cfRay = String(cfRayHeader || readResponseHeaderInsensitive(responseHeaders, 'cf-ray') || '').trim();
  const actualRev = String(wakeShieldRevHeader || readResponseHeaderInsensitive(responseHeaders, 'x-pae-wake-shield-rev') || '').trim();
  const expected = String(expectedRev || WAKE_SHIELD_PROTOCOL_REV).trim();
  const hasCfRay = cfRay.length > 0;

  if (hasCfRay && !actualRev) {
    return {
      pass: false, hasCfRay: true, cfRay, expectedRev: expected, actualRev: '',
      reason: 'MISSING_WAKE_SHIELD_REV',
      detail: `Cloudflare response (cf-ray=${cfRay}) missing x-pae-wake-shield-rev (expected ${expected})`
    };
  }
  if (actualRev && actualRev !== expected) {
    return {
      pass: false, hasCfRay, cfRay, expectedRev: expected, actualRev,
      reason: 'WAKE_SHIELD_REV_MISMATCH',
      detail: `x-pae-wake-shield-rev=${actualRev} does not match expected ${expected}${hasCfRay ? ` (cf-ray=${cfRay})` : ''}`
    };
  }
  if (!hasCfRay && !actualRev) {
    return {
      pass: true, hasCfRay: false, cfRay: '', expectedRev: expected, actualRev: '',
      reason: 'NON_CLOUDFLARE_TARGET',
      detail: 'No CF-Ray or x-pae-wake-shield-rev header observed (direct/loopback target)'
    };
  }
  return {
    pass: true, hasCfRay, cfRay, expectedRev: expected, actualRev,
    reason: 'OK',
    detail: `x-pae-wake-shield-rev=${actualRev} matches expected ${expected}${hasCfRay ? ` (cf-ray=${cfRay})` : ''}`
  };
}

export function evaluatePgReadOnlyPayload(rawPgRo) {
  const trimmed = String(rawPgRo || '').trim();
  if (!trimmed) return { pass: false, reason: 'MISSING_PG_RO_OUTPUT', parsed: null };
  try {
    const parsed = JSON.parse(trimmed);
    const unencryptedCookies = Number(parsed?.unencrypted_cookies ?? -1);
    const anchorsDropped = parsed?.anchors_dropped === true;
    const ruleProfilesDropped = parsed?.rule_profiles_dropped !== false;
    const newbornClusterKeywordsPresent = parsed?.newborn_cluster_keywords_present !== false;
    const camDropped = parsed?.cam_dropped !== false;
    const pass = unencryptedCookies === 0 && anchorsDropped && ruleProfilesDropped && newbornClusterKeywordsPresent && camDropped;
    return {
      pass,
      reason: pass ? 'OK' : `unencrypted_cookies=${unencryptedCookies}, anchors_dropped=${String(parsed?.anchors_dropped)}, rule_profiles_dropped=${String(parsed?.rule_profiles_dropped)}, newborn_cluster_keywords_present=${String(parsed?.newborn_cluster_keywords_present)}, cam_dropped=${String(parsed?.cam_dropped)}`,
      parsed
    };
  } catch {
    return { pass: false, reason: 'INVALID_PG_RO_JSON', parsed: null };
  }
}

function sanitizeSummaryCell(val, ciRedact) {
  let out = redactCredentialSecrets(String(val || ''));
  if (ciRedact) {
    out = out
      .replace(/(\/api\/domains\/dossier\?domain=)[^\s)]+/gi, '$1<redacted>')
      .replace(/(\/api\/pins\/)\d{10,30}\b/g, '$1<redacted>');
  }
  return out.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function formatMarkdownSummary(report, { env = process.env } = {}) {
  const ciRedact = isCiRedactionEnabled(env);
  const headerLines = [
    `## PAE v6 Live Read-Only Verification (${report.allPassed ? 'PASS' : 'FAIL'})`,
    '',
    `- **Target**: \`${redactCredentialSecrets(String(report.target || ''))}\``,
    `- **Timestamp**: \`${report.timestamp}\``,
    `- **Mode**: \`READ-ONLY (ZERO MUTATIONS)\``,
    `- **Deployed Commit**: \`${report.commit || 'unknown'}\``,
    ...(Array.isArray(report.workspacesChecked) && report.workspacesChecked.length > 0
      ? [`- **Workspaces Swept**: \`[${report.workspacesChecked.join(', ')}]\``]
      : []),
    ''
  ];
  const table = renderMarkdownTable(
    ['Check', 'Status', 'Details'],
    report.checks.map((c) => [
      sanitizeSummaryCell(c.name, ciRedact),
      c.pass ? 'PASS' : 'FAIL',
      sanitizeSummaryCell(c.detail, ciRedact)
    ])
  );
  return `${headerLines.join('\n')}\n${table}`;
}
