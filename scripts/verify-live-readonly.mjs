#!/usr/bin/env node

/**
 * scripts/verify-live-readonly.mjs
 *
 * Strictly Read-Only (ZERO MUTATIONS) Live Production Verifier for PAE v4.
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
  byteLengthUtf8,
  formatKiB,
  shaMatches,
  evaluateHtmlBudgetsAndSymbols,
  evaluatePulsePayload,
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload,
  formatMarkdownSummary
} from './lib/verify-live-evaluators.mjs';
import { runInstaboxReadOnlyChecks } from './lib/verify-live-vm.mjs';

export {
  shaMatches,
  evaluateHtmlBudgetsAndSymbols,
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluateWorkspaceSettingsPayload,
  selectSecondaryWorkspaceId,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload
};

async function fetchReadOnly(baseUrl, pathname, { apiKey, workspaceId = null, redirect = 'follow', timeoutMs = 20000 } = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${pathname}`;
  const headers = {
    Accept: 'application/json, text/html;q=0.9',
    'User-Agent': 'PAE-ReadOnly-Verifier/1.0'
  };
  if (apiKey) headers['x-api-key'] = apiKey;
  if (workspaceId != null) {
    headers['x-workspace-id'] = String(workspaceId);
    headers.Cookie = `pae_workspace_id=${workspaceId}`;
  }
  const res = await fetch(url, {
    method: 'GET',
    headers,
    redirect,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  const bytes = byteLengthUtf8(text);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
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

async function runLiveReadOnlyVerification(env = process.env) {
  const baseUrl = String(env.APP_PUBLIC_URL || 'https://app.hymum.com').trim();
  const apiKey = String(env.API_SECRET_KEY || '').trim();
  const instaboxKey = String(env.INSTABOX_API_KEY || '').trim();
  const machineId = String(env.INSTABOX_MACHINE_ID || 'm_agq2t32m5xv5joj67rqoze5h4u').trim();
  const expectedSha = String(env.EXPECTED_SHA || '').trim();

  if (!apiKey) {
    throw new Error('API_SECRET_KEY environment variable is required for Read-Only live HTTP verification.');
  }

  const checks = [];
  const addCheck = (name, pass, detail, data = undefined) => {
    checks.push({ name, pass: Boolean(pass), detail, ...(data !== undefined ? { data } : {}) });
  };

  // 1. /api/health (with gentle read-only wake retry for cold InstaBox VM)
  let health = await fetchReadOnly(baseUrl, '/api/health', { apiKey });
  for (let attempt = 1; attempt <= 3 && (health.status !== 200 || health.json?.status !== 'healthy'); attempt++) {
    await new Promise((r) => setTimeout(r, 4000));
    health = await fetchReadOnly(baseUrl, '/api/health', { apiKey });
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

  // 2. /radar + /api/pulse/24h (+ 5d/7d/10d/15d) + /api/creators + /api/domains
  const radarPage = await fetchReadOnly(baseUrl, '/radar', { apiKey });
  const radarHtmlCheck = evaluateHtmlBudgetsAndSymbols({
    path: '/radar',
    html: radarPage.text,
    maxBytes: 300 * 1024,
    requiredSubstrings: ['fmtSigned', '24h Pulse', 'Creator Hub', 'Domain Radar']
  });
  addCheck(
    'GET /radar HTML',
    radarPage.status === 200 && radarHtmlCheck.pass,
    `HTTP ${radarPage.status}, ${radarHtmlCheck.kib}, missing=${radarHtmlCheck.missingRequired.join(',') || 'none'}`
  );

  const pulse24h = await fetchReadOnly(baseUrl, '/api/pulse/24h', { apiKey });
  const pulse24hEval = evaluatePulsePayload(pulse24h.json, pulse24h.bytes, '24h');
  addCheck(
    'GET /api/pulse/24h (Budget < 900 KiB)',
    pulse24h.status === 200 && pulse24hEval.pass,
    `HTTP ${pulse24h.status}, ${pulse24hEval.kib}, samples=${pulse24hEval.sampleCount}, finiteSaves=${pulse24hEval.finiteSavesCount}, finiteVel=${pulse24hEval.finiteVelocityCount}`
  );

  const windowDetails = [];
  let allWindowsOk = true;
  for (const win of ['5d', '7d', '10d', '15d']) {
    const res = await fetchReadOnly(baseUrl, `/api/pulse/24h?window=${win}`, { apiKey });
    const ev = evaluatePulsePayload(res.json, res.bytes, win);
    if (res.status !== 200 || !ev.pass) allWindowsOk = false;
    windowDetails.push(`${win}:HTTP${res.status}(n=${ev.sampleCount})`);
  }
  addCheck('GET /api/pulse/24h windows (5d/7d/10d/15d)', allWindowsOk, windowDetails.join(', '));

  const creatorsRes = await fetchReadOnly(baseUrl, '/api/creators', { apiKey });
  const creatorsEval = evaluateCreatorsPayload(creatorsRes.json);
  addCheck(
    'GET /api/creators (Creator Hub & catalog pins)',
    creatorsRes.status === 200 && creatorsEval.pass,
    `HTTP ${creatorsRes.status}, creators=${creatorsEval.competitorsCount}, pins=${creatorsEval.pinsTracked}, audience=${creatorsEval.audience}`
  );

  const domainsRes = await fetchReadOnly(baseUrl, '/api/domains?limit=25', { apiKey });
  const domainsEval = evaluateDomainsPayload(domainsRes.json);
  addCheck(
    'GET /api/domains (Domain Radar 24h gain)',
    domainsRes.status === 200 && domainsEval.pass,
    `HTTP ${domainsRes.status}, domains=${domainsEval.domainsCount}/${domainsEval.totalDomains}, finiteVel=${domainsEval.withFiniteVelocity}`
  );

  // 3. /discover + /api/workspaces/settings + /api/newborn/launchpad (50/75/100)
  const discoverPage = await fetchReadOnly(baseUrl, '/discover', { apiKey });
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

  const wsSettingsRes = await fetchReadOnly(baseUrl, '/api/workspaces/settings', { apiKey, workspaceId: 1 });
  const wsSettingsEval = evaluateWorkspaceSettingsPayload(wsSettingsRes.json);
  addCheck(
    'GET /api/workspaces/settings (SSOT defaults)',
    wsSettingsRes.status === 200 && wsSettingsEval.pass,
    `HTTP ${wsSettingsRes.status}, ws=${wsSettingsEval.workspaceId}, min_repins=${wsSettingsEval.minRepins}, max_boards=${wsSettingsEval.maxBoards}`
  );

  const launchpadDetails = [];
  let launchpadOk = true;
  for (const lim of [50, 75, 100]) {
    const lp = await fetchReadOnly(baseUrl, `/api/newborn/launchpad?limit=${lim}`, { apiKey });
    const trendsCount = Array.isArray(lp.json?.trends)
      ? lp.json.trends.length
      : (Array.isArray(lp.json?.items) ? lp.json.items.length : 0);
    if (lp.status !== 200 || lp.json?.success === false) launchpadOk = false;
    launchpadDetails.push(`limit=${lim}:HTTP${lp.status}(n=${trendsCount})`);
  }
  addCheck('GET /api/newborn/launchpad (50/75/100 Trends)', launchpadOk, launchpadDetails.join(', '));

  // 4. Dynamic WS1 folder discovery + strict folder/workspace isolation
  const ws1FoldersRes = await fetchReadOnly(baseUrl, '/api/folders', { apiKey, workspaceId: 1 });
  const ws1FoldersList = Array.isArray(ws1FoldersRes.json?.folders)
    ? ws1FoldersRes.json.folders
    : (Array.isArray(ws1FoldersRes.json) ? ws1FoldersRes.json : []);
  const targetFolderId = Number(ws1FoldersList[0]?.id) > 0 ? Number(ws1FoldersList[0].id) : 5;

  const folderNewbornPage = await fetchReadOnly(baseUrl, `/folders/${targetFolderId}/newborn`, { apiKey });
  const folderNewbornCheck = evaluateHtmlBudgetsAndSymbols({
    path: `/folders/${targetFolderId}/newborn`,
    html: folderNewbornPage.text,
    maxBytes: BYTE_BUDGETS.discoverHtmlMaxBytes,
    forbiddenSymbols: DEAD_SYMBOLS.discover,
    requiredSubstrings: ['Open in Discover']
  });
  addCheck(
    `GET /folders/${targetFolderId}/newborn HTML (< 225 KiB & Open in Discover)`,
    folderNewbornPage.status === 200 && folderNewbornCheck.pass,
    `HTTP ${folderNewbornPage.status}, ${folderNewbornCheck.kib}, forbidden=${folderNewbornCheck.foundForbidden.join(',') || 'none'}, missing=${folderNewbornCheck.missingRequired.join(',') || 'none'}`
  );

  const candFolderWs1 = await fetchReadOnly(baseUrl, `/api/newborn/candidates?folder_id=${targetFolderId}&stage=discovered`, { apiKey, workspaceId: 1 });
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

  const candMalformed = await fetchReadOnly(baseUrl, '/api/newborn/candidates?folder_id=5.5', { apiKey, workspaceId: 1 });
  addCheck(
    'GET /api/newborn/candidates?folder_id=5.5 (Malformed -> 400)',
    candMalformed.status === 400,
    `HTTP ${candMalformed.status} (expected 400)`
  );

  // Discover real workspaces (Read-Only) so cross-workspace checks target an existing non-default workspace ID
  const workspacesRes = await fetchReadOnly(baseUrl, '/api/workspaces', { apiKey, workspaceId: 1 });
  const wsList = Array.isArray(workspacesRes.json?.workspaces) ? workspacesRes.json.workspaces : [];
  const wsIds = wsList.map((w) => Number(w?.id)).filter((n) => Number.isInteger(n) && n > 0);
  const altWsId = selectSecondaryWorkspaceId(workspacesRes.json);

  if (altWsId) {
    const candCrossWs = await fetchReadOnly(baseUrl, `/api/newborn/candidates?folder_id=${targetFolderId}`, { apiKey, workspaceId: altWsId });
    addCheck(
      `GET /api/newborn/candidates?folder_id=${targetFolderId} in WS${altWsId} (Cross-WS -> 404)`,
      candCrossWs.status === 404,
      `HTTP ${candCrossWs.status} (expected 404, workspaces=[${wsIds.join(',')}])`
    );

    const candNullAltWs = await fetchReadOnly(baseUrl, '/api/newborn/candidates', { apiKey, workspaceId: altWsId });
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
    const staleFallbackRes = await fetchReadOnly(baseUrl, '/api/workspaces/settings', { apiKey, workspaceId: 999999 });
    const resolvedWs = Number(staleFallbackRes.json?.workspace_id || 0);
    addCheck(
      'Cross-Workspace Isolation & Stale-ID Fallback (Single-WS DB)',
      workspacesRes.status === 200 && staleFallbackRes.status === 200 && resolvedWs === 1,
      `Only Workspace 1 exists on live DB (ids=[${wsIds.join(',') || '1'}]); stale WS 999999 safely fell back to ws=${resolvedWs} (multi-WS 404 verified by offline tests)`
    );
  }

  // 5. /folders & /folders/:id (Room 5) byte budget + dead code removal
  for (const folderRoute of ['/folders', `/folders/${targetFolderId}`]) {
    const fp = await fetchReadOnly(baseUrl, folderRoute, { apiKey });
    const fCheck = evaluateHtmlBudgetsAndSymbols({
      path: folderRoute,
      html: fp.text,
      maxBytes: BYTE_BUDGETS.foldersHtmlMaxBytes,
      forbiddenSymbols: DEAD_SYMBOLS.folders,
      requiredSubstrings: ['Inherited from Workspace']
    });
    addCheck(
      `GET ${folderRoute} HTML (< 215 KiB & zero dead modal)`,
      fp.status === 200 && fCheck.pass,
      `HTTP ${fp.status}, ${fCheck.kib}, forbidden=${fCheck.foundForbidden.join(',') || 'none'}, missing=${fCheck.missingRequired.join(',') || 'none'}`
    );
  }

  // 6. /creators 302 redirect, /watchlist, /settings (Zone A write-only)
  const creatorsRedirect = await fetchReadOnly(baseUrl, '/creators', { apiKey, redirect: 'manual' });
  const redirectOk = creatorsRedirect.status === 302 && creatorsRedirect.location.includes('/watchlist?tab=creators');
  addCheck(
    'GET /creators (302 -> /watchlist?tab=creators)',
    redirectOk,
    `HTTP ${creatorsRedirect.status}, location=${creatorsRedirect.location || 'none'}`
  );

  const watchlistPage = await fetchReadOnly(baseUrl, '/watchlist', { apiKey });
  const watchlistApi = await fetchReadOnly(baseUrl, '/api/watchlist', { apiKey, workspaceId: 1 });
  addCheck(
    'GET /watchlist & /api/watchlist',
    watchlistPage.status === 200 && watchlistApi.status === 200 && Boolean(watchlistApi.json?.success),
    `HTML HTTP ${watchlistPage.status} (${formatKiB(watchlistPage.bytes)}), API HTTP ${watchlistApi.status}, items=${Array.isArray(watchlistApi.json?.items) ? watchlistApi.json.items.length : 'n/a'}`
  );

  const settingsPage = await fetchReadOnly(baseUrl, '/settings', { apiKey });
  const cookieApi = await fetchReadOnly(baseUrl, '/api/workspaces/cookie', { apiKey, workspaceId: 1 });
  const cookieEval = evaluateCookieWriteOnlyPayload(cookieApi.json);
  addCheck(
    'GET /settings & /api/workspaces/cookie (Zone A Write-Only)',
    settingsPage.status === 200 && cookieApi.status === 200 && cookieEval.pass,
    `HTML HTTP ${settingsPage.status}, API HTTP ${cookieApi.status}, has_cookie=${cookieEval.hasCookie}, preview=${cookieEval.preview || '""'}, leaked=${cookieEval.leakedSecret}`
  );

  // 7. Optional InstaBox VM Read-Only Checks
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
