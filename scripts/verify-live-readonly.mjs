#!/usr/bin/env node

/**
 * scripts/verify-live-readonly.mjs
 *
 * Strictly Read-Only (ZERO MUTATIONS) Dynamic Multi-Workspace Live Verifier for PAE v6.
 * - Issues strictly HTTP GET and HEAD requests ONLY (never refresh=true, never POST/PUT/PATCH/DELETE).
 * - Dynamically discovers ALL active workspaces via GET /api/workspaces and sweeps populated
 *   authenticated workspaces as well as sparse/empty cookie-less workspaces without false failures.
 * - Verifies SSR studio rendering, inline SSR bootstrap UTF-8 caps & zero secret leakage,
 *   active-workspace isolation, and Phase 2-4 V6 contracts (Taxonomy, Radar, Domains, Pin Dossier).
 */

import { pathToFileURL } from 'node:url';
import { isCiRedactionEnabled, redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { appendStepSummary } from './lib/fleet-matrix.mjs';
import {
  BYTE_BUDGETS, DEAD_SYMBOLS, RETIRED_PULSE_WINDOWS, WAKE_SHIELD_PROTOCOL_REV,
  fetchReadOnly, formatKiB, shaMatches,
  evaluateHtmlBudgetsAndSymbols, evaluatePulsePayload, evaluateTaxonomyPayload,
  evaluateCreatorsPayload, evaluateDomainsPayload, evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId, selectRepresentativeKeywordId, evaluateCookieWriteOnlyPayload,
  evaluateCloudflareProxyTrustConfig, evaluateWakeShieldEdgeRevision, evaluatePgReadOnlyPayload, formatMarkdownSummary
} from './lib/verify-live-evaluators.mjs';
import {
  V6_BUDGETS, extractActiveWorkspaces, selectRepresentativePinId, evaluateSsrBootstrap,
  evaluateTaxonomyV6Contract, evaluateTaxonomyRetiredSurfaceRejection, evaluateRadarWindowsContract,
  evaluateDomainsPageContract, evaluateDomainsV6Contract, evaluateDomainEnrichmentTelemetry,
  evaluatePinDossierHtmlContract, evaluatePinDossierV6Contract, evaluateWakeShieldCronReadiness
} from './lib/verify-live-v6-evaluators.mjs';
import {
  CAMPAIGN_SETTINGS_G1_MARKERS, evaluateCampaignHeaderRoomParity, evaluateExternalDomainDossierContract,
  evaluateWirePayloadCap, evaluateBannedLegacyDomTokens, evaluateZeroSelfRefPins
} from './lib/verify-live-v6-parity.mjs';

export {
  WAKE_SHIELD_PROTOCOL_REV, shaMatches, evaluateHtmlBudgetsAndSymbols, evaluatePulsePayload, evaluateTaxonomyPayload,
  evaluateCreatorsPayload, evaluateDomainsPayload, evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId, selectRepresentativeKeywordId, evaluateCookieWriteOnlyPayload,
  evaluateCloudflareProxyTrustConfig, evaluateWakeShieldEdgeRevision, evaluateWakeShieldCronReadiness, evaluatePgReadOnlyPayload
};

const ORGANIC_LINKLESS_NAMES = new Set(['uploaded by user', 'uploaded-by-user', 'organic']);
const BLOCKED_NON_PUBLIC_TLD_RE = /(?:^|\.)(?:local|internal|lan|home|corp|test|example|invalid|arpa|onion|localhost)$/i;
const fmtBoot = (b) => `boot=${b.present ? `${b.bytes}B/${b.maxBytes}B` : 'missing'}, ws=${b.bootstrapWorkspaceId ?? 'none'}(dom=${b.renderedActiveWid ?? 'none'}), secrets=${b.secretFindings.join(',') || 'none'}`;

async function verifyWorkspaceSlice({ ws, isPrimary, get, addCheck, ciRedact = false }) {
  const wid = ws.id;
  const tag = `[WS${wid}]`;

  const checkSsr = async ({
    path: routePath, label, maxHtmlBytes = 0, forbiddenSymbols = [], requiredSubstrings = [],
    bootstrapCap = V6_BUDGETS.ssrBootstrapStandardMaxBytes, redirect = 'error', extraHtmlCheck = null
  }) => {
    const res = await get(routePath, { workspaceId: wid, redirect });
    const h = maxHtmlBytes
      ? evaluateHtmlBudgetsAndSymbols({ path: routePath, html: res.text, maxBytes: maxHtmlBytes, forbiddenSymbols, requiredSubstrings })
      : { pass: true, kib: formatKiB(res.bytes), foundForbidden: [], missingRequired: [] };
    const boot = evaluateSsrBootstrap({ html: res.text, route: routePath, maxBytes: bootstrapCap, expectedWorkspaceId: wid });
    const domEval = evaluateBannedLegacyDomTokens(res.text);
    const extra = extraHtmlCheck ? extraHtmlCheck(res.text) : { pass: true, detail: '' };
    const detail = [
      `HTTP ${res.status}`, h.kib, fmtBoot(boot),
      ...(h.foundForbidden.length ? [`forbidden=${h.foundForbidden.join(',')}`] : []),
      ...(h.missingRequired.length ? [`missing=${h.missingRequired.join(',')}`] : []),
      ...(domEval.detail ? [domEval.detail] : []),
      ...(extra.detail ? [extra.detail] : [])
    ].join(', ');
    addCheck(`${tag} ${label}`, res.status === 200 && h.pass && boot.pass && domEval.pass && extra.pass, detail);
    return res;
  };

  const checkTaxonomyEndpoint = async (basePath) => {
    const taxRes = await get(`${basePath}?surface=all`, { workspaceId: wid });
    const taxEval = evaluateTaxonomyV6Contract(taxRes.json, taxRes.bytes, { expectedWorkspaceId: wid });
    const wireCap = evaluateWirePayloadCap(taxRes.bytes, { label: 'taxonomy' });
    const rejRes = await get(`${basePath}?surface=creators`, { workspaceId: wid });
    const rejEval = evaluateTaxonomyRetiredSurfaceRejection(rejRes.status, rejRes.json);
    addCheck(`${tag} GET ${basePath} (5-Surface, Pairs/Triplets < 65 KiB & creators->400)`, taxRes.status === 200 && taxEval.pass && wireCap.pass && rejEval.pass, `all=HTTP${taxRes.status}(${taxEval.kib}, pairs=${taxEval.pairsTotal}, triplets=${taxEval.tripletsTotal}), creators=HTTP${rejRes.status}`);
    return taxRes;
  };

  // 1. Settings & Zone-A Cookie Vault
  const wsSettingsRes = await get('/api/workspaces/settings', { workspaceId: wid });
  const wsSettingsEval = evaluateWorkspaceSettingsPayload(wsSettingsRes.json);
  addCheck(`${tag} GET /api/workspaces/settings (SSOT defaults, top_n [5,50] & isolation)`, wsSettingsRes.status === 200 && wsSettingsEval.pass && Number(wsSettingsRes.json?.workspace_id) === wid, `HTTP ${wsSettingsRes.status}, ws=${wsSettingsEval.workspaceId}, top_n=${wsSettingsEval.defaultSerpTopN}, min_repins=${wsSettingsEval.minRepins}, parallel_mode=${wsSettingsEval.parallelMode ?? 'n/a'}`);
  const settingsPage = await get('/settings', { workspaceId: wid });
  const settingsBoot = evaluateSsrBootstrap({ html: settingsPage.text, route: '/settings', expectedWorkspaceId: wid });
  const settingsDom = evaluateBannedLegacyDomTokens(settingsPage.text);
  const cookieApi = await get('/api/workspaces/cookies', { workspaceId: wid });
  const cookieEval = evaluateCookieWriteOnlyPayload(cookieApi.json);
  addCheck(`${tag} GET /settings & /api/workspaces/cookies (Zone A Write-Only)`, settingsPage.status === 200 && settingsBoot.pass && settingsDom.pass && cookieApi.status === 200 && cookieEval.pass && Number(cookieApi.json?.workspace_id ?? wid) === wid, `HTML HTTP ${settingsPage.status} (${fmtBoot(settingsBoot)}${settingsDom.detail ? `, ${settingsDom.detail}` : ''}), API HTTP ${cookieApi.status}, has_cookie=${cookieEval.hasCookie}, mode=${cookieEval.zoneRoutingMode}, leaked=${cookieEval.leakedSecret}`);

  await checkSsr({ path: '/radar', label: 'GET /radar HTML (< 150 KiB, SSR bootstrap <= 3.5 KiB & zero dead tabs)', maxHtmlBytes: BYTE_BUDGETS.radarHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.radar, requiredSubstrings: ['Rising Pins Studio', '24h', '3d'] });
  const [pulse24h, pulse3d] = await Promise.all([get('/api/pulse/24h', { workspaceId: wid }), get('/api/pulse/3d', { workspaceId: wid })]);
  const retiredWins = isPrimary ? RETIRED_PULSE_WINDOWS : ['7d', '30d'];
  const retiredResponses = [];
  for (const win of retiredWins) {
    const r = await get(`/api/pulse/${win}`, { workspaceId: wid });
    retiredResponses.push({ window: win, status: r.status, payload: r.json });
  }
  const radarEval = evaluateRadarWindowsContract({
    validResponses: [
      { window: '24h', status: pulse24h.status, payload: pulse24h.json, bytes: pulse24h.bytes },
      { window: '3d', status: pulse3d.status, payload: pulse3d.json, bytes: pulse3d.bytes }
    ],
    retiredResponses
  });
  addCheck(`${tag} GET /api/pulse/{24h,3d} (200) & retired {${retiredWins.join(',')}} (400)`, radarEval.pass, `valid=[${radarEval.validResults.map((v) => `${v.window}:HTTP${v.status}(${v.kib},n=${v.samples})`).join(', ')}], retired=[${radarEval.retiredResults.map((r) => `${r.window}:HTTP${r.status}`).join(', ')}]`);

  await checkSsr({ path: '/discover', label: 'GET /discover HTML (< 225 KiB, SSR bootstrap <= 7 KiB & zero dead symbols)', maxHtmlBytes: BYTE_BUDGETS.discoverHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.discover, requiredSubstrings: ['Workspace Defaults'], bootstrapCap: V6_BUDGETS.ssrBootstrapDiscoverMaxBytes });
  const lpLimits = isPrimary ? [50, 75, 100] : [50];
  const lpDetails = [];
  let lpOk = true;
  for (const lim of lpLimits) {
    const lp = await get(`/api/newborn/launchpad?limit=${lim}`, { workspaceId: wid });
    const n = Array.isArray(lp.json?.trends) ? lp.json.trends.length : (Array.isArray(lp.json?.items) ? lp.json.items.length : 0);
    if (lp.status !== 200 || lp.json?.success === false) lpOk = false;
    lpDetails.push(`limit=${lim}:HTTP${lp.status}(n=${n})`);
  }
  addCheck(`${tag} GET /api/newborn/launchpad (${lpLimits.join('/')} Trends)`, lpOk, lpDetails.join(', '));

  await checkSsr({
    path: '/domains', label: 'GET /domains HTML (4-KPI, 5-Col Leaderboard & SSR bootstrap <= 3.5 KiB)',
    extraHtmlCheck: (html) => {
      const ev = evaluateDomainsPageContract(html);
      return { pass: ev.pass, detail: `kpis=${ev.kpiCount}/4, cols=${ev.columnCount}/5${ev.missingControls.length ? `, missing=${ev.missingControls.join(',')}` : ''}` };
    }
  });
  const [domainsAllRes, domainsLinklessRes] = await Promise.all([get('/api/domains?limit=25', { workspaceId: wid }), get('/api/domains?domain_type=linkless&limit=25', { workspaceId: wid })]);
  const hasLinkless = domainsLinklessRes.status === 200 && Array.isArray(domainsLinklessRes.json?.domains) && domainsLinklessRes.json.domains.length > 0;
  const topExternalRow = (Array.isArray(domainsAllRes.json?.domains) ? domainsAllRes.json.domains : []).find((r) => {
    const d = String(r?.domain || '').trim().toLowerCase();
    return Boolean(d && d.includes('.') && !ORGANIC_LINKLESS_NAMES.has(d) && !BLOCKED_NON_PUBLIC_TLD_RE.test(d));
  });
  const topExternalDomain = topExternalRow ? String(topExternalRow.domain).trim().toLowerCase() : null;
  const [linklessDossierRes, extDossierRes] = await Promise.all([
    hasLinkless ? get('/api/domains/dossier?domain=uploaded%20by%20user', { workspaceId: wid }) : Promise.resolve(null),
    topExternalDomain ? get(`/api/domains/dossier?domain=${encodeURIComponent(topExternalDomain)}`, { workspaceId: wid }) : Promise.resolve(null)
  ]);
  const domV6 = evaluateDomainsV6Contract({ allPayload: domainsAllRes.json, linklessPayload: domainsLinklessRes.json, linklessDossierRes, expectedWorkspaceId: wid });
  addCheck(`${tag} GET /api/domains (4-KPI, 5-Col & Linkless Separation)`, domainsAllRes.status === 200 && domainsLinklessRes.status === 200 && evaluateDomainsPayload(domainsAllRes.json).pass && domV6.pass, `HTTP ${domainsAllRes.status}/${domainsLinklessRes.status}, rows=${domV6.domainsCount}/${domV6.totalRows}, externalKpi=${domV6.externalRankedTotal}, linkless=${domV6.linklessCount}${linklessDossierRes ? `, linklessDossier=HTTP${linklessDossierRes.status}` : ''}`);
  if (topExternalDomain && extDossierRes) {
    const extEval = evaluateExternalDomainDossierContract(extDossierRes.json, extDossierRes.bytes, { expectedDomain: topExternalDomain, expectedWorkspaceId: wid });
    const domainLabel = ciRedact ? '<redacted>' : topExternalDomain;
    addCheck(`${tag} GET /api/domains/dossier?domain=${domainLabel} (< 65 KiB, normalized pin_ids/slot_refs & 0 retired keys)`, extDossierRes.status === 200 && extEval.pass, `HTTP ${extDossierRes.status}, ${extEval.detail}`);
  }

  const [whoisStatusRes, adsStatusRes] = await Promise.all([get('/api/domains/enrich-status', { workspaceId: wid }), get('/api/domains/ads-status', { workspaceId: wid })]);
  const enrichTelemetry = evaluateDomainEnrichmentTelemetry({ domainsPayload: domainsAllRes.json, whoisStatusRes, adsStatusRes });
  addCheck(`${tag} Domain Enrichment Rollup Coverage (Diagnostic Telemetry)`, enrichTelemetry.pass, enrichTelemetry.detail, enrichTelemetry.telemetry);

  const creatorsRes = await get('/api/creators', { workspaceId: wid });
  const creatorsEval = evaluateCreatorsPayload(creatorsRes.json);
  addCheck(`${tag} GET /api/creators (Creator Hub & catalog pins)`, creatorsRes.status === 200 && creatorsEval.pass, `HTTP ${creatorsRes.status}, creators=${creatorsEval.competitorsCount}, pins=${creatorsEval.pinsTracked}, audience=${creatorsEval.audience}`);
  await checkSsr({ path: '/creators', label: 'GET /creators HTML (V6 Creator Hub 200 OK)', maxHtmlBytes: 300 * 1024, requiredSubstrings: ['Creators Radar', 'All Creators', '24h Surges', 'Watchlisted'], redirect: 'manual' });
  const [watchlistPage, watchlistApi] = await Promise.all([get('/watchlist', { workspaceId: wid }), get('/api/watchlist', { workspaceId: wid })]);
  const watchlistBoot = evaluateSsrBootstrap({ html: watchlistPage.text, route: '/watchlist', expectedWorkspaceId: wid });
  const watchlistDom = evaluateBannedLegacyDomTokens(watchlistPage.text);
  addCheck(`${tag} GET /watchlist & /api/watchlist`, watchlistPage.status === 200 && watchlistBoot.pass && watchlistDom.pass && watchlistApi.status === 200 && Boolean(watchlistApi.json?.success), `HTML HTTP ${watchlistPage.status} (${formatKiB(watchlistPage.bytes)}, ${fmtBoot(watchlistBoot)}${watchlistDom.detail ? `, ${watchlistDom.detail}` : ''}), API HTTP ${watchlistApi.status}, items=${Array.isArray(watchlistApi.json?.items) ? watchlistApi.json.items.length : 'n/a'}`);

  // 6. Campaigns, Newborn Candidates & 5-Surface Taxonomy Studio
  const foldersRes = await get('/api/folders', { workspaceId: wid });
  const foldersList = Array.isArray(foldersRes.json?.folders) ? foldersRes.json.folders : (Array.isArray(foldersRes.json) ? foldersRes.json : null);
  const foldersIsolated = Array.isArray(foldersList) && Number(foldersRes.json?.workspace_id ?? wid) === wid && foldersList.every((f) => Number(f?.workspace_id ?? wid) === wid);
  addCheck(`${tag} GET /api/folders (WS${wid} campaigns list)`, foldersRes.status === 200 && foldersRes.json?.success !== false && foldersIsolated, `HTTP ${foldersRes.status}, campaigns=${Array.isArray(foldersList) ? foldersList.length : -1}`);
  const targetFolderId = (Array.isArray(foldersList) && Number(foldersList[0]?.id) > 0) ? Number(foldersList[0].id) : null;
  await checkSsr({ path: '/campaigns', label: 'GET /campaigns HTML (< 215 KiB & V6 /settings link)', maxHtmlBytes: BYTE_BUDGETS.foldersHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.folders, requiredSubstrings: ['Campaign Directory', '/settings'] });
  const scopeTargetId = targetFolderId ?? 1;
  await checkSsr({ path: `/campaigns/${scopeTargetId}?scope=newborn`, label: `GET /campaigns/${scopeTargetId}?scope=newborn (Canonical 200 OK)`, maxHtmlBytes: BYTE_BUDGETS.foldersHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.folders, requiredSubstrings: ['Cluster Velocity Rollup', `href="/campaigns/${scopeTargetId}/settings"`] });

  let candidatesRes;
  let crossoverRes = null;
  if (targetFolderId !== null) {
    await checkSsr({ path: `/campaigns/${targetFolderId}`, label: `GET /campaigns/${targetFolderId} HTML (< 215 KiB & V6 /settings link)`, maxHtmlBytes: BYTE_BUDGETS.foldersHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.folders, requiredSubstrings: ['Cluster Velocity Rollup', `href="/campaigns/${targetFolderId}/settings"`] });
    await checkSsr({ path: `/campaigns/${targetFolderId}/settings`, label: `GET /campaigns/${targetFolderId}/settings HTML (< 215 KiB, inheritance & [G1] 4-control pruning)`, maxHtmlBytes: BYTE_BUDGETS.foldersHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.folders, requiredSubstrings: CAMPAIGN_SETTINGS_G1_MARKERS });
    await checkSsr({ path: `/campaigns/${targetFolderId}/discover`, label: `GET /campaigns/${targetFolderId}/discover HTML (< 225 KiB & Open in Discovery Studio)`, maxHtmlBytes: BYTE_BUDGETS.discoverHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.discover, requiredSubstrings: ['Open in Discovery Studio'], bootstrapCap: V6_BUDGETS.ssrBootstrapDiscoverMaxBytes });
    const taxRes = await checkTaxonomyEndpoint(`/api/folders/${targetFolderId}/taxonomy`);
    candidatesRes = await get(`/api/newborn/candidates?folder_id=${targetFolderId}&stage=discovered`, { workspaceId: wid });
    const cands = Array.isArray(candidatesRes.json?.candidates) ? candidatesRes.json.candidates : null;
    const ownedOk = Array.isArray(cands) && cands.every((c) => Number(c?.workspace_id ?? wid) === wid && (c?.folder_id == null || Number(c.folder_id) === targetFolderId));
    addCheck(`${tag} GET /api/newborn/candidates?folder_id=${targetFolderId}&stage=discovered (WS${wid} scoped ownership)`, candidatesRes.status === 200 && ownedOk, `HTTP ${candidatesRes.status}, candidates=${cands ? cands.length : -1}, folder_id=${targetFolderId}`);
    const [folderDetailRes, folderKeywordsRes, cxRes, promotedAdsRes, folderCreatorsRes, campaignDomainsRes, folderPinnedDomainsRes, pinGraphSeedsRes] = await Promise.all([
      get(`/api/folders/${targetFolderId}`, { workspaceId: wid }),
      get(`/api/keywords?folder_id=${targetFolderId}&limit=25`, { workspaceId: wid }),
      get(`/api/folders/${targetFolderId}/crossover?limit=25`, { workspaceId: wid }),
      get(`/api/folders/${targetFolderId}/promoted-ads?limit=25`, { workspaceId: wid }),
      get(`/api/folders/${targetFolderId}/creators?limit=25`, { workspaceId: wid }),
      get(`/api/domains?folder_id=${targetFolderId}&limit=25`, { workspaceId: wid }),
      get(`/api/folders/${targetFolderId}/domains?limit=25`, { workspaceId: wid }),
      get(`/api/folders/${targetFolderId}/pin-graph-seeds?limit=25`, { workspaceId: wid })
    ]);
    crossoverRes = cxRes;
    const parityEval = evaluateCampaignHeaderRoomParity({
      folderPayload: folderDetailRes.json,
      rooms: {
        keywords: folderKeywordsRes, crossover: cxRes, promotedAds: promotedAdsRes, taxonomy: taxRes,
        creators: folderCreatorsRes, domains: campaignDomainsRes, pinnedDomains: folderPinnedDomainsRes,
        newbornInbox: candidatesRes, pinGraphSeeds: pinGraphSeedsRes
      }
    });
    addCheck(`${tag} Campaign Header vs Room Counts Parity (Folder ${targetFolderId})`, parityEval.pass, parityEval.detail);
    const folderObj = folderDetailRes.json?.folder || {};
    const folderContractOk = folderDetailRes.status === 200 && !Object.prototype.hasOwnProperty.call(folderObj, 'items')
      && (folderObj.source_cluster_id == null || Number.isInteger(Number(folderObj.source_cluster_id)));
    const wireChecks = [
      evaluateWirePayloadCap(folderDetailRes.bytes, { label: 'folderDetail' }),
      evaluateWirePayloadCap(cxRes.bytes, { label: 'crossover' }),
      evaluateWirePayloadCap(promotedAdsRes.bytes, { label: 'promotedAds' }),
      evaluateWirePayloadCap(folderCreatorsRes.bytes, { label: 'creators' }),
      evaluateWirePayloadCap(campaignDomainsRes.bytes, { label: 'domains' }),
      evaluateWirePayloadCap(folderPinnedDomainsRes.bytes, { label: 'pinnedDomains' }),
      evaluateWirePayloadCap(candidatesRes.bytes, { label: 'candidates' }),
      evaluateWirePayloadCap(pinGraphSeedsRes.bytes, { label: 'pinGraphSeeds' })
    ];
    addCheck(`${tag} Slimmed Room Wire Payloads < 65 KiB (Folder ${targetFolderId})`, folderContractOk && wireChecks.every((w) => w.pass), `${wireChecks.map((w) => `${w.label}=${w.kib}`).join(', ')}, noFolderItems=${!Object.prototype.hasOwnProperty.call(folderObj, 'items')}`);
  } else {
    candidatesRes = await get('/api/newborn/candidates?stage=discovered', { workspaceId: wid });
    const cands = Array.isArray(candidatesRes.json?.candidates) ? candidatesRes.json.candidates : null;
    addCheck(`${tag} GET /api/newborn/candidates?stage=discovered (Empty Fresh DB WS${wid})`, candidatesRes.status === 200 && Array.isArray(cands) && cands.every((c) => Number(c?.workspace_id ?? wid) === wid), `HTTP ${candidatesRes.status}, candidates=${cands ? cands.length : -1} (0 campaigns; :id probes skipped cleanly)`);
  }

  // 7. Keywords & Keyword Taxonomy
  await checkSsr({ path: '/keywords/fall-decor', label: 'GET /keywords/:slug HTML (< 245 KiB & zero dead symbols)', maxHtmlBytes: BYTE_BUDGETS.keywordsHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.keywords });
  const kwRes = await get('/api/keywords?limit=25', { workspaceId: wid });
  const targetKeywordId = kwRes.status === 200 ? selectRepresentativeKeywordId(kwRes.json) : null;
  if (targetKeywordId !== null) {
    await checkTaxonomyEndpoint(`/api/keywords/${targetKeywordId}/taxonomy`);
  } else {
    addCheck(`${tag} GET /api/keywords/:id/taxonomy (Empty Fresh DB WS${wid})`, kwRes.status === 200 && kwRes.json?.success !== false, `HTTP ${kwRes.status} (0 tracked keywords in WS${wid}; :id taxonomy probe skipped cleanly)`);
  }

  // 8. Pin Dossier (/pin/:id SSR + live GET /api/pins/:id when a workspace pin exists)
  const repPinId = selectRepresentativePinId({ pulse24h: pulse24h.json, pulse3d: pulse3d.json, candidatesPayload: candidatesRes?.json, watchlistPayload: watchlistApi.json });
  await checkSsr({
    path: `/pin/${repPinId || '123456789012'}`, label: 'GET /pin/:id HTML (< 195 KiB, zero x-html & V6 provenance/tombstone markers)',
    maxHtmlBytes: BYTE_BUDGETS.pinHtmlMaxBytes, forbiddenSymbols: DEAD_SYMBOLS.pin,
    extraHtmlCheck: (html) => {
      const ev = evaluatePinDossierHtmlContract(html);
      return { pass: ev.pass, detail: ev.missingMarkers.length ? `missing=${ev.missingMarkers.join(',')}` : 'markers=ok' };
    }
  });
  let pinApiPayload = null;
  if (repPinId !== null) {
    const pinApiRes = await get(`/api/pins/${repPinId}`, { workspaceId: wid });
    pinApiPayload = pinApiRes.json;
    const pinEval = evaluatePinDossierV6Contract(pinApiRes.json);
    const pinLabel = ciRedact ? '<redacted>' : repPinId;
    addCheck(`${tag} GET /api/pins/${pinLabel} (V6 Dossier <= 9 annotations, provenance & indicators)`, pinApiRes.status === 200 && pinEval.pass, `HTTP ${pinApiRes.status}, annotations=${pinEval.annotationsCount}, campaigns=${pinEval.campaignsCount}, personal=${pinEval.savedByIsPersonal}, pin404=${pinEval.isDeleted}, creator404=${pinEval.creatorRemoved404}`);
  } else {
    addCheck(`${tag} GET /api/pins/:id (Empty Fresh DB WS${wid})`, true, `0 discovered pins in WS${wid}; live dossier API probe skipped cleanly`);
  }

  const zeroSelfRefEvals = [pulse24h.json, pulse3d.json, crossoverRes?.json, candidatesRes?.json, pinApiPayload]
    .filter(Boolean)
    .map((p) => evaluateZeroSelfRefPins(p));
  const totalInspectedPins = zeroSelfRefEvals.reduce((sum, e) => sum + e.inspectedCount, 0);
  const failedSelfRef = zeroSelfRefEvals.filter((e) => !e.pass);
  addCheck(
    `${tag} Zero Self-Ref Pins & Forbidden UMP Metadata Keys`,
    failedSelfRef.length === 0,
    failedSelfRef.length === 0
      ? `inspected=${totalInspectedPins}, selfRef=0, forbiddenMetaKeys=0`
      : failedSelfRef.map((e) => (ciRedact ? `selfRef=${e.selfRefPinIds.length + e.pgSelfRefCount}, forbiddenMeta=${e.forbiddenMetadataFindings.length + e.pgForbiddenKeyCount}` : e.detail)).join(' | ')
  );

  return {
    id: wid, name: ciRedact ? `Workspace #${wid}` : ws.name, hasCookie: cookieEval.hasCookie,
    foldersCount: Array.isArray(foldersList) ? foldersList.length : 0,
    targetFolderId, targetKeywordId, representativePinId: ciRedact ? (repPinId ? '<redacted>' : null) : repPinId, domainEnrichment: enrichTelemetry.coverageState
  };
}

export async function runLiveReadOnlyVerification(env = process.env, { fetchImpl = globalThis.fetch, sleepImpl = null, healthMaxRetries = 6, healthRetryDelayMs = 5000 } = {}) {
  const baseUrl = String(env.APP_PUBLIC_URL || 'https://app.hymum.com').trim();
  const apiKey = String(env.API_SECRET_KEY || '').trim();
  const expectedSha = String(env.EXPECTED_SHA || '').trim();
  const get = (pathname, opts = {}) => fetchReadOnly(baseUrl, pathname, { apiKey, fetchImpl, ...opts });
  if (!apiKey) throw new Error('API_SECRET_KEY environment variable is required for Read-Only live HTTP verification.');

  const checks = [];
  const addCheck = (name, pass, detail, data = undefined) => { checks.push({ name, pass: Boolean(pass), detail, ...(data !== undefined ? { data } : {}) }); };
  const healthDelay = typeof sleepImpl === 'function' ? sleepImpl : (fetchImpl === globalThis.fetch ? (ms) => new Promise((r) => setTimeout(r, ms)) : null);
  const maxRetries = Math.max(0, Math.floor(Number(healthMaxRetries) || 0));
  const retryDelay = Math.max(0, Math.floor(Number(healthRetryDelayMs) || 0));
  const isHealthReady = (h) => h.status === 200 && h.json?.status === 'healthy' && shaMatches(String(h.json?.commit || ''), expectedSha) && evaluateWakeShieldEdgeRevision({ cfRayHeader: h.cfRay, wakeShieldRevHeader: h.wakeShieldRev }).pass;
  let health = await get('/api/health');
  for (let attempt = 1; attempt <= maxRetries && !isHealthReady(health); attempt++) {
    if (healthDelay && retryDelay > 0) await healthDelay(retryDelay);
    health = await get('/api/health');
  }
  const deployedCommit = String(health.json?.commit || '');
  addCheck(
    'GET /api/health',
    health.status === 200 && health.json?.status === 'healthy' && shaMatches(deployedCommit, expectedSha),
    `HTTP ${health.status}, status=${health.json?.status || 'none'}, commit=${deployedCommit || 'none'}${expectedSha ? ` (expected ${expectedSha.slice(0, 7)})` : ''}`
  );

  const cfProxyTrust = evaluateCloudflareProxyTrustConfig({
    targetUrl: baseUrl,
    cfRayHeader: health.cfRay,
    trustCloudflareHeader: env.TRUST_CLOUDFLARE_HEADER
  });
  if (!cfProxyTrust.pass || cfProxyTrust.hasCfRay) {
    addCheck('Cloudflare Loopback Proxy Trust (CF-Ray vs TRUST_CLOUDFLARE_HEADER=1)', cfProxyTrust.pass, cfProxyTrust.detail);
  }
  const wsRevEval = evaluateWakeShieldEdgeRevision({ cfRayHeader: health.cfRay, wakeShieldRevHeader: health.wakeShieldRev });
  if (!wsRevEval.pass || wsRevEval.hasCfRay || wsRevEval.actualRev) {
    addCheck('Cloudflare Wake-Shield Edge Protocol Revision (x-pae-wake-shield-rev)', wsRevEval.pass, wsRevEval.detail);
  }
  const wsCronEval = evaluateWakeShieldCronReadiness({ cfRayHeader: health.cfRay, wakeShieldRevHeader: health.wakeShieldRev, wakeShieldCronReadyHeader: health.wakeShieldCronReady });
  if (wsCronEval.viaEdge) {
    addCheck('Cloudflare Wake-Shield Cron Readiness (Diagnostic Telemetry)', wsCronEval.pass, wsCronEval.detail, { state: wsCronEval.state, cronReady: wsCronEval.cronReady, warning: wsCronEval.warning });
  }

  const vendorSpecs = [
    { path: '/vendor/tailwind.css', expectedType: 'text/css' },
    { path: '/vendor/alpine.min.js', expectedType: 'javascript' },
    { path: '/vendor/pae-icons.svg', expectedType: 'image/svg+xml' }
  ];
  const vendorDetails = [];
  let allVendorsOk = true;
  for (const spec of vendorSpecs) {
    const assetRes = await get(spec.path);
    if (assetRes.status !== 200 || assetRes.bytes <= 0 || !assetRes.contentType.toLowerCase().includes(spec.expectedType)) allVendorsOk = false;
    vendorDetails.push(`${spec.path}:HTTP${assetRes.status}(${formatKiB(assetRes.bytes)})`);
  }
  const headCssRes = await get('/vendor/tailwind.css', { method: 'HEAD' });
  if (headCssRes.status !== 200 || !headCssRes.contentType.toLowerCase().includes('text/css')) allVendorsOk = false;
  vendorDetails.push(`HEAD /vendor/tailwind.css:HTTP${headCssRes.status}`);
  addCheck('GET /vendor/* self-hosted UI assets (200 OK)', allVendorsOk, vendorDetails.join(', '));

  const workspacesRes = await get('/api/workspaces');
  const activeWorkspaces = extractActiveWorkspaces(workspacesRes.json);
  const wsIds = activeWorkspaces.map((w) => w.id);
  addCheck(
    'GET /api/workspaces (Dynamic Active Workspaces Discovery)',
    workspacesRes.status === 200 && workspacesRes.json?.success !== false && activeWorkspaces.length > 0,
    `HTTP ${workspacesRes.status}, active=[${wsIds.join(',')}]`
  );
  const sweepTargets = activeWorkspaces.length > 0 ? activeWorkspaces : [{ id: 1, name: 'Default Workspace', slug: 'default', is_default: true }];

  const workspaceSummaries = [];
  const ciRedact = isCiRedactionEnabled(env);
  for (let i = 0; i < sweepTargets.length; i++) {
    workspaceSummaries.push(await verifyWorkspaceSlice({ ws: sweepTargets[i], isPrimary: i === 0, get, addCheck, ciRedact }));
  }

  const primarySummary = workspaceSummaries[0];
  const retiredPaths = [`/campaigns/${primarySummary?.targetFolderId ?? 1}/inbox`, '/pulse', '/pins/123456789012'];
  const retiredDetails = [];
  let retiredOk = true;
  for (const p of retiredPaths) {
    const res = await get(p, { redirect: 'manual' });
    if (res.status !== 404) retiredOk = false;
    retiredDetails.push(`${p}:HTTP${res.status}`);
  }
  addCheck('GET retired SSR aliases (/pulse, /pins/:id, /campaigns/:id/inbox -> 404)', retiredOk, retiredDetails.join(', '));

  const candMalformed = await get('/api/newborn/candidates?folder_id=5.5', { workspaceId: primarySummary?.id ?? 1 });
  addCheck('GET /api/newborn/candidates?folder_id=5.5 (Malformed -> 400)', candMalformed.status === 400, `HTTP ${candMalformed.status} (expected 400)`);

  const altWsId = sweepTargets.length > 1 ? sweepTargets[1].id : selectSecondaryWorkspaceId(workspacesRes.json);
  if (altWsId) {
    for (const src of workspaceSummaries) {
      if (src.targetFolderId === null) continue;
      const peer = workspaceSummaries.find((w) => w.id !== src.id);
      if (!peer) continue;
      const candCrossWs = await get(`/api/newborn/candidates?folder_id=${src.targetFolderId}`, { workspaceId: peer.id });
      const taxCrossWs = await get(`/api/folders/${src.targetFolderId}/taxonomy?surface=all`, { workspaceId: peer.id });
      addCheck(
        `GET /api/newborn/candidates?folder_id=${src.targetFolderId} in WS${peer.id} (Cross-WS -> 404)`,
        candCrossWs.status === 404 && taxCrossWs.status === 404,
        `candidates=HTTP${candCrossWs.status}, taxonomy=HTTP${taxCrossWs.status} (expected 404, workspaces=[${wsIds.join(',')}])`
      );
    }
    const candAlt = await get('/api/newborn/candidates', { workspaceId: altWsId });
    const altList = Array.isArray(candAlt.json?.candidates) ? candAlt.json.candidates : null;
    addCheck(
      `GET /api/newborn/candidates (WS${altWsId} folder_id=null isolation)`,
      candAlt.status === 200 && Array.isArray(altList) && altList.every((c) => Number(c?.workspace_id ?? altWsId) === altWsId),
      `HTTP ${candAlt.status}, candidates=${altList ? altList.length : -1} (ws=${altWsId})`
    );
  } else {
    const staleFallbackRes = await get('/api/workspaces/settings', { workspaceId: 999999 });
    const resolvedWs = Number(staleFallbackRes.json?.workspace_id || 0);
    addCheck(
      'Cross-Workspace Isolation & Stale-ID Fallback (Single-WS DB)',
      workspacesRes.status === 200 && staleFallbackRes.status === 200 && resolvedWs === (primarySummary?.id ?? 1),
      `Only Workspace ${primarySummary?.id ?? 1} exists on live DB (ids=[${wsIds.join(',') || '1'}]); stale WS 999999 safely fell back to ws=${resolvedWs}`
    );
  }

  return {
    allPassed: checks.every((c) => c.pass), target: redactCredentialSecrets(baseUrl), commit: deployedCommit,
    timestamp: new Date().toISOString(), workspacesChecked: sweepTargets.map((w) => w.id),
    workspaceSummaries, passedCount: checks.filter((c) => c.pass).length, totalCount: checks.length, checks
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runLiveReadOnlyVerification(process.env)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      appendStepSummary(formatMarkdownSummary(report, { env: process.env }));
      process.exit(report.allPassed ? 0 : 1);
    })
    .catch((err) => {
      console.error(`❌ Live Read-Only verification error: ${redactCredentialSecrets(err?.message || String(err))}`);
      process.exit(1);
    });
}
