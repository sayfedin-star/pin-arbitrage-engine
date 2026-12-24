/**
 * tests/helpers/phase4b-contract-regressions.mjs
 *
 * Stage 2 regression tests locking every closed Stage 1 P0/P1/P2 UI<->API
 * contract, sanitizer, entity parity, velocity, sparkline, and Alpine defect.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { decodeHtmlEntities } from '../../src/domain/normalizers.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

export async function runPhase4BContractRegressions() {
  const cmdCode = getClientJsAsset('command-palette').code;

  // 1. L0 vs Shell entity decoder parity (&constructor; prototype guard) + resolve*ImageUrl safety
  const shellRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: 'window.__noopReg = () => ({});',
    factoryExpr: 'window.__noopReg()',
    pathname: '/keywords'
  });
  const protoProbe = '&constructor; &toString; &valueOf; &__proto__; &hasOwnProperty;';
  assert.equal(decodeHtmlEntities(protoProbe), protoProbe, 'L0 decodeHtmlEntities must ignore Object.prototype keys');
  assert.equal(shellRig.win.PAE.decodeHtmlEntities(protoProbe), decodeHtmlEntities(protoProbe));
  assert.ok(shellRig.win.PAE.resolvePinImageUrl('javascript:alert(1)').startsWith('data:image/svg+xml'));
  assert.equal(shellRig.win.PAE.resolveHdImageUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(shellRig.win.PAE.resolveLosslessImageUrl('//evil.example/a.jpg'), '');

  // 2. Keywords Studio: all 14 canonical endpoints, visibleColumns, toggleSidebar, sanitizers, sparklines
  const kwCalls = [];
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
      kwCalls.push({ url: u, method, body });
      if (u.startsWith('/api/keywords/serp-compare')) {
        return okJson({
          success: true,
          keyword: { id: 7, keyword: 'boho lamp' },
          current_pins: [{ pin_id: '100', title: 'Active Pin', created_at_pinterest: '2026-10-01T00:00:00Z', creation_method: 'api_scheduled' }],
          dropped_out_pins: [{ pin_id: '200', title: 'Vault Pin' }],
          total_displaced_count: 1
        });
      }
      if (u.startsWith('/api/keywords/related-interests')) {
        return okJson({
          related_interests: [{ annotation: 'rattan pendant' }],
          additions: [{ annotation: 'bedroom' }]
        });
      }
      if (u.startsWith('/api/keywords/displaced')) return okJson({ pins: [{ pin_id: '201' }], total: 2 });
      if (u.startsWith('/api/pins/100')) {
        return okJson({
          success: true,
          pin_id: '100',
          focused_keyword_id: 7,
          watchlist: { is_watchlisted: false, item_id: null },
          creative: { title: 'Dossier Pin', save_count: 20, repin_count: 10 },
          seo: {},
          creator_summary: { username: 'chef' },
          domain_summary: { display_label: 'example.com', is_linkless: false },
          dual_serp: { ranking_keywords: [] },
          trajectory: {
            order: 'desc',
            is_day1_baseline: false,
            anchor_date: '2026-12-01',
            daily_rows: [
              { snapshot_date: '2026-12-02', save_count: 20, repin_count: 10, daily_save_velocity: 10, daily_repin_velocity: 5 },
              { snapshot_date: '2026-12-01', save_count: 10, repin_count: 5, daily_save_velocity: null, daily_repin_velocity: null }
            ]
          },
          related_pins: { nodes: [], reverse_edges: [] },
          campaigns: [],
          newborn_context: null
        });
      }
      if (u.startsWith('/api/keywords/visual-search')) return okJson({ matches: [{ pin_id: '300' }] });
      if (u.startsWith('/api/folders/by-keyword')) return okJson({ folders: [{ id: 42, name: 'Autumn' }] });
      if (u.startsWith('/api/keywords/sync')) return okJson({ success: true, queued: true }, 202);
      return okJson({ success: true, keywords: [{ id: 7, keyword: 'boho lamp' }], folders: [{ id: 42, name: 'Autumn' }] });
    }
  });

  const kw = kwRig.appInstance;
  assert.equal(typeof kwRig.ctx.initLucide, 'undefined', 'keywords.js must not leak global window.initLucide');
  assert.deepEqual(Object.keys(kw.visibleColumns).sort(), ['created_at', 'keyword', 'last_crawled', 'preview', 'status', 'total_pins']);
  assert.equal(kw.isSidebarCollapsed, false);
  kw.toggleSidebar();
  assert.equal(kw.isSidebarCollapsed, true, 'toggleSidebar() must collapse from false -> true');
  kw.toggleSidebar();
  assert.equal(kw.isSidebarCollapsed, false, 'toggleSidebar() must expand from true -> false');

  assert.equal(kw.sanitizeCsvCell('\t=1+1'), `"'${'\t'}=1+1"`);
  assert.equal(kw.getPinMethod({ creation_method: 'api_scheduled' }), 'api_scheduled');
  assert.equal(kw.getPinCreatedDate({ created_at_pinterest: '2026-10-01T00:00:00Z' }), '2026-10-01T00:00:00Z');
  const safeTrendPath = kw.getTrendsAreaPath([null, NaN, 5, undefined, 'bad', Infinity]);
  assert.equal(safeTrendPath.line.includes('NaN'), false, 'getTrendsAreaPath must never emit NaN or throw on null');

  kw.activeFolderId = 42;
  await kw.fetchKeywords(true);
  assert.ok(kwCalls.some((c) => c.method === 'GET' && c.url.startsWith('/api/keywords?') && c.url.includes('folder_id=42') && c.url.includes('refresh=true')));

  kw.selectedKeywordIds = [7];
  await kw.bulkSyncKeywords();
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/sync' && c.body?.force === true));

  kw.selectedKeywordIds = [7];
  await kw.bulkToggleKeywordStatus(false);
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/status' && c.method === 'POST' && c.body?.is_active === false));

  kw.selectedKeywordIds = [7];
  kw.confirmAction = async () => true;
  await kw.bulkDeleteKeywords();
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords' && c.method === 'DELETE' && Array.isArray(c.body?.ids)));

  assert.equal(kw.removeKeywordFromActiveFolder, undefined);
  kw.selectedKeywordIds = [7];
  await kw.bulkRemoveFromActiveFolder();
  assert.ok(kwCalls.some((c) => c.url === '/api/folders/42/items/7' && c.method === 'DELETE'));

  kw.selectedKeywordIds = [7];
  kw.bulkTargetFolderId = 42;
  await kw.commitBulkFolder();
  assert.ok(kwCalls.some((c) => c.url === '/api/folders/42/items' && c.method === 'POST'));

  await kw.toggleKeywordStatus({ id: 7, is_active: true });
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/status' && c.method === 'POST' && c.body?.id === 7));

  assert.equal(kw.deleteKeyword, undefined);
  kw.keywords = [];

  const serpBeforeSlug = kwCalls.filter((c) => c.url.startsWith('/api/keywords/serp-compare')).length;
  await kw.loadKeywordBySlugOrText('boho-lamp', false, false);
  const serpAfterSlug = kwCalls.filter((c) => c.url.startsWith('/api/keywords/serp-compare')).length;
  assert.equal(serpAfterSlug - serpBeforeSlug, 1, 'loadKeywordBySlugOrText must make strictly 1 serp-compare call (no double fetch)');
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/serp-compare?slug=boho-lamp'));
  assert.equal(kw.displacedPins.length, 1, 'selectKeyword must hydrate dropped_out_pins');
  assert.ok(kwCalls.some((c) => c.url === '/api/folders/by-keyword?keyword_id=7'));

  await kw.selectKeyword({ id: 7, keyword: 'boho lamp' }, false);
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/serp-compare?keyword_id=7'));

  await kw.fetchDisplacedPins(7, false);
  assert.ok(kwCalls.some((c) => c.url.startsWith('/api/keywords/displaced?keyword_id=7')));

  await kw.openPinInspector({ pin_id: '100', title: 'Active Pin' });
  const pinDossierCallsBeforeRange = kwCalls.filter((c) => c.url.startsWith('/api/pins/100')).length;
  assert.equal(pinDossierCallsBeforeRange, 1, 'openPinInspector must make strictly 1 unified GET /api/pins/:pin_id call');
  assert.ok(kwCalls.some((c) => c.url === '/api/pins/100?keyword_id=7&range=all'));
  assert.equal(kwCalls.some((c) => c.url.startsWith('/api/keywords/pins/')), false, 'Legacy /api/keywords/pins/* routes must never be called');
  kw.changeTrajectoryRange('7d');
  assert.equal(kwCalls.filter((c) => c.url.startsWith('/api/pins/100')).length, 1, 'changeTrajectoryRange must slice locally with 0 extra fetches');
  assert.deepEqual(Array.from(kw.visibleTrajectoryRows(), (r) => r.snapshot_date), ['2026-12-01', '2026-12-02']);

  assert.equal(typeof kw.openVisualLens, 'undefined', 'V6 retires standalone Visual Lens modal on keywords studio');

  kw.intakeForm.keywordsText = 'boho lamp';
  kw.intakeForm.capsule_mode = 'smart_compound';
  await kw.previewIntakeExpansions();
  assert.ok(kwCalls.some((c) => c.url.startsWith('/api/keywords/expansions?seed_term=boho%20lamp')));
  assert.ok(kwCalls.some((c) => c.url === '/api/keywords/related-interests?q=boho%20lamp'));
  assert.ok(kw.intakeExpansionCandidates.some((c) => c.term === 'rattan pendant'));
  assert.ok(kw.intakeExpansionCandidates.some((c) => c.term === 'boho lamp bedroom'));

  // 3. Campaign Folders: prune-pins omits keyword_ids when empty, Inbox canonical surfaces, Room 5 8-key pin_graph_rules, velocity formatting
  const fldCalls = [];
  const fldRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('folders').code,
    factoryExpr: "foldersApp('42', 'settings')",
    pathname: '/campaigns/42/settings',
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      fldCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase(), body });
      return okJson({ success: true, candidates_count: 3, folder: { id: 42, ...(body || {}) } });
    }
  });
  const fld = fldRig.appInstance;
  await fld.runPrunePreview();
  const pruneCall = fldCalls.find((c) => c.url === '/api/folders/42/prune-pins');
  assert.ok(pruneCall);
  assert.equal('keyword_ids' in pruneCall.body, false, 'prune-pins must omit keyword_ids when no specific keywords selected');

  assert.equal(fld.inboxFilters, undefined, 'V6 Campaign Pins Studio retires standalone inboxFilters');
  assert.equal(typeof fld.getVisibleInboxItems, 'undefined', 'V6 Campaign Pins Studio retires standalone getVisibleInboxItems');
  assert.equal(fld.filteredPinsList, undefined, 'Dead browser fallback filteredPinsList must be deleted');
  fld.crossoverData = {
    all_pins: [
      { pin_id: '1', is_newborn_tracked: true, tracked_sources: ['newborn'], is_tracked_pin: true },
      { pin_id: '2', is_newborn_tracked: false, tracked_sources: ['related'], is_tracked_pin: true },
      { pin_id: '3', has_active_rank: true, tracked_sources: [] }
    ]
  };
  fld.setScopeFilter('newborn_only');
  assert.match(fld.buildCrossoverQueryString(), /scope=newborn_only/);
  fld.setScopeFilter('related_only');
  assert.match(fld.buildCrossoverQueryString(), /scope=related_only/);
  fld.setScopeFilter('all');
  assert.deepEqual(fld.paginatedPins().map((x) => x.pin_id), ['1', '2', '3']);

  fld.activeFolder = {
    id: 42,
    name: 'Test',
    pin_graph_rules: {
      min_saves: 75, min_repins: 220, max_pin_age_days: 14,
      match_mode: 'all', linkless_only: true, max_pages: 10, seed_dedup_days: 7
    }
  };
  fld.syncFolderSettingsFromActive();
  await fld.saveFolderSettings(false);
  const patchFld = fldCalls.find((c) => c.url === '/api/folders/42' && c.method === 'PATCH');
  assert.equal(Object.keys(patchFld.body.pin_graph_rules).length, 8);
  assert.equal(patchFld.body.pin_graph_rules.min_saves, 75);
  assert.equal(patchFld.body.pin_graph_rules.match_mode, 'all');
  assert.equal(patchFld.body.pin_graph_rules.seed_dedup_days, 7);
  assert.equal(patchFld.body.pin_graph_rules.engine_mode, 'seo_pure');

  assert.equal(fld.formatVelocityPill(null), '—');
  assert.equal(fld.formatVelocityPill(''), '—');
  assert.equal(fld.formatVelocityPill(0), '0/d');
  assert.equal(fld.formatPinWindowPrimary({ daily_save_velocity: 0 }), '0/d');
  assert.equal(fld.formatPinWindowPrimary({ daily_save_velocity: '' }), '—');

  // 4. Discovery Studio: omit null cluster_id/folder_id, discovered_surfaces, telemetry.funnel, sparkline NaN safety
  const nbCalls = [];
  const nbRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr: "newbornStudioApp('', 'trends')",
    pathname: '/discover',
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      nbCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase(), body });
      return okJson({ success: true, run_id: 99, run: { id: 99, status: 'completed' } }, 202);
    }
  });
  const nb = nbRig.appInstance;
  nb.activeCluster = null;
  await nb.launchClusterHunt(['boho lamp']);
  nb.stopPollingRun();
  const huntCall = nbCalls.find((c) => c.url === '/api/newborn/cluster/hunt');
  assert.ok(huntCall);
  assert.equal('cluster_id' in huntCall.body, false, 'cluster/hunt must omit cluster_id when null');

  nb.openPromoteModal(['123456789012']);
  nb.promoteForm.folderId = '';
  await nb.submitPromotePins();
  const promCall = nbCalls.find((c) => c.url === '/api/newborn/promote');
  assert.ok(promCall);
  assert.equal('folder_id' in promCall.body, false, 'newborn/promote must omit folder_id when empty');

  assert.deepEqual(
    Array.from(nb.getPinDisplaySurfaces({ discovered_surfaces: ['pin_serp_capsules', 'ideas_feeds'] })),
    ['pin_serp_capsules', 'ideas_feeds']
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(nb.getRunFunnel({ telemetry: { funnel: { scrolled_pins: 500, matched_repins: 40, verified_winners: 8 } } }))),
    { scrolled: 500, matchedRepins: 40, verifiedWinners: 8 }
  );
  assert.equal(nb.buildSparklinePoints(['bad', Infinity, 5]).includes('NaN'), false);

  // 5. Settings: Option C1 strict client validation blocks out-of-range default_serp_top_n BEFORE PATCH, then valid PATCH re-hydrates response
  let patchedSettingsBody = null;
  const setRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('settings').code,
    factoryExpr: 'window.settingsApp()',
    pathname: '/settings',
    fetchImpl: async (url, opts = {}) => {
      if (String(url) === '/api/workspaces/settings' && String(opts.method || '').toUpperCase() === 'PATCH') {
        patchedSettingsBody = JSON.parse(opts.body);
        return okJson({ success: true, settings: { default_serp_top_n: 50, watchlist_sweep_interval_days: 30 } });
      }
      return okJson({ success: true, settings: {} });
    }
  });
  setRig.appInstance.form.default_serp_top_n = 999;
  await setRig.appInstance.saveSettings();
  assert.equal(patchedSettingsBody, null, 'Option C1 client validation must block out-of-range 999 before PATCH');
  assert.equal(setRig.appInstance.form.default_serp_top_n, 999, 'Invalid input must not be silently clamped');
  setRig.appInstance.form.default_serp_top_n = 45;
  await setRig.appInstance.saveSettings();
  assert.equal(patchedSettingsBody?.default_serp_top_n, 45, 'Valid saveSettings must PATCH default_serp_top_n=45');
  assert.equal(setRig.appInstance.form.default_serp_top_n, 50, 'saveSettings must re-hydrate backend values');
  assert.equal(setRig.appInstance.deleteWorkspace, undefined, 'Dead deleteWorkspace alias must be purged');
}
