#!/usr/bin/env node

/**
 * scripts/verify-live-readonly.mjs
 *
 * Strictly Read-Only (ZERO MUTATIONS) Live Production Verifier for PAE v6.
 * - Uses ONLY HTTP GET (never refresh=true, never POST/PUT/PATCH/DELETE).
 * - Optional InstaBox VM diagnostics run strictly read-only commands
 *   (git rev-parse, systemctl is-active, journalctl, and BEGIN READ ONLY; ... ROLLBACK;).
 * - Never prints, logs, or persists API_SECRET_KEY or INSTABOX_API_KEY.
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  BYTE_BUDGETS,
  DEAD_SYMBOLS,
  RETIRED_PULSE_WINDOWS,
  fetchReadOnly,
  formatKiB,
  shaMatches,
  evaluateHtmlBudgetsAndSymbols,
  evaluatePulsePayload,
  evaluateTaxonomyPayload,
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId,
  selectRepresentativeKeywordId,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload,
  formatMarkdownSummary
} from './lib/verify-live-evaluators.mjs';
import { runInstaboxReadOnlyChecks } from './lib/verify-live-vm.mjs';

export {
  shaMatches,
  evaluateHtmlBudgetsAndSymbols,
  evaluatePulsePayload,
  evaluateTaxonomyPayload,
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId,
  selectRepresentativeKeywordId,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload
};

export async function runLiveReadOnlyVerification(env = process.env, { fetchImpl = globalThis.fetch } = {}) {
  const baseUrl = String(env.APP_PUBLIC_URL || 'https://app.hymum.com').trim();
  const apiKey = String(env.API_SECRET_KEY || '').trim();
  const instaboxKey = String(env.INSTABOX_API_KEY || '').trim();
  const machineId = String(env.INSTABOX_MACHINE_ID || 'm_agq2t32m5xv5joj67rqoze5h4u').trim();
  const expectedSha = String(env.EXPECTED_SHA || '').trim();
  const get = (pathname, opts = {}) => fetchReadOnly(baseUrl, pathname, { apiKey, fetchImpl, ...opts });

  if (!apiKey) {
    throw new Error('API_SECRET_KEY environment variable is required for Read-Only live HTTP verification.');
  }

  const checks = [];
  const addCheck = (name, pass, detail, data = undefined) => {
    checks.push({ name, pass: Boolean(pass), detail, ...(data !== undefined ? { data } : {}) });
  };

  // 1. /api/health (with gentle read-only wake retry for cold InstaBox VM)
  let health = await get('/api/health');
  for (let attempt = 1; attempt <= 3 && (health.status !== 200 || health.json?.status !== 'healthy'); attempt++) {
    if (fetchImpl === globalThis.fetch) {
      await new Promise((r) => setTimeout(r, 4000));
    }
    health = await get('/api/health');
  }
  const deployedCommit = String(health.json?.commit || '');
  const healthOk = health.status === 200
    && health.json?.status === 'healthy'
    && shaMatches(deployedCommit, expectedSha);
  addCheck(
    'GET /api/health',
    healthOk,
    `HTTP ${health.status}, status=${health.json?.status || 'none'}, commit=${deployedCommit || 'none'}${expectedSha ? ` (expected ${expectedSha.slice(0, 7)})` : ''}`
  );

  // 1b. Self-hosted vendored UI assets (zero CDN dependency)
  const vendorSpecs = [
    { path: '/vendor/tailwind.css', expectedType: 'text/css' },
    { path: '/vendor/alpine.min.js', expectedType: 'javascript' },
    { path: '/vendor/lucide.min.js', expectedType: 'javascript' }
  ];
  const vendorDetails = [];
  let allVendorsOk = true;
  for (const spec of vendorSpecs) {
    const assetRes = await get(spec.path);
    const ok = assetRes.status === 200
      && assetRes.bytes > 0
      && assetRes.contentType.toLowerCase().includes(spec.expectedType);
    if (!ok) allVendorsOk = false;
    vendorDetails.push(`${spec.path}:HTTP${assetRes.status}(${formatKiB(assetRes.bytes)})`);
  }
  addCheck('GET /vendor/* self-hosted UI assets (200 OK)', allVendorsOk, vendorDetails.join(', '));

  // 2. /radar + /api/pulse/24h & /api/pulse/3d (200) + retired windows (400) + /api/creators + /api/domains
  const radarPage = await get('/radar');
  const radarHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/radar',
    html: radarPage.text,
    maxBytes: BYTE_BUDGETS.radarHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.radar,
    requiredSubstrings: ['Rising Pins Studio', '24h', '3d']
  });
  addCheck(
    'GET /radar HTML (< 150 KiB & zero dead tabs)',
    radarPage.status === 200 && radarHtmlCheck.pass,
    `HTTP ${radarPage.status}, ${radarHtmlCheck.kib}, forbidden=${radarHtmlCheck.foundForbidden.join(',') || 'none'}, missing=${radarHtmlCheck.missingRequired.join(',') || 'none'}`
  );

  const pulse24h = await get('/api/pulse/24h');
  const pulse24hEval = evaluatePulsePayload(pulse24h.json, pulse24h.bytes, '24h');
  addCheck(
    'GET /api/pulse/24h (200 OK & Budget < 900 KiB)',
    pulse24h.status === 200 && pulse24hEval.pass,
    `HTTP ${pulse24h.status}, ${pulse24hEval.kib}, samples=${pulse24hEval.sampleCount}, finiteSaves=${pulse24hEval.finiteSavesCount}, finiteVel=${pulse24hEval.finiteVelocityCount}`
  );

  const pulse3d = await get('/api/pulse/3d');
  const pulse3dEval = evaluatePulsePayload(pulse3d.json, pulse3d.bytes, '3d');
  addCheck(
    'GET /api/pulse/3d (200 OK & Budget < 900 KiB)',
    pulse3d.status === 200 && pulse3dEval.pass,
    `HTTP ${pulse3d.status}, ${pulse3dEval.kib}, samples=${pulse3dEval.sampleCount}, finiteSaves=${pulse3dEval.finiteSavesCount}, finiteVel=${pulse3dEval.finiteVelocityCount}`
  );

  const retiredWindowDetails = [];
  let retiredWindowsRejected = true;
  for (const win of RETIRED_PULSE_WINDOWS) {
    const res = await get(`/api/pulse/${win}`);
    if (res.status !== 400) retiredWindowsRejected = false;
    retiredWindowDetails.push(`${win}:HTTP${res.status}`);
  }
  addCheck('GET /api/pulse/{5d,7d,10d,15d,30d} (Retired -> 400)', retiredWindowsRejected, retiredWindowDetails.join(', '));

  const creatorsRes = await get('/api/creators');
  const creatorsEval = evaluateCreatorsPayload(creatorsRes.json);
  addCheck(
    'GET /api/creators (Creator Hub & catalog pins)',
    creatorsRes.status === 200 && creatorsEval.pass,
    `HTTP ${creatorsRes.status}, creators=${creatorsEval.competitorsCount}, pins=${creatorsEval.pinsTracked}, audience=${creatorsEval.audience}`
  );

  const domainsRes = await get('/api/domains?limit=25');
  const domainsEval = evaluateDomainsPayload(domainsRes.json);
  addCheck(
    'GET /api/domains (Domain Radar 24h gain)',
    domainsRes.status === 200 && domainsEval.pass,
    `HTTP ${domainsRes.status}, domains=${domainsEval.domainsCount}/${domainsEval.totalDomains}, finiteVel=${domainsEval.withFiniteVelocity}`
  );

  // 3. /discover + /api/workspaces/settings + /api/newborn/launchpad (50/75/100)
  const discoverPage = await get('/discover');
  const discoverHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/discover',
    html: discoverPage.text,
    maxBytes: BYTE_BUDGETS.discoverHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.discover,
    requiredSubstrings: ['Workspace Defaults']
  });
  addCheck(
    'GET /discover HTML (< 225 KiB & zero dead symbols)',
    discoverPage.status === 200 && discoverHtmlCheck.pass,
    `HTTP ${discoverPage.status}, ${discoverHtmlCheck.kib}, forbidden=${discoverHtmlCheck.foundForbidden.join(',') || 'none'}, missing=${discoverHtmlCheck.missingRequired.join(',') || 'none'}`
  );

  const wsSettingsRes = await get('/api/workspaces/settings', { workspaceId: 1 });
  const wsSettingsEval = evaluateWorkspaceSettingsPayload(wsSettingsRes.json);
  addCheck(
    'GET /api/workspaces/settings (SSOT defaults)',
    wsSettingsRes.status === 200 && wsSettingsEval.pass,
    `HTTP ${wsSettingsRes.status}, ws=${wsSettingsEval.workspaceId}, min_repins=${wsSettingsEval.minRepins}, max_boards=${wsSettingsEval.maxBoards}`
  );

  const launchpadDetails = [];
  let launchpadOk = true;
  for (const lim of [50, 75, 100]) {
    const lp = await get(`/api/newborn/launchpad?limit=${lim}`);
    const trendsCount = Array.isArray(lp.json?.trends)
      ? lp.json.trends.length
      : (Array.isArray(lp.json?.items) ? lp.json.items.length : 0);
    if (lp.status !== 200 || lp.json?.success === false) launchpadOk = false;
    launchpadDetails.push(`limit=${lim}:HTTP${lp.status}(n=${trendsCount})`);
  }
  addCheck('GET /api/newborn/launchpad (50/75/100 Trends)', launchpadOk, launchpadDetails.join(', '));

  // 4. Dynamic WS1 campaign discovery + V6 /campaigns SSR + empty-DB-safe isolation checks
  const ws1FoldersRes = await get('/api/folders', { workspaceId: 1 });
  const ws1FoldersList = Array.isArray(ws1FoldersRes.json?.folders)
    ? ws1FoldersRes.json.folders
    : (Array.isArray(ws1FoldersRes.json) ? ws1FoldersRes.json : null);
  addCheck(
    'GET /api/folders (WS1 campaigns list)',
    ws1FoldersRes.status === 200 && ws1FoldersRes.json?.success !== false && Array.isArray(ws1FoldersList),
    `HTTP ${ws1FoldersRes.status}, campaigns=${Array.isArray(ws1FoldersList) ? ws1FoldersList.length : -1}`
  );
  const targetFolderId = (Array.isArray(ws1FoldersList) && Number(ws1FoldersList[0]?.id) > 0)
    ? Number(ws1FoldersList[0].id)
    : null;

  const campaignsIndex = await get('/campaigns');
  const campaignsIndexCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/campaigns',
    html: campaignsIndex.text,
    maxBytes: BYTE_BUDGETS.foldersHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.folders,
    requiredSubstrings: ['Inherited from /settings']
  });
  addCheck(
    'GET /campaigns HTML (< 215 KiB & V6 /settings inheritance)',
    campaignsIndex.status === 200 && campaignsIndexCheck.pass,
    `HTTP ${campaignsIndex.status}, ${campaignsIndexCheck.kib}, forbidden=${campaignsIndexCheck.foundForbidden.join(',') || 'none'}, missing=${campaignsIndexCheck.missingRequired.join(',') || 'none'}`
  );

  const scopeTargetId = targetFolderId ?? 1;
  const retiredSsrAliasPaths = [`/campaigns/${scopeTargetId}/inbox`, '/pulse', '/pins/123456789012'];
  const retiredAliasDetails = [];
  let retiredAliasesOk = true;
  for (const aliasPath of retiredSsrAliasPaths) {
    const aliasRes = await get(aliasPath, { redirect: 'manual' });
    if (aliasRes.status !== 404) retiredAliasesOk = false;
    retiredAliasDetails.push(`${aliasPath}:HTTP${aliasRes.status}`);
  }
  addCheck(
    'GET retired SSR aliases (/pulse, /pins/:id, /campaigns/:id/inbox -> 404)',
    retiredAliasesOk,
    retiredAliasDetails.join(', ')
  );

  const canonicalNewbornScope = await get(`/campaigns/${scopeTargetId}?scope=newborn`);
  const canonicalNewbornCheck = evaluateHtmlBudgetsAndSymbols({
    path: `/campaigns/${scopeTargetId}?scope=newborn`,
    html: canonicalNewbornScope.text,
    maxBytes: BYTE_BUDGETS.foldersHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.folders,
    requiredSubstrings: ['Inherited from /settings']
  });
  addCheck(
    `GET /campaigns/${scopeTargetId}?scope=newborn (Canonical 200 OK)`,
    canonicalNewbornScope.status === 200 && canonicalNewbornCheck.pass,
    `HTTP ${canonicalNewbornScope.status}, ${canonicalNewbornCheck.kib}, forbidden=${canonicalNewbornCheck.foundForbidden.join(',') || 'none'}`
  );

  if (targetFolderId !== null) {
    const campaignDetail = await get(`/campaigns/${targetFolderId}`);
    const campaignDetailCheck = evaluateHtmlBudgetsAndSymbols({
      path: `/campaigns/${targetFolderId}`,
      html: campaignDetail.text,
      maxBytes: BYTE_BUDGETS.foldersHtmlMaxBytes,
      forbiddenSymbols: DEAD_SYMBOLS.folders,
      requiredSubstrings: ['Inherited from /settings']
    });
    addCheck(
      `GET /campaigns/${targetFolderId} HTML (< 215 KiB & V6 /settings inheritance)`,
      campaignDetail.status === 200 && campaignDetailCheck.pass,
      `HTTP ${campaignDetail.status}, ${campaignDetailCheck.kib}, forbidden=${campaignDetailCheck.foundForbidden.join(',') || 'none'}, missing=${campaignDetailCheck.missingRequired.join(',') || 'none'}`
    );

    const taxRes = await get(`/api/folders/${targetFolderId}/taxonomy?surface=all`, { workspaceId: 1 });
    const taxEval = evaluateTaxonomyPayload(taxRes.json, taxRes.bytes);
    addCheck(
      `GET /api/folders/${targetFolderId}/taxonomy (Budget < 150 KiB)`,
      taxRes.status === 200 && taxEval.pass,
      `HTTP ${taxRes.status}, ${taxEval.kib}`
    );

    const campaignDiscover = await get(`/campaigns/${targetFolderId}/discover`);
    const campaignDiscoverCheck = evaluateHtmlBudgetsAndSymbols({
      path: `/campaigns/${targetFolderId}/discover`,
      html: campaignDiscover.text,
      maxBytes: BYTE_BUDGETS.discoverHtmlMaxBytes,
      forbiddenSymbols: DEAD_SYMBOLS.discover,
      requiredSubstrings: ['Open in Discovery Studio']
    });
    addCheck(
      `GET /campaigns/${targetFolderId}/discover HTML (< 225 KiB & Open in Discovery Studio)`,
      campaignDiscover.status === 200 && campaignDiscoverCheck.pass,
      `HTTP ${campaignDiscover.status}, ${campaignDiscoverCheck.kib}, forbidden=${campaignDiscoverCheck.foundForbidden.join(',') || 'none'}, missing=${campaignDiscoverCheck.missingRequired.join(',') || 'none'}`
    );

    const candFolderWs1 = await get(`/api/newborn/candidates?folder_id=${targetFolderId}&stage=discovered`, { workspaceId: 1 });
    const ws1Candidates = Array.isArray(candFolderWs1.json?.candidates) ? candFolderWs1.json.candidates : null;
    const ws1FolderOwnershipOk = Array.isArray(ws1Candidates) && ws1Candidates.every((c) => (
      Number(c?.workspace_id ?? 1) === 1 &&
      (c?.folder_id === null || c?.folder_id === undefined || Number(c.folder_id) === targetFolderId)
    ));
    addCheck(
      `GET /api/newborn/candidates?folder_id=${targetFolderId}&stage=discovered (WS1 scoped ownership)`,
      candFolderWs1.status === 200 && ws1FolderOwnershipOk,
      `HTTP ${candFolderWs1.status}, candidates=${ws1Candidates ? ws1Candidates.length : -1}, folder_id=${targetFolderId}`
    );
  } else {
    const candWs1 = await get('/api/newborn/candidates?stage=discovered', { workspaceId: 1 });
    const ws1Candidates = Array.isArray(candWs1.json?.candidates) ? candWs1.json.candidates : null;
    const ws1OwnershipOk = Array.isArray(ws1Candidates)
      && ws1Candidates.every((c) => Number(c?.workspace_id ?? 1) === 1);
    addCheck(
      'GET /api/newborn/candidates?stage=discovered (Empty Fresh DB WS1)',
      candWs1.status === 200 && ws1OwnershipOk,
      `HTTP ${candWs1.status}, candidates=${ws1Candidates ? ws1Candidates.length : -1} (0 campaigns; :id detail probes skipped cleanly)`
    );
  }

  const candMalformed = await get('/api/newborn/candidates?folder_id=5.5', { workspaceId: 1 });
  addCheck(
    'GET /api/newborn/candidates?folder_id=5.5 (Malformed -> 400)',
    candMalformed.status === 400,
    `HTTP ${candMalformed.status} (expected 400)`
  );

  // Discover real workspaces (Read-Only) so cross-workspace checks target an existing non-default workspace ID
  const workspacesRes = await get('/api/workspaces', { workspaceId: 1 });
  const wsList = Array.isArray(workspacesRes.json?.workspaces) ? workspacesRes.json.workspaces : [];
  const wsIds = wsList.map((w) => Number(w?.id)).filter((n) => Number.isInteger(n) && n > 0);
  const altWsId = selectSecondaryWorkspaceId(workspacesRes.json);

  if (altWsId) {
    if (targetFolderId !== null) {
      const candCrossWs = await get(`/api/newborn/candidates?folder_id=${targetFolderId}`, { workspaceId: altWsId });
      addCheck(
        `GET /api/newborn/candidates?folder_id=${targetFolderId} in WS${altWsId} (Cross-WS -> 404)`,
        candCrossWs.status === 404,
        `HTTP ${candCrossWs.status} (expected 404, workspaces=[${wsIds.join(',')}])`
      );
    }

    const candNullAltWs = await get('/api/newborn/candidates', { workspaceId: altWsId });
    const altNullCount = Array.isArray(candNullAltWs.json?.candidates) ? candNullAltWs.json.candidates.length : -1;
    const altIsolatedOk = candNullAltWs.status === 200
      && altNullCount >= 0
      && (candNullAltWs.json?.candidates || []).every((c) => Number(c?.workspace_id ?? altWsId) === altWsId);
    addCheck(
      `GET /api/newborn/candidates (WS${altWsId} folder_id=null isolation)`,
      altIsolatedOk,
      `HTTP ${candNullAltWs.status}, candidates=${altNullCount} (ws=${altWsId})`
    );
  } else {
    const staleFallbackRes = await get('/api/workspaces/settings', { workspaceId: 999999 });
    const resolvedWs = Number(staleFallbackRes.json?.workspace_id || 0);
    addCheck(
      'Cross-Workspace Isolation & Stale-ID Fallback (Single-WS DB)',
      workspacesRes.status === 200 && staleFallbackRes.status === 200 && resolvedWs === 1,
      `Only Workspace 1 exists on live DB (ids=[${wsIds.join(',') || '1'}]); stale WS 999999 safely fell back to ws=${resolvedWs} (multi-WS 404 verified by offline tests)`
    );
  }

  // 5. V6 SSR Budgets (/pin/:id < 195 KiB, /keywords/:slug < 245 KiB), /creators, /watchlist, /settings
  const pinPage = await get('/pin/123456789012');
  const pinHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/pin/123456789012',
    html: pinPage.text,
    maxBytes: BYTE_BUDGETS.pinHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.pin
  });
  addCheck(
    'GET /pin/:id HTML (< 195 KiB & zero x-html)',
    pinPage.status === 200 && pinHtmlCheck.pass,
    `HTTP ${pinPage.status}, ${pinHtmlCheck.kib}, forbidden=${pinHtmlCheck.foundForbidden.join(',') || 'none'}`
  );

  const kwPage = await get('/keywords/fall-decor');
  const kwHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/keywords/fall-decor',
    html: kwPage.text,
    maxBytes: BYTE_BUDGETS.keywordsHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.keywords
  });
  addCheck(
    'GET /keywords/:slug HTML (< 245 KiB & zero dead symbols)',
    kwPage.status === 200 && kwHtmlCheck.pass,
    `HTTP ${kwPage.status}, ${kwHtmlCheck.kib}, forbidden=${kwHtmlCheck.foundForbidden.join(',') || 'none'}`
  );

  const ws1KeywordsRes = await get('/api/keywords?limit=25', { workspaceId: 1 });
  const targetKeywordId = ws1KeywordsRes.status === 200 ? selectRepresentativeKeywordId(ws1KeywordsRes.json) : null;
  if (targetKeywordId !== null) {
    const kwTaxRes = await get(`/api/keywords/${targetKeywordId}/taxonomy?surface=all`, { workspaceId: 1 });
    const kwTaxEval = evaluateTaxonomyPayload(kwTaxRes.json, kwTaxRes.bytes);
    addCheck(
      `GET /api/keywords/${targetKeywordId}/taxonomy (Budget < 150 KiB)`,
      kwTaxRes.status === 200 && kwTaxEval.pass,
      `HTTP ${kwTaxRes.status}, ${kwTaxEval.kib}`
    );
  } else {
    addCheck(
      'GET /api/keywords/:id/taxonomy (Empty Fresh DB WS1)',
      ws1KeywordsRes.status === 200 && ws1KeywordsRes.json?.success !== false,
      `HTTP ${ws1KeywordsRes.status} (0 tracked keywords in WS1; :id taxonomy probe skipped cleanly)`
    );
  }

  const creatorsPage = await get('/creators', { redirect: 'manual' });
  const creatorsHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/creators',
    html: creatorsPage.text,
    maxBytes: 300 * 1024,
    requiredSubstrings: ['Creators Radar', 'All Creators', '24h Surges', 'Watchlisted']
  });
  addCheck(
    'GET /creators HTML (V6 Creator Hub 200 OK)',
    creatorsPage.status === 200 && creatorsHtmlCheck.pass,
    `HTTP ${creatorsPage.status}, ${creatorsHtmlCheck.kib}, missing=${creatorsHtmlCheck.missingRequired.join(',') || 'none'}`
  );

  const watchlistPage = await get('/watchlist');
  const watchlistApi = await get('/api/watchlist', { workspaceId: 1 });
  addCheck(
    'GET /watchlist & /api/watchlist',
    watchlistPage.status === 200 && watchlistApi.status === 200 && Boolean(watchlistApi.json?.success),
    `HTML HTTP ${watchlistPage.status} (${formatKiB(watchlistPage.bytes)}), API HTTP ${watchlistApi.status}, items=${Array.isArray(watchlistApi.json?.items) ? watchlistApi.json.items.length : 'n/a'}`
  );

  const settingsPage = await get('/settings');
  const cookieApi = await get('/api/workspaces/cookie', { workspaceId: 1 });
  const cookieEval = evaluateCookieWriteOnlyPayload(cookieApi.json);
  addCheck(
    'GET /settings & /api/workspaces/cookie (Zone A Write-Only)',
    settingsPage.status === 200 && cookieApi.status === 200 && cookieEval.pass,
    `HTML HTTP ${settingsPage.status}, API HTTP ${cookieApi.status}, has_cookie=${cookieEval.hasCookie}, preview=${cookieEval.preview || '""'}, leaked=${cookieEval.leakedSecret}`
  );

  // 6. Optional InstaBox VM Read-Only Checks
  await runInstaboxReadOnlyChecks({
    instaboxKey,
    machineId,
    expectedSha,
    deployedCommit,
    addCheck
  });

  const allPassed = checks.every((c) => c.pass);
  const report = {
    allPassed,
    target: baseUrl,
    commit: deployedCommit,
    timestamp: new Date().toISOString(),
    passedCount: checks.filter((c) => c.pass).length,
    totalCount: checks.length,
    checks
  };

  return report;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runLiveReadOnlyVerification(process.env)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatMarkdownSummary(report), 'utf8');
      }
      process.exit(report.allPassed ? 0 : 1);
    })
    .catch((err) => {
      console.error(`❌ Live Read-Only verification error: ${err.message}`);
      process.exit(1);
    });
}
