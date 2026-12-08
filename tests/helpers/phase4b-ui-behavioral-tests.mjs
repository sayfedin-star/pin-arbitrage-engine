/**
 * tests/helpers/phase4b-ui-behavioral-tests.mjs
 *
 * Phase 4B behavioral VM & Alpine Proxy directive audits covering:
 * - Shared shell (`PAE.decodeHtmlEntities` L0 parity + surrogate guard, `PAE.toast`, `PAE.confirm`)
 * - Keywords Hub (Modular Keyword Intake `POST /api/keywords/intake`, `202` fleet sync, Alpine audit)
 * - Campaign Folders (`Newborn Inbox` filter-mode promote/discard, 3-Switch Room 5, Alpine audit)
 * - Discovery Studio (`4-Source Cluster Builder`, `Smart Compound` <-> `Raw Capsule`, Golden Pins Results, 0 rookie routes, Alpine audit)
 * - Centralized `/settings` SSOT (`watchlist_sweep_interval_days`, all 8 `pin_graph_rules`, `default_serp_top_n`, Alpine audit)
 * - V5 Calm Slate SSR HTML hygiene (`0` `x-html`, `0` `bg-black/`, `0` `'Inter'`)
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';
import { getCampaignFoldersPageHtml } from '../../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell,
  assertPhase4BV5HtmlHygiene
} from './ui-shell-alpine-audit.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function walkDom(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const ch of (node.children || [])) {
    walkDom(ch, predicate, out);
  }
  return out;
}

export async function runPhase4BBehavioralAndAlpineAudits() {
  const cmdCode = getClientJsAsset('command-palette').code;

  // 1. V5 Calm Slate HTML hygiene across ALL Phase 4B SSR views
  const kwHtml = getKeywordsPageHtml('', '', '42');
  const fldOverviewHtml = getCampaignFoldersPageHtml('42', 'crossover');
  const fldInboxHtml = getCampaignFoldersPageHtml('42', 'inbox');
  const fldSettingsHtml = getCampaignFoldersPageHtml('42', 'settings');
  const nbHtml = getNewbornPageHtml('42', 'trends');
  const nbLegacyRoomHtml = getNewbornPageHtml('', 'rookies');
  const setHtml = getSettingsPageHtml();

  assertPhase4BV5HtmlHygiene([
    ['keywords-ui', getKeywordsPageHtml()],
    ['keywords-ui (folder-scoped)', kwHtml],
    ['campaign-folders-ui (overview)', fldOverviewHtml],
    ['campaign-folders-ui (inbox)', fldInboxHtml],
    ['campaign-folders-ui (settings)', fldSettingsHtml],
    ['newborn-ui (discover)', nbHtml],
    ['newborn-ui (legacy fallback)', nbLegacyRoomHtml],
    ['settings-ui', setHtml]
  ]);

  // 2. Shared Shell L0 parity (`decodeHtmlEntities`, `toast`, `confirm`)
  const shellRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: 'window.__noopStudio = () => ({});',
    factoryExpr: 'window.__noopStudio()',
    pathname: '/settings'
  });
  const { PAE } = shellRig.win;
  assert.equal(PAE.decodeHtmlEntities('Tom &amp; Jerry &mdash; &ldquo;Hi&rdquo; &hellip; &rsquo;s'), 'Tom & Jerry \u2014 \u201CHi\u201D \u2026 \u2019s');
  assert.equal(PAE.decodeHtmlEntities('&amp;lt;script&amp;gt;'), '&lt;script&gt;', 'Single-pass decode must never double-decode &amp;lt;');
  assert.equal(PAE.decodeHtmlEntities('&#xD800;&#55296;&#0;&#x110000;'), '&#xD800;&#55296;&#0;&#x110000;', 'Surrogate & out-of-range codepoints must remain intact');
  assert.equal(PAE.formatVelocity(null), '\u2014', 'NULL velocity must render em-dash, never 0');

  PAE.toast('Saved settings', 'success');
  const toastNodes = walkDom(shellRig.doc.body, (n) => n.getAttribute('role') === 'status');
  assert.equal(toastNodes.length, 1, 'PAE.toast() must mount a role="status" notification');
  assert.equal(toastNodes[0].getAttribute('aria-live'), 'polite');
  assert.ok(walkDom(toastNodes[0], (n) => n.textContent === 'Saved settings').length === 1);

  // PAE.confirm() confirm click -> true, Escape -> false, accessible dialog + bg-slate-950/60
  const confirmTruePromise = PAE.confirm({
    title: 'Delete Item',
    message: 'Proceed with deletion?',
    confirmLabel: 'Confirm Delete',
    cancelLabel: 'Cancel',
    destructive: true
  });
  const dialogs1 = walkDom(shellRig.doc.body, (n) => n.getAttribute('role') === 'dialog');
  assert.equal(dialogs1.length, 1);
  assert.equal(dialogs1[0].getAttribute('aria-modal'), 'true');
  assert.ok(String(dialogs1[0].parentNode?.className || '').includes('bg-slate-950/60'));
  const confirmBtn = walkDom(dialogs1[0], (n) => n.tagName === 'BUTTON' && n.textContent === 'Confirm Delete')[0];
  assert.ok(confirmBtn, 'Confirm button must render with confirmLabel');
  confirmBtn.click();
  assert.equal(await confirmTruePromise, true);

  const confirmEscPromise = PAE.confirm({ title: 'Discard', message: 'Cancel via Escape' });
  shellRig.doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault: () => {} });
  assert.equal(await confirmEscPromise, false);

  // 3. Keywords Hub: Alpine Proxy audit + Modular Keyword Intake + 202 fleet sync
  const kwRequests = [];
  let kwSyncMode = '202';
  const kwRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()',
    pathname: '/campaigns/42/keywords',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      kwRequests.push({ url: u, method, body });
      if (u.includes('/api/keywords/intake') && method === 'POST') {
        return makeJsonRes({ success: true, queued: true, execution_mode: 'fleet', keyword_ids: [101, 102] }, 202);
      }
      if (u.includes('/api/keywords/sync') && method === 'POST') {
        if (kwSyncMode === '503') {
          return makeJsonRes({ success: false, error: 'GITHUB_TOKEN_MISSING' }, 503);
        }
        return makeJsonRes({ success: true, queued: true, dispatched: true, execution_mode: 'fleet' }, 202);
      }
      if (u.includes('/api/folders')) return makeJsonRes({ folders: [{ id: 42, name: 'Campaign 42' }] });
      return makeJsonRes({ keywords: [{ id: 101, keyword: 'boho lamp' }] });
    }
  });
  assertAlpineTemplateBindings({
    html: kwHtml,
    appInstance: kwRig.appInstance,
    win: kwRig.win,
    doc: kwRig.doc,
    storage: kwRig.storage,
    extraScopes: [kwRig.wsSwitcherApp, kwRig.cmdPaletteApp],
    label: 'keywords-ui'
  });

  kwRig.appInstance.activeFolderId = 42;
  kwRig.appInstance.openIntakeModal('boho lamp\nrattan chair');
  assert.equal(kwRig.appInstance.isIntakeModalOpen, true);
  kwRig.appInstance.setIntakeCapsuleMode('raw_capsule');
  kwRig.appInstance.setIntakeSerpTopN(30);
  kwRig.appInstance.toggleIntakeSerpTracking(true);
  await kwRig.appInstance.submitKeywordIntake();

  const intakeReq = kwRequests.find((r) => r.url.includes('/api/keywords/intake') && r.method === 'POST');
  assert.ok(intakeReq, 'submitKeywordIntake() must POST /api/keywords/intake');
  assert.deepEqual(intakeReq.body.keywords, ['boho lamp', 'rattan chair']);
  assert.equal(intakeReq.body.folder_id, 42);
  assert.equal(intakeReq.body.serp_top_n, 30);
  assert.equal(intakeReq.body.capsule_mode, 'raw_capsule');
  assert.equal(intakeReq.body.execution_mode, 'fleet');
  assert.equal(intakeReq.body.run_serp, true);
  assert.equal(intakeReq.body.run_newborn, true);
  assert.equal(kwRig.appInstance.isIntakeModalOpen, false);

  kwRig.appInstance.keywords = [{ id: 101, keyword: 'boho lamp' }];
  await kwRig.appInstance.rescanKeyword(101, true);
  const syncReq = kwRequests.find((r) => r.url.includes('/api/keywords/sync') && r.method === 'POST');
  assert.ok(syncReq, 'rescanKeyword() must POST /api/keywords/sync');
  assert.equal(syncReq.body.execution_mode, 'fleet');
  assert.equal(kwRig.appInstance.syncingKeywordId, null);

  kwSyncMode = '503';
  await kwRig.appInstance.rescanKeyword(101, true);
  assert.equal(kwRig.appInstance.syncingKeywordId, null, '503 GITHUB_TOKEN_MISSING must clear syncingKeywordId cleanly');

  // 4. Campaign Folders: Alpine Proxy audit + Newborn Inbox filter promote/discard + 3-Switch Room 5
  const fldRequests = [];
  const fldRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('folders').code,
    factoryExpr: "foldersApp('42', 'inbox')",
    pathname: '/campaigns/42/inbox',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      fldRequests.push({ url: u, method, body });
      if (u.includes('/newborn-inbox/promote') && method === 'POST') {
        return makeJsonRes({ success: true, promoted_count: 12 });
      }
      if (u.includes('/newborn-inbox/discard') && method === 'POST') {
        return makeJsonRes({ success: true, discarded_count: 8 });
      }
      if (u.includes('/newborn-inbox') && method === 'GET') {
        return makeJsonRes({
          success: true,
          total: 12,
          counts: { discovered: 12, watchlist: 2, promoted: 5, discarded: 1 },
          items: [{ pin_id: '900100200300', title: 'Boho Lamp', save_count: 140, repin_count: 60 }]
        });
      }
      if (u === '/api/folders/42' && method === 'PATCH') {
        return makeJsonRes({ success: true, folder: { id: 42, ...body } });
      }
      return makeJsonRes({ success: true, settings: { default_serp_top_n: 20 } });
    }
  });
  for (const [label, html] of [
    ['campaign-folders-ui (overview)', fldOverviewHtml],
    ['campaign-folders-ui (inbox)', fldInboxHtml],
    ['campaign-folders-ui (settings)', fldSettingsHtml]
  ]) {
    assertAlpineTemplateBindings({
      html,
      appInstance: fldRig.appInstance,
      win: fldRig.win,
      doc: fldRig.doc,
      storage: fldRig.storage,
      extraScopes: [fldRig.wsSwitcherApp, fldRig.cmdPaletteApp],
      label
    });
  }

  fldRig.appInstance.inboxFilters.min_saves = 50;
  fldRig.appInstance.inboxFilters.linkMode = 'linkless';
  await fldRig.appInstance.loadNewbornInbox(true);
  assert.equal(fldRig.appInstance.inboxTotal, 12);
  assert.equal(fldRig.appInstance.inboxCounts.discovered, 12);
  assert.ok(fldRequests.some((r) => r.url.includes('/api/folders/42/newborn-inbox') && r.url.includes('min_saves=50') && r.url.includes('linkless_only=true')));

  fldRig.appInstance.enableSelectAllFilteredInbox();
  assert.equal(fldRig.appInstance.inboxSelectAllFiltered, true);
  await fldRig.appInstance.promoteInboxSelection();
  const inboxPromReq = fldRequests.find((r) => r.url.includes('/api/folders/42/newborn-inbox/promote'));
  assert.ok(inboxPromReq);
  assert.equal(inboxPromReq.body.mode, 'filter');
  assert.equal(inboxPromReq.body.filters.min_saves, 50);
  assert.equal(inboxPromReq.body.filters.linkless_only, true);

  fldRig.appInstance.enableSelectAllFilteredInbox();
  await fldRig.appInstance.discardInboxSelection();
  const inboxDiscReq = fldRequests.find((r) => r.url.includes('/api/folders/42/newborn-inbox/discard'));
  assert.ok(inboxDiscReq);
  assert.equal(inboxDiscReq.body.mode, 'filter');
  assert.equal(inboxDiscReq.body.filters.stage, 'discovered');

  // 3-Switch Room 5 settings save
  fldRig.appInstance.activeFolder = {
    id: 42,
    name: 'Autumn Decor',
    description: 'Campaign',
    color: '#475569',
    serp_crawl_enabled: true,
    newborn_crawl_enabled: false,
    velocity_tracking_enabled: true,
    serp_top_n: null,
    effective_serp_top_n: 20,
    pin_graph_rules: {}
  };
  fldRig.appInstance.syncFolderSettingsFromActive();
  assert.equal(fldRig.appInstance.isSerpTopNInherited(), true);
  fldRig.appInstance.folderSettings.newborn_crawl_enabled = true;
  fldRig.appInstance.folderSettings.velocity_tracking_enabled = false;
  await fldRig.appInstance.saveFolderSettings(false);
  const patchFolderReq = fldRequests.find((r) => r.url === '/api/folders/42' && r.method === 'PATCH');
  assert.ok(patchFolderReq);
  assert.equal(patchFolderReq.body.serp_crawl_enabled, true);
  assert.equal(patchFolderReq.body.newborn_crawl_enabled, true);
  assert.equal(patchFolderReq.body.velocity_tracking_enabled, false);
  assert.equal(patchFolderReq.body.serp_top_n, null);
  assert.equal(patchFolderReq.body.reset_serp_top_n, true);

  // 5. Discovery Studio: Alpine Proxy audit + 4-Source Cluster Builder + Smart Compound <-> Raw Capsule + Golden Pins Results + 0 rookie routes
  const nbRequests = [];
  const nbRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr: "newbornStudioApp('42', 'trends')",
    pathname: '/discover',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      nbRequests.push({ url: u, method, body });
      if (u.includes('/api/newborn/cluster/build') && method === 'POST') {
        return makeJsonRes({
          success: true,
          cluster: {
            id: 77,
            seed_keyword: 'boho lamp',
            keyword_count: 2,
            keywords: [
              { keyword: 'boho lamp bedroom', sources: ['trends_growing'], has_taxonomy: true, volume: 12000, cluster_score: 95 },
              { keyword: 'boho lamp rattan', sources: ['typeahead'], has_taxonomy: false, volume: 3000, cluster_score: 70 }
            ]
          }
        });
      }
      if (u.includes('/api/newborn/cluster/hunt') && method === 'POST') {
        return makeJsonRes({ success: true, run_id: 505, run: { id: 505, status: 'completed' } }, 202);
      }
      if (u.includes('/api/newborn/runs/505')) {
        return makeJsonRes({ success: true, run: { id: 505, status: 'completed' } });
      }
      if (u.includes('/api/newborn/candidates') && method === 'GET') {
        return makeJsonRes({
          success: true,
          total: 1,
          candidates: [{ pin_id: '987654321012345', title: 'Golden Lamp', save_count: 320, repin_count: 140 }]
        });
      }
      if (u.includes('/api/newborn/promote') && method === 'POST') {
        return makeJsonRes({ success: true, promoted_count: 1 });
      }
      return makeJsonRes({ success: true, clusters: [], runs: [], candidates: [] });
    }
  });
  assertAlpineTemplateBindings({
    html: nbHtml,
    appInstance: nbRig.appInstance,
    win: nbRig.win,
    doc: nbRig.doc,
    storage: nbRig.storage,
    extraScopes: [nbRig.wsSwitcherApp, nbRig.cmdPaletteApp],
    label: 'newborn-ui'
  });

  // Zero rookie routes/modes in Discovery Studio HTML & client script
  assert.equal(/\/api\/newborn\/rookies/i.test(nbHtml + getClientJsAsset('newborn').code), false, 'Discovery Studio must contain 0 rookie API routes');
  assert.equal(/discover-hunt-override-panel/.test(nbHtml), false, 'Retired #discover-hunt-override-panel must be removed');

  nbRig.appInstance.clusterForm.seed_keyword = 'boho lamp';
  await nbRig.appInstance.buildClusterNow();
  assert.equal(nbRig.appInstance.activeCluster?.id, 77);
  assert.equal(nbRig.appInstance.capsuleMode, 'smart_compound');
  assert.equal(nbRig.appInstance.formatCapsuleTerm('boho lamp bedroom'), 'boho lamp bedroom');
  nbRig.appInstance.setCapsuleMode('raw_capsule');
  assert.equal(nbRig.appInstance.formatCapsuleTerm('boho lamp bedroom'), 'bedroom');

  nbRig.appInstance.selectTopClusterKeywords(2);
  await nbRig.appInstance.launchClusterHunt();
  nbRig.appInstance.stopPollingRun();
  assert.ok(nbRequests.some((r) => r.url.includes('/api/newborn/cluster/hunt') && r.method === 'POST'));

  await nbRig.appInstance.loadCandidates(true);
  assert.equal(nbRig.appInstance.candidates.length, 1);
  nbRig.appInstance.openPromoteModal(['987654321012345']);
  nbRig.appInstance.promoteForm.folderId = '42';
  await nbRig.appInstance.submitPromotePins();
  const nbPromReq = nbRequests.find((r) => r.url.includes('/api/newborn/promote') && r.method === 'POST');
  assert.ok(nbPromReq);
  assert.deepEqual(nbPromReq.body.pin_ids, ['987654321012345']);
  assert.equal(nbPromReq.body.folder_id, 42);

  // 6. Centralized /settings SSOT: Alpine Proxy audit + watchlist_sweep_interval_days + all 8 pin_graph_rules + default_serp_top_n
  const setRequests = [];
  const setRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('settings').code,
    factoryExpr: 'window.settingsApp()',
    pathname: '/settings',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      setRequests.push({ url: u, method, body });
      if (u === '/api/workspaces/settings' && method === 'GET') {
        return makeJsonRes({
          success: true,
          workspace_id: 1,
          settings: {
            max_pin_age_days: 21,
            min_repin_count: 35,
            min_save_count: 10,
            default_serp_top_n: 30,
            watchlist_sweep_interval_days: 14,
            execution_mode: 'fleet',
            pin_graph_rules: {
              auto_trigger_enabled: true,
              min_saves: 150,
              min_repins: 250,
              max_pin_age_days: 21,
              match_mode: 'all',
              linkless_only: true,
              max_pages: 15,
              seed_dedup_days: 7
            }
          }
        });
      }
      if (u === '/api/workspaces/settings' && method === 'PATCH') {
        return makeJsonRes({ success: true, settings: body });
      }
      if (u === '/api/workspaces/cookie') {
        return makeJsonRes({ success: true, has_cookie: false, cookie_health: 'missing' });
      }
      return makeJsonRes({ success: true, profiles: [], workspaces: [{ id: 1, name: 'Default', is_default: true }] });
    }
  });
  assertAlpineTemplateBindings({
    html: setHtml,
    appInstance: setRig.appInstance,
    win: setRig.win,
    doc: setRig.doc,
    storage: setRig.storage,
    extraScopes: [setRig.wsSwitcherApp, setRig.cmdPaletteApp],
    label: 'settings-ui'
  });

  await setRig.appInstance.loadAll();
  assert.equal(setRig.appInstance.form.default_serp_top_n, 30);
  assert.equal(setRig.appInstance.form.watchlist_sweep_interval_days, 14);
  assert.deepEqual({ ...setRig.appInstance.form.pin_graph_rules }, {
    auto_trigger_enabled: true,
    min_saves: 150,
    min_repins: 250,
    max_pin_age_days: 21,
    match_mode: 'all',
    linkless_only: true,
    max_pages: 15,
    seed_dedup_days: 7,
    engine_mode: 'seo_pure'
  });

  setRig.appInstance.form.watchlist_sweep_interval_days = 21;
  setRig.appInstance.form.default_serp_top_n = 20;
  await setRig.appInstance.saveSettings();
  const patchSettingsReq = setRequests.find((r) => r.url === '/api/workspaces/settings' && r.method === 'PATCH');
  assert.ok(patchSettingsReq, 'saveSettings() must PATCH /api/workspaces/settings');
  assert.equal(patchSettingsReq.body.watchlist_sweep_interval_days, 21);
  assert.equal(patchSettingsReq.body.default_serp_top_n, 20);
  assert.deepEqual(Object.keys(patchSettingsReq.body.pin_graph_rules).sort(), [
    'auto_trigger_enabled',
    'engine_mode',
    'linkless_only',
    'match_mode',
    'max_pages',
    'max_pin_age_days',
    'min_repins',
    'min_saves',
    'seed_dedup_days'
  ]);
}
