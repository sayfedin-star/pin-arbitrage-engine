/**
 * scripts/lib/verify-live-v6-evaluators.mjs
 *
 * Pure Phase 2-4 V6 live read-only contract evaluators (< 420 LOC):
 * - Dynamic active-workspace & representative-pin discovery
 * - Inline SSR bootstrap UTF-8 byte caps, secret redaction, and workspace isolation
 * - 5-surface topic-pure Taxonomy Studio, Pairs & Triplets, < 65 KiB wire cap, & retired `creators` 400
 * - Workspace Radar 24h/3d 200 & retired multi-day window 400 contract
 * - Discovery-only Domain Intelligence 4-KPI / 5-column contract, linkless separation, & non-fatal rollup telemetry
 * - Pin Dossier capped <= 9 visual annotations, untruncated campaign provenance, personal & removed-404 indicators
 */

import { byteLengthUtf8, formatKiB, evaluatePulsePayload } from './verify-live-evaluators.mjs';

export const V6_BUDGETS = Object.freeze({
  ssrBootstrapStandardMaxBytes: 3584,
  ssrBootstrapDiscoverMaxBytes: 7168,
  taxonomyWireMaxBytes: 65 * 1024, // 66,560 UTF-8 bytes
  pinDossierMaxVisualAnnotations: 9
});

const CANONICAL_TAXONOMY_SURFACES = Object.freeze([
  'all', 'active_serp', 'displaced_vault', 'newborn', 'related'
]);

const SURFACE_SET = new Set(CANONICAL_TAXONOMY_SURFACES);
const RETIRED_SURFACE_KEYS = Object.freeze(['creators', 'promoted', 'watchlist']);
const FORBIDDEN_BOOTSTRAP_KEYS = new Set([
  'pinterest_cookie_enc', 'rawcookie', 'raw_cookie', 'pinterest_cookie', 'cookie',
  'api_secret_key', 'cookie_encryption_key', 'instabox_api_key', 'session_secret',
  'database_url', 'github_token', 'newborn_settings'
]);
const SECRET_VALUE_PATTERNS = Object.freeze([
  /enc:v1:/i,
  /_pinterest_sess=/i,
  /\b(?:API_SECRET_KEY|COOKIE_ENCRYPTION_KEY|INSTABOX_API_KEY)\s*[:=]/i
]);
const PIN_ID_RE = /^\d{10,30}$/;

const isNonNegFinite = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;
const isNullableNonNeg = (v) => v === null || v === undefined || isNonNegFinite(v);
const isOrganicLinkless = (raw) => ['uploaded by user', 'uploaded-by-user', 'organic'].includes(String(raw || '').trim().toLowerCase());
const isValidIsoOrNull = (val) => val === null || val === undefined || val === '' || (typeof val === 'string' && Number.isFinite(Date.parse(val)));

function walkBootstrapForSecrets(node, prefix, findings) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') {
    for (const pat of SECRET_VALUE_PATTERNS) if (pat.test(node)) findings.push(`secret_value:${prefix}`);
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walkBootstrapForSecrets(node[i], `${prefix}[${i}]`, findings);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const lower = k.toLowerCase();
      const childPath = prefix ? `${prefix}.${k}` : k;
      if (FORBIDDEN_BOOTSTRAP_KEYS.has(lower)) findings.push(`forbidden_key:${childPath}`);
      if (lower === 'cookie_status' && v && typeof v === 'object') {
        const prev = String(v.preview ?? '');
        if (prev !== '' && prev !== '[CONFIGURED]') findings.push(`leaked_cookie_preview:${childPath}.preview`);
      }
      walkBootstrapForSecrets(v, childPath, findings);
    }
  }
}

export function extractActiveWorkspaces(payload) {
  const raw = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
  const seen = new Set();
  const out = [];
  for (const w of raw) {
    const id = Number(w?.id);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id) || w?.is_active === false || w?.deleted_at != null) continue;
    seen.add(id);
    out.push({
      id,
      name: String(w?.name || (id === 1 ? 'Default Workspace' : `Workspace ${id}`)),
      slug: String(w?.slug || (id === 1 ? 'default' : `ws-${id}`)),
      is_default: Boolean(w?.is_default || id === 1),
      campaign_count: Number(w?.campaign_count ?? w?.folders_count ?? 0)
    });
  }
  return out;
}

export function selectRepresentativePinId({
  pulse24h = null, pulse3d = null, candidatesPayload = null, watchlistPayload = null, taxonomyPinsPayload = null
} = {}) {
  const lists = [
    pulse24h?.breakout_pins, pulse24h?.fresh_rocket_pins, pulse24h?.vault_surge_pins,
    pulse3d?.breakout_pins, pulse3d?.fresh_rocket_pins, pulse3d?.vault_surge_pins,
    candidatesPayload?.candidates, taxonomyPinsPayload?.pins
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const pid = String(item?.pin_id ?? item?.id ?? '').trim();
      if (PIN_ID_RE.test(pid)) return pid;
    }
  }
  for (const item of (Array.isArray(watchlistPayload?.items) ? watchlistPayload.items : [])) {
    if (String(item?.entity_type || '').toLowerCase() !== 'pin') continue;
    const pid = String(item?.entity_key ?? item?.pin_id ?? '').trim();
    if (PIN_ID_RE.test(pid)) return pid;
  }
  return null;
}

export function evaluateSsrBootstrap({ html, route = '/', maxBytes = V6_BUDGETS.ssrBootstrapStandardMaxBytes, expectedWorkspaceId = null }) {
  const source = String(html || '');
  const secretFindings = SECRET_VALUE_PATTERNS.filter((p) => p.test(source)).map((p) => `html:${p.source}`);
  const activeWidMatch = source.match(/window\.__PAE_ACTIVE_WORKSPACE_ID__\s*=\s*(\d+)\s*;/);
  const renderedActiveWid = activeWidMatch ? Number(activeWidMatch[1]) : null;
  const bootMatch = source.match(/<script\b[^>]*>\s*window\.__PAE_SSR_BOOTSTRAP__\s*=([\s\S]*?)<\/script>/i);
  if (!bootMatch) {
    return {
      route, present: false, bytes: 0, kib: formatKiB(0), maxBytes, withinBudget: false,
      renderedActiveWid, bootstrapWorkspaceId: null, workspaceIsolated: false,
      secretFindings, parseError: null, pass: false, reason: 'MISSING_SSR_BOOTSTRAP'
    };
  }

  const bytes = byteLengthUtf8(bootMatch[0]);
  const withinBudget = bytes <= maxBytes;
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(bootMatch[1].trim().replace(/;$/, '').trim());
  } catch (err) {
    parseError = err?.message || 'INVALID_JSON';
  }
  if (parsed && typeof parsed === 'object') walkBootstrapForSecrets(parsed, '', secretFindings);

  const bootWid = Number(parsed?.workspace_id || 0) || null;
  const wsSliceActive = parsed?.slices?.workspaces?.active_workspace_id != null ? Number(parsed.slices.workspaces.active_workspace_id) : null;
  const settingsSliceWid = parsed?.slices?.workspace_settings?.workspace_id != null ? Number(parsed.slices.workspace_settings.workspace_id) : null;
  let workspaceIsolated = Boolean(parsed && bootWid && bootWid > 0);
  if (expectedWorkspaceId != null) {
    const exp = Number(expectedWorkspaceId);
    workspaceIsolated = Boolean(
      parsed && renderedActiveWid === exp && bootWid === exp &&
      (wsSliceActive === null || wsSliceActive === exp) &&
      (settingsSliceWid === null || settingsSliceWid === exp)
    );
  }

  return {
    route, present: true, bytes, kib: formatKiB(bytes), maxBytes, withinBudget,
    renderedActiveWid, bootstrapWorkspaceId: bootWid, workspaceIsolated, secretFindings, parseError,
    pass: Boolean(parsed && !parseError && withinBudget && secretFindings.length === 0 && workspaceIsolated)
  };
}

export function evaluateTaxonomyV6Contract(payload, rawBytes, { expectedWorkspaceId = null, expectedSurface = 'all' } = {}) {
  const bytes = Number(rawBytes || 0);
  const withinBudget = bytes < V6_BUDGETS.taxonomyWireMaxBytes;
  const surface = String(payload?.surface || '').trim().toLowerCase();
  const validSurface = SURFACE_SET.has(surface) && (!expectedSurface || surface === expectedSurface);
  const counts = payload?.surface_counts && typeof payload.surface_counts === 'object' ? payload.surface_counts : null;
  const missingSurfaces = CANONICAL_TAXONOMY_SURFACES.filter((s) => !counts || !isNonNegFinite(counts[s]));
  const leakedRetiredSurfaces = counts ? RETIRED_SURFACE_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(counts, k)) : [];
  const pt = payload?.tabs?.pairs_triplets;
  const hasPairsAndTriplets = Boolean(
    pt && typeof pt === 'object' && Array.isArray(pt.pairs) && Array.isArray(pt.triplets) &&
    isNonNegFinite(pt.pairs_total) && isNonNegFinite(pt.triplets_total)
  );
  const retiredMatrixAbsent = payload?.tabs?.cross_surface_matrix === undefined;
  const wsIsolated = expectedWorkspaceId == null || payload?.workspace_id === undefined || Number(payload.workspace_id) === Number(expectedWorkspaceId);

  return {
    bytes, kib: formatKiB(bytes), maxBytes: V6_BUDGETS.taxonomyWireMaxBytes, withinBudget,
    surface, missingSurfaces, leakedRetiredSurfaces, hasPairsAndTriplets,
    pairsTotal: hasPairsAndTriplets ? Number(pt.pairs_total) : -1,
    tripletsTotal: hasPairsAndTriplets ? Number(pt.triplets_total) : -1,
    retiredMatrixAbsent, wsIsolated,
    pass: Boolean(
      payload?.success === true && withinBudget && validSurface && missingSurfaces.length === 0 &&
      leakedRetiredSurfaces.length === 0 && hasPairsAndTriplets && retiredMatrixAbsent && wsIsolated
    )
  };
}

export function evaluateTaxonomyRetiredSurfaceRejection(status, payload) {
  return {
    status: Number(status || 0),
    error: String(payload?.error || ''),
    pass: Number(status) === 400 && payload?.success !== true
  };
}

export function evaluateRadarWindowsContract({ validResponses = [], retiredResponses = [] } = {}) {
  const validByWin = new Map();
  const validResults = validResponses.map((e) => {
    const win = String(e?.window || '').trim().toLowerCase();
    const ev = evaluatePulsePayload(e?.payload, Number(e?.bytes || 0), win);
    const ok = Number(e?.status) === 200 && ev.pass;
    validByWin.set(win, ok);
    return { window: win, status: Number(e?.status || 0), ok, kib: ev.kib, samples: ev.sampleCount };
  });
  const has24hAnd3d = validByWin.get('24h') === true && validByWin.get('3d') === true;
  const retiredResults = retiredResponses.map((e) => ({
    window: String(e?.window || '').trim().toLowerCase(),
    status: Number(e?.status || 0),
    ok: Number(e?.status) === 400 && e?.payload?.success !== true
  }));
  const allRetired400 = retiredResults.length > 0 && retiredResults.every((r) => r.ok);
  return { has24hAnd3d, allRetired400, validResults, retiredResults, pass: has24hAnd3d && allRetired400 };
}

export function evaluateDomainsPageContract(html) {
  const source = String(html || '');
  const kpis = ['overview.total_domains', 'overview.top5_monopoly_pct', 'overview.baby_giants_count', 'overview.avg_pins_per_url'];
  const missingKpis = kpis.filter((k) => !source.includes(k));
  const theadMatch = source.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  const columnCount = theadMatch ? (theadMatch[1].match(/<th\b/gi) || []).length : 0;
  const missingControls = ['External Domains', 'Linkless', 'Domain Leaderboard'].filter((c) => !source.includes(c));
  return {
    kpiCount: kpis.length - missingKpis.length,
    columnCount, missingKpis, missingControls,
    pass: missingKpis.length === 0 && columnCount === 5 && missingControls.length === 0
  };
}

function validateDomainRowShape(row) {
  if (!row || typeof row !== 'object' || !String(row.domain || '').trim()) return false;
  const baseOk = isNonNegFinite(row.total_pins) && isNonNegFinite(row.active_serp_pins) &&
    isNonNegFinite(row.top3_pins) && isNonNegFinite(row.top10_pins) && isNonNegFinite(row.displaced_pins) &&
    isNonNegFinite(row.visibility_score) && isNonNegFinite(row.total_saves) && isNonNegFinite(row.accounts_count) &&
    Array.isArray(row.sample_accounts) && isNullableNonNeg(row.daily_saves_velocity ?? row.avg_velocity) &&
    typeof row.ad_network === 'string' && typeof row.ads_txt_status === 'string';
  if (!baseOk) return false;
  if (isOrganicLinkless(row.domain)) {
    return Number(row.unique_urls || 0) === 0 && row.pins_per_url === null &&
      row.age_days === null && row.age_years === null &&
      row.age_status === 'organic_unlinked' && row.ad_network === 'organic_unlinked' && row.ads_txt_status === 'organic_unlinked';
  }
  return isNonNegFinite(row.unique_urls) && isNullableNonNeg(row.pins_per_url);
}

function validateFourKpiOverview(ov) {
  if (!ov || typeof ov !== 'object') return false;
  const top5 = Number(ov.top5_monopoly_pct);
  return isNonNegFinite(ov.total_domains) && Number.isFinite(top5) && top5 >= 0 && top5 <= 100 &&
    isNonNegFinite(ov.baby_giants_count) && isNullableNonNeg(ov.avg_pins_per_url);
}

export function evaluateDomainsV6Contract({ allPayload, linklessPayload = null, linklessDossierRes = null, expectedWorkspaceId = null } = {}) {
  const allRows = Array.isArray(allPayload?.domains) ? allPayload.domains : null;
  const allOverviewOk = validateFourKpiOverview(allPayload?.overview);
  const allRowsValid = Boolean(allRows && allRows.every(validateDomainRowShape));
  const allTotal = Number(allPayload?.total ?? allPayload?.total_domains ?? (allRows ? allRows.length : 0));
  const externalRankedTotal = Number(allPayload?.overview?.total_domains ?? -1);
  const externalOnPage = allRows ? allRows.filter((r) => !isOrganicLinkless(r?.domain)).length : 0;
  const allHasLinklessRow = Boolean(allRows && allRows.some((r) => isOrganicLinkless(r?.domain)));
  const wsIsolated = expectedWorkspaceId == null || allPayload?.workspace_id === undefined || Number(allPayload.workspace_id) === Number(expectedWorkspaceId);

  let linklessViewOk = true;
  let linklessCount = 0;
  let linklessDossierOk = true;
  if (linklessPayload !== null) {
    const llRows = Array.isArray(linklessPayload?.domains) ? linklessPayload.domains : null;
    linklessCount = llRows ? llRows.length : 0;
    const llOv = linklessPayload?.overview;
    const llOnlyOrganic = Boolean(llRows && llRows.every((r) => isOrganicLinkless(r?.domain) && validateDomainRowShape(r)));
    const llExcluded = Boolean(
      validateFourKpiOverview(llOv) && Number(llOv.total_domains) === 0 &&
      Number(llOv.top5_monopoly_pct) === 0 && Number(llOv.baby_giants_count) === 0 && llOv.avg_pins_per_url === null
    );
    const llWsOk = expectedWorkspaceId == null || linklessPayload?.workspace_id === undefined || Number(linklessPayload.workspace_id) === Number(expectedWorkspaceId);
    linklessViewOk = Boolean(linklessPayload?.success === true && llOnlyOrganic && llExcluded && llWsOk);
    if (linklessCount > 0 && linklessDossierRes !== null) {
      linklessDossierOk = Number(linklessDossierRes.status) === 200 && linklessDossierRes.json?.success !== false;
    }
  }

  const hasLinklessInWorkspace = allHasLinklessRow || linklessCount > 0;
  const linklessExcludedFromAllKpis = externalRankedTotal >= externalOnPage && (
    hasLinklessInWorkspace
      ? externalRankedTotal <= Math.max(0, allTotal - 1)
      : externalRankedTotal <= allTotal
  );

  return {
    domainsCount: allRows ? allRows.length : 0, totalRows: allTotal, externalRankedTotal,
    hasLinklessInWorkspace, linklessCount, allOverviewOk, allRowsValid,
    linklessViewOk, linklessDossierOk, linklessExcludedFromAllKpis, wsIsolated,
    pass: Boolean(allPayload?.success === true && allOverviewOk && allRowsValid && wsIsolated && linklessViewOk && linklessDossierOk && linklessExcludedFromAllKpis)
  };
}

export function evaluateDomainEnrichmentTelemetry({ domainsPayload = null, whoisStatusRes = null, adsStatusRes = null } = {}) {
  const whoisOk = Boolean(whoisStatusRes && Number(whoisStatusRes.status) === 200 && whoisStatusRes.json?.success && whoisStatusRes.json?.stats);
  const adsOk = Boolean(adsStatusRes && Number(adsStatusRes.status) === 200 && adsStatusRes.json?.success && adsStatusRes.json?.stats);
  const ws = whoisOk ? whoisStatusRes.json.stats : null;
  const as = adsOk ? adsStatusRes.json.stats : null;
  const rankedExternal = Number(domainsPayload?.overview?.total_domains ?? 0);
  const missingAge = Array.isArray(domainsPayload?.missing_age_domains) ? domainsPayload.missing_age_domains.length : 0;
  const missingAd = Array.isArray(domainsPayload?.missing_ad_domains) ? domainsPayload.missing_ad_domains.length : 0;
  const rollupCached = typeof domainsPayload?.cached === 'boolean' ? domainsPayload.cached : null;

  const wTot = Number(ws?.total_domains ?? 0);
  const wChk = Number(ws?.checked_domains ?? 0);
  const wPct = Number(ws?.percent_complete ?? 0);
  const aTot = Number(as?.total_domains ?? 0);
  const aChk = Number(as?.checked_domains ?? as?.total_checked ?? 0);
  const aPct = Number(as?.percent_complete ?? 0);

  let coverageState = 'unavailable';
  if (whoisOk && adsOk) {
    if (wTot === 0 && aTot === 0) coverageState = 'empty';
    else if (wPct >= 100 && aPct >= 100) coverageState = 'complete';
    else if (wChk === 0 && aChk === 0) coverageState = 'unchecked';
    else coverageState = 'partial';
  }
  const warning = coverageState === 'unavailable'
    ? `status_unavailable(whois=${whoisStatusRes?.status ?? 'none'},ads=${adsStatusRes?.status ?? 'none'})`
    : ((coverageState === 'partial' || coverageState === 'unchecked') ? `enrichment_${coverageState}` : null);

  const telemetry = {
    rollupCached, rankedExternalDomains: rankedExternal, missingAgeSampleCount: missingAge, missingAdSampleCount: missingAd,
    whois: whoisOk ? { total_domains: wTot, checked_domains: wChk, resolved_domains: Number(ws.resolved_domains ?? 0), failed_domains: Number(ws.failed_domains ?? 0), unchecked_domains: Number(ws.unchecked_domains ?? 0), percent_complete: wPct } : null,
    ads: adsOk ? { total_domains: aTot, checked_domains: aChk, unchecked_domains: Number(as.unchecked_domains ?? 0), percent_complete: aPct } : null
  };
  const detail = [
    `state=${coverageState}`, `rollup=${rollupCached === null ? 'n/a' : (rollupCached ? 'cached' : 'cte_fallback')}`,
    `whois=${whoisOk ? `${wChk}/${wTot}(${wPct}%)` : `HTTP${whoisStatusRes?.status ?? 0}`}`,
    `ads=${adsOk ? `${aChk}/${aTot}(${aPct}%)` : `HTTP${adsStatusRes?.status ?? 0}`}`,
    `page_missing(age=${missingAge},ads=${missingAd})`, '[non-fatal]'
  ].join(', ');
  return { pass: true, nonFatal: true, coverageState, warning, telemetry, detail };
}

export function evaluatePinDossierHtmlContract(html) {
  const source = String(html || '');
  const requiredMarkers = [
    'data-testid="pin-vision-tags-section"', 'visibleLiveTags()',
    'data-testid="pin-campaign-provenance"', 'uniqueTrackedCampaigns',
    'data-testid="personal-account-badge"', 'Personal Account',
    'Removed · 404', 'data-testid="saved-by-removed-404-badge"'
  ];
  const missingMarkers = requiredMarkers.filter((m) => !source.includes(m));
  return { missingMarkers, pass: missingMarkers.length === 0 };
}

function validateActorIndicators(actor) {
  if (actor === null || actor === undefined) return true;
  if (typeof actor !== 'object') return false;
  if (typeof actor.is_personal_account !== 'boolean' || typeof actor.is_removed_404 !== 'boolean') return false;
  if (actor.is_personal_account && (actor.is_tracked_in_workspace === true || actor.is_removed_404 === true)) return false;
  return isValidIsoOrNull(actor.removed_at);
}

export function evaluatePinDossierV6Contract(payload, { expectedMinAnnotations = 0, expectedMinCampaigns = 0 } = {}) {
  const pinId = String(payload?.pin_id || '').trim();
  const creative = payload?.creative;
  const annotations = Array.isArray(creative?.visual_annotations) ? creative.visual_annotations : null;
  const detailed = creative?.visual_annotations_detailed;
  const annotationsValid = Boolean(
    annotations && annotations.length <= V6_BUDGETS.pinDossierMaxVisualAnnotations && annotations.length >= expectedMinAnnotations &&
    annotations.every((t) => typeof t === 'string' && t.trim().length > 0 && !/^\[object\s+object\]$/i.test(t)) &&
    (detailed === undefined || (Array.isArray(detailed) && detailed.length === annotations.length))
  );
  const campaigns = Array.isArray(payload?.campaigns) ? payload.campaigns : null;
  const campaignsValid = Boolean(
    campaigns && payload?.campaigns_truncated !== true && campaigns.length >= expectedMinCampaigns &&
    campaigns.every((c) => Number.isInteger(Number(c?.folder_id)) && Number(c.folder_id) > 0 && typeof c?.folder_name === 'string' && c.folder_name.trim().length > 0) &&
    Array.isArray(payload?.dual_serp?.ranking_keywords) &&
    (payload?.related_pins === undefined || Array.isArray(payload.related_pins?.reverse_edges))
  );
  const cs = payload?.creator_summary;
  const personalIndicatorsValid = Boolean(
    cs && typeof cs === 'object' && typeof cs.saved_by_is_personal === 'boolean' &&
    (!cs.saved_by_is_personal || (cs.saved_by_is_tracked !== true && cs.is_owned !== true && cs.is_removed_404 !== true)) &&
    validateActorIndicators(cs.origin_creator) && validateActorIndicators(cs.official_domain_owner)
  );
  const isDeleted = creative?.is_deleted;
  const tombstoneIndicatorsValid = Boolean(
    typeof isDeleted === 'boolean' && typeof cs?.is_removed_404 === 'boolean' && isValidIsoOrNull(cs?.removed_at) &&
    (!isDeleted || (typeof creative.deleted_status === 'string' && creative.deleted_status.trim().length > 0 && creative.daily_save_velocity === null && creative.delta_saves_24h === null))
  );
  return {
    pinId, annotationsCount: annotations ? annotations.length : -1, campaignsCount: campaigns ? campaigns.length : -1,
    isDeleted: Boolean(isDeleted), savedByIsPersonal: Boolean(cs?.saved_by_is_personal), creatorRemoved404: Boolean(cs?.is_removed_404),
    annotationsValid, campaignsValid, personalIndicatorsValid, tombstoneIndicatorsValid,
    pass: Boolean(payload?.success === true && PIN_ID_RE.test(pinId) && annotationsValid && campaignsValid && personalIndicatorsValid && tombstoneIndicatorsValid)
  };
}

export function evaluateWakeShieldCronReadiness({
  cfRayHeader = '', wakeShieldRevHeader = '', wakeShieldCronReadyHeader = '', responseHeaders = null
} = {}) {
  const readHdr = (name) => {
    if (!responseHeaders) return '';
    if (typeof responseHeaders.get === 'function') return String(responseHeaders.get(name) ?? '').trim();
    const lower = name.toLowerCase();
    const hit = Object.entries(responseHeaders).find(([k]) => String(k).toLowerCase() === lower);
    return hit ? String(hit[1] ?? '').trim() : '';
  };
  const cfRay = String(cfRayHeader || readHdr('cf-ray') || '').trim();
  const wakeShieldRev = String(wakeShieldRevHeader || readHdr('x-pae-wake-shield-rev') || '').trim();
  const cronReady = String(wakeShieldCronReadyHeader || readHdr('x-pae-wake-shield-cron-ready') || '').trim();
  const viaEdge = Boolean(cfRay || wakeShieldRev || cronReady);
  if (cronReady === '1') {
    return { pass: true, nonFatal: true, viaEdge, cronReady, state: 'ready', warning: null, detail: `x-pae-wake-shield-cron-ready=1 (GITHUB_TOKEN/GITHUB_PAT configured on Wake-Shield edge${cfRay ? `, cf-ray=${cfRay}` : ''}) [non-fatal]` };
  }
  if (cronReady === '0') {
    return { pass: true, nonFatal: true, viaEdge, cronReady, state: 'not_ready', warning: 'wake_shield_cron_secret_missing', detail: `WARNING: x-pae-wake-shield-cron-ready=0 (GITHUB_TOKEN/GITHUB_PAT missing or invalid on Wake-Shield edge; 01:17 UTC cron will miss${cfRay ? `, cf-ray=${cfRay}` : ''}) [non-fatal]` };
  }
  if (viaEdge) {
    return { pass: true, nonFatal: true, viaEdge, cronReady, state: 'header_absent', warning: 'wake_shield_cron_header_absent', detail: `x-pae-wake-shield-cron-ready absent on edge response${cfRay ? ` (cf-ray=${cfRay})` : ''} [non-fatal]` };
  }
  return { pass: true, nonFatal: true, viaEdge: false, cronReady: '', state: 'non_cloudflare_target', warning: null, detail: 'Direct/loopback target (no Wake-Shield edge headers observed) [non-fatal]' };
}
