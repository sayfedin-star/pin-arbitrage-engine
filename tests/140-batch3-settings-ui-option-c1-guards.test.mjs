/**
 * tests/140-batch3-settings-ui-option-c1-guards.test.mjs
 *
 * Behavioral regression suite locking Batch 3 `/settings` Option C1 pure per-card UX
 * and P0/P1 client safety guards (zero `node:fs` reads, strictly <= 490 NL):
 * - Empty-input & [1..6] safe-bounds guard (`""` / `NaN` / `0` / `7` / out-of-range on Cards 1–4 and
 *   Card 5 `shardCapInput` NEVER coerces to 0/unlimited, NEVER mutates inputs, sends 0 PATCH requests).
 * - Both destructive Manual Prune client guards (`previewWorkspacePrune` & `executeWorkspacePrune`)
 *   block `""`, `NaN`, out-of-range (`29`, `3651`), and unapplied `isRetentionPolicyDirty`
 *   BEFORE opening `confirmAction` modal or firing `POST /api/workspaces/retention/prune`.
 * - Card 7 Workspace CRUD (`createWorkspace`, `saveWorkspaceRename`, `deleteWorkspaceItem`)
 *   refreshes only `/api/workspaces` and preserves unsaved Cards 1–4 edits + dirty count.
 * - Card 5 healthy-only shard preview excludes cooling/disabled/expired cookies; Card 5/6
 *   instant saves preserve Cards 1–4 edits; dead Alpine state/methods are completely retired.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeSettingsVmRig({
  settings = {},
  cookies = [],
  poolExtra = {},
  disk = { available: true, mount_path: '/data/postgres', total_bytes: 100e9, used_bytes: 40e9, free_bytes: 60e9, usage_pct: 40, alert_level: 'ok', thresholds: { warning_pct: 70, critical_pct: 85 } },
  workspaces = [
    { id: 1, name: 'Default', is_default: true, campaign_count: 2 },
    { id: 2, name: 'Brand B', is_default: false, campaign_count: 0 }
  ]
} = {}) {
  const requests = [];
  let wsList = workspaces.map((w) => ({ ...w }));
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('settings').code,
    factoryExpr: 'window.settingsApp()',
    pathname: '/settings',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });
      if (u === '/api/workspaces/settings' && method === 'GET') {
        return okJson({ success: true, workspace_id: 1, settings: { default_serp_top_n: 25, auth_max_concurrent_shards_per_cookie: 4, retention_enabled: false, retention_days: 95, taxonomy_refresh_days: 7, ...settings } });
      }
      if (u === '/api/workspaces/settings' && method === 'PATCH') {
        return okJson({ success: true, workspace_id: 1, settings: { ...settings, ...body } });
      }
      if (u === '/api/workspaces/cookies' && method === 'GET') {
        return okJson({
          success: true, workspace_id: 1, cookies,
          pool_size: cookies.length, enabled_count: cookies.filter((c) => c.is_enabled !== false).length,
          healthy_count: cookies.filter((c) => c.is_enabled !== false && !c.is_cooling_down && c.cookie_health !== 'expired' && c.cookie_health !== 'decrypt_failed').length,
          cooling_count: cookies.filter((c) => c.is_cooling_down).length,
          expired_count: cookies.filter((c) => c.cookie_health === 'expired').length,
          has_cookie: cookies.length > 0, cookie_health: cookies.length > 0 ? 'valid' : 'missing',
          ...poolExtra
        });
      }
      if (u === '/api/workspaces/storage' && method === 'GET') {
        return okJson({ success: true, workspace_id: 1, disk });
      }
      if (u === '/api/workspaces/retention/prune' && method === 'POST') {
        return okJson({ success: true, dry_run: Boolean(body?.dry_run), retention_days: body?.retention_days, totals: { total: 42 }, classes: { class_b: { pins_daily_metrics: 42 }, class_c: {} } });
      }
      if (u === '/api/workspaces' && method === 'GET') {
        return okJson({ success: true, active_workspace_id: 1, workspaces: wsList });
      }
      if (u === '/api/workspaces' && method === 'POST') {
        const created = { id: 3, name: body.name, is_default: false, campaign_count: 0 };
        wsList = [...wsList, created];
        return okJson({ success: true, workspace: created }, 201);
      }
      if (/^\/api\/workspaces\/\d+$/.test(u) && method === 'PATCH') {
        const id = Number(u.split('/').pop());
        wsList = wsList.map((w) => (w.id === id ? { ...w, name: body.name } : w));
        return okJson({ success: true });
      }
      if (/^\/api\/workspaces\/\d+$/.test(u) && method === 'DELETE') {
        const id = Number(u.split('/').pop());
        wsList = wsList.filter((w) => w.id !== id);
        return okJson({ success: true });
      }
      return okJson({ success: true });
    }
  });
  return { rig, vm: rig.appInstance, requests };
}

describe('140. Batch 3 — /settings Option C1 Per-Card UX & Client Safety Guards', () => {
  it('1. retires dead Alpine state/methods, locks copy, and passes full Alpine template binding audit', () => {
    const html = getSettingsPageHtml();
    assert.ok(html.includes('Zero-Cookie · Permanent Taxonomy Store'));
    assert.ok(html.includes('Preserves full 90-day Pin Dossier charts + 5d UTC buffer'));
    assert.ok(html.includes('Zone-A Worker Concurrency / Cookie (Auto Adaptive or Manual 1–20)'));
    assert.ok(html.includes('x-for="cap in [1, 2, 4, 6, 8, 12, 20]"'));
    assert.ok(html.includes('id="set-auth-max-shards-per-cookie" type="number" min="1" max="20" placeholder="Auto"'));
    assert.equal(html.includes('Unlim'), false, 'Retired Unlim chip must be absent');
    assert.equal(html.includes('0 = Unlimited'), false, 'Retired 0 = Unlimited label must be absent');
    assert.equal(html.includes('Execution Mode'), false, 'Retired Execution Mode control must be absent');
    assert.equal(html.includes('/api/workspaces/cookie/'), false, 'Singular /api/workspaces/cookie/ must be absent');

    const { rig, vm } = makeSettingsVmRig();
    for (const deadProp of ['cookieZoneMode', 'hasCookie', '_syncCookieZoneModeAfterSave', 'defaultCapsuleMode', 'setDefaultCapsuleMode', 'diskGaugeMax']) {
      assert.equal(vm[deadProp], undefined, `Dead Alpine property/method "${deadProp}" must be retired`);
    }
    assert.equal('execution_mode' in vm.form, false, 'form.execution_mode must be retired');
    assert.equal('auth_max_concurrent_shards_per_cookie' in vm.form, false, 'Card 5 shard cap must not live in Cards 1–4 form');
    assert.equal('retention_enabled' in vm.form || 'retention_days' in vm.form, false, 'Card 6 retention must not live in Cards 1–4 form');
    assert.equal(vm.formatRetentionWindowBadge(), '95d (90+5d)');

    assertAlpineTemplateBindings({
      html,
      appInstance: vm,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'settings-ui (batch3-option-c1)'
    });
  });

  it('2. empty-input & [1..6] guard: "" / NaN / 0 / 7 / 20 reject on Card 5 & Cards 1–4 without mutating input', async () => {
    const { vm, requests } = makeSettingsVmRig({
      cookies: [{ id: 1, label: 'Alpha', is_enabled: true, cookie_health: 'valid', is_cooling_down: false }]
    });
    await vm.loadAll();
    requests.length = 0;

    // Card 5: "" / "   " / undefined / NaN / 0 / "0" / 21 / "21" / "-1" / "2.5" must all reject with 0 PATCH requests (null is valid Auto Adaptive)
    for (const badCap of ['', '   ', undefined, Number.NaN, 'abc', '-1', 0, '0', 21, '21', '2.5']) {
      vm.shardCapInput = badCap;
      assert.equal(vm.isShardCapChipActive(1), false, `Bad shardCapInput=${String(badCap)} must never highlight chip`);
      await vm.saveShardCap();
      assert.equal(requests.filter((r) => r.method === 'PATCH').length, 0, `Bad shardCapInput=${String(badCap)} must emit 0 PATCH requests`);
      assert.ok(vm.shardCapError.length > 0, `Bad shardCapInput=${String(badCap)} must set shardCapError`);
      assert.equal(vm.savedShardCap, 4, 'savedShardCap must remain 4');
      assert.equal(Object.is(vm.shardCapInput, badCap), true, 'Invalid shardCapInput must not be mutated silently');
    }

    // Legacy invalid hydration (0 or 21) falls back to Auto Adaptive (null); 20 is valid manual override
    vm._hydrateOperationalPolicies({ auth_max_concurrent_shards_per_cookie: 0 });
    assert.deepEqual([vm.savedShardCap, vm.shardCapInput], [null, null]);
    vm._hydrateOperationalPolicies({ auth_max_concurrent_shards_per_cookie: 21 });
    assert.deepEqual([vm.savedShardCap, vm.shardCapInput], [null, null]);
    vm._hydrateOperationalPolicies({ auth_max_concurrent_shards_per_cookie: 20 });
    assert.deepEqual([vm.savedShardCap, vm.shardCapInput], [20, 20]);

    // Explicit valid cap=6 works, sends ONLY { auth_max_concurrent_shards_per_cookie: 6 }, and never emits unlimited text
    vm.form.default_serp_top_n = 40; // unsaved Card 1 edit must be preserved!
    assert.equal(vm.unsavedChangesCount, 1);
    await vm.applyShardCap(6);
    const capPatch = requests.filter((r) => r.url === '/api/workspaces/settings' && r.method === 'PATCH');
    assert.equal(capPatch.length, 1);
    assert.deepEqual(capPatch[0].body, { auth_max_concurrent_shards_per_cookie: 6 });
    assert.equal(vm.savedShardCap, 6);
    assert.equal(vm.poolEffectiveAuthShards(), 6);
    assert.equal(vm.poolShardSplitSummary().includes('unlimited concurrency'), false);
    assert.equal(vm.form.default_serp_top_n, 40, 'Card 5 instant save must preserve unsaved Cards 1–4 edits');

    // Cards 1–4: empty "" on min_repin_count, max_pin_age_days, default_serp_top_n, pin_graph_rules.min_saves must emit 0 PATCHes
    requests.length = 0;
    for (const mutate of [
      () => { vm.form.min_repin_count = ''; },
      () => { vm.form.max_pin_age_days = ''; },
      () => { vm.form.default_serp_top_n = ''; },
      () => { vm.form.pin_graph_rules.min_saves = ''; },
      () => { vm.form.pin_graph_rules.min_repins = ''; },
      () => { vm.form.pin_graph_rules.max_pin_age_days = ''; }
    ]) {
      vm.discardChanges();
      mutate();
      await vm.saveSettings();
      assert.equal(requests.filter((r) => r.method === 'PATCH').length, 0, 'Empty numeric field in Cards 1–4 must block saveSettings() with 0 PATCHes');
      assert.ok(vm.errorMessage.length > 0);
    }

    // Valid Cards 1–4 save omits Card 5/6 fields & execution_mode
    vm.discardChanges();
    vm.form.default_serp_top_n = 35;
    vm.form.taxonomy_refresh_days = 14;
    await vm.saveSettings();
    const defPatch = requests.find((r) => r.url === '/api/workspaces/settings' && r.method === 'PATCH');
    assert.ok(defPatch);
    assert.equal(defPatch.body.default_serp_top_n, 35);
    assert.equal(defPatch.body.taxonomy_refresh_days, 14);
    assert.equal('execution_mode' in defPatch.body, false);
    assert.equal('auth_max_concurrent_shards_per_cookie' in defPatch.body, false);
    assert.equal('retention_enabled' in defPatch.body || 'retention_days' in defPatch.body, false);
    assert.equal(vm.hasUnsavedChanges, false);
  });

  it('3. both Manual Prune client guards block "", NaN, out-of-range, and unsaved dirty retention policy BEFORE confirm modal or POST', async () => {
    const { vm, requests } = makeSettingsVmRig();
    await vm.loadAll();
    let confirmCalls = 0;
    vm.confirmAction = async () => { confirmCalls += 1; return true; };
    requests.length = 0;

    // Invalid retentionDaysInput -> BOTH previewWorkspacePrune and executeWorkspacePrune block before confirmAction/fetch
    for (const badDays of ['', '   ', 'abc', Number.NaN, 29, 3651, 95.5, null]) {
      vm.retentionDaysInput = badDays;
      assert.equal(vm.isRetentionDaysValid, false);
      assert.equal(vm.isManualPruneBlocked, true);
      await vm.previewWorkspacePrune();
      await vm.executeWorkspacePrune();
    }
    assert.equal(confirmCalls, 0, 'Invalid retentionDaysInput must NEVER open destructive confirmAction modal');
    assert.equal(requests.filter((r) => r.url.includes('/retention/prune')).length, 0, 'Invalid retentionDaysInput must fire 0 prune POSTs');

    // Valid but unsaved retentionDaysInput (dirty) -> ALSO blocked before confirm modal or POST!
    vm.selectRetentionPreset(180);
    assert.equal(vm.isRetentionDaysValid, true);
    assert.equal(vm.isRetentionPolicyDirty, true);
    assert.equal(vm.isManualPruneBlocked, true);
    await vm.previewWorkspacePrune();
    await vm.executeWorkspacePrune();
    assert.equal(confirmCalls, 0, 'Unsaved retentionDaysInput change must NEVER open confirm modal before saving');
    assert.equal(requests.filter((r) => r.url.includes('/retention/prune')).length, 0);

    // Save Card 6 retention policy (preserves Cards 1–4 unsaved edits!) -> now BOTH preview and execute succeed with explicit retention_days
    vm.form.max_pin_age_days = 45;
    vm.retentionEnabled = true;
    await vm.saveRetentionPolicy();
    assert.equal(vm.isRetentionPolicyDirty, false);
    assert.equal(vm.isManualPruneBlocked, false);
    assert.equal(vm.form.max_pin_age_days, 45, 'Card 6 saveRetentionPolicy must preserve unsaved Cards 1–4 edits');

    await vm.previewWorkspacePrune();
    await vm.executeWorkspacePrune();
    assert.equal(confirmCalls, 1, 'Clean saved policy opens confirmAction exactly once for executeWorkspacePrune');
    const pruneCalls = requests.filter((r) => r.url === '/api/workspaces/retention/prune' && r.method === 'POST');
    assert.equal(pruneCalls.length, 2);
    assert.deepEqual(pruneCalls[0].body, { dry_run: true, retention_days: 180 });
    assert.deepEqual(pruneCalls[1].body, { dry_run: false, retention_days: 180 });
  });

  it('4. Workspace CRUD (create/rename/delete) preserves unsaved Cards 1–4 edits and cooling cookies are excluded from shard preview', async () => {
    const { vm, requests } = makeSettingsVmRig({
      cookies: [
        { id: 1, label: 'Alpha', is_enabled: true, cookie_health: 'valid', is_cooling_down: false },
        { id: 2, label: 'Cooling', is_enabled: true, cookie_health: 'valid', is_cooling_down: true },
        { id: 3, label: 'Disabled', is_enabled: false, cookie_health: 'valid', is_cooling_down: false },
        { id: 4, label: 'Expired', is_enabled: true, cookie_health: 'expired', is_cooling_down: false }
      ]
    });
    await vm.loadAll();
    vm.confirmAction = async () => true;

    // Healthy-only shard preview must exclude cooling, disabled, and expired cookies (K=1, cap=4 -> 4/20)
    assert.deepEqual(vm.cookiePoolActiveEligible().map((c) => c.id), [1]);
    assert.equal(vm.poolEffectiveAuthShards(), 4);
    assert.equal(vm.formatCookieAssignedShards(vm.cookiePool[1]), 'Cooling down (0 active workers)');
    assert.match(vm.poolShardSplitSummary(), /1 healthy cookie[\s\S]*1 cooling excluded/);

    // Make unsaved edits across Cards 1–4
    vm.form.default_serp_top_n = 45;
    vm.form.min_repin_count = 2222;
    vm.form.pin_graph_rules.min_saves = 333;
    const beforeDirty = vm.unsavedChangesCount;
    assert.equal(beforeDirty, 3);
    requests.length = 0;

    // Create, Rename, and Delete workspaces via Card 7 -> must ONLY reload /api/workspaces (0 GET /api/workspaces/settings)
    vm.newWorkspaceName = 'Brand C';
    await vm.createWorkspace();
    vm.startRenameWorkspace({ id: 3, name: 'Brand C' });
    vm.editingWorkspaceName = 'Brand C Renamed';
    await vm.saveWorkspaceRename(3);
    await vm.deleteWorkspaceItem({ id: 2, name: 'Brand B', is_default: false });

    assert.equal(requests.filter((r) => r.url === '/api/workspaces/settings').length, 0, 'Card 7 CRUD must NEVER refetch /api/workspaces/settings');
    assert.deepEqual(
      [vm.form.default_serp_top_n, vm.form.min_repin_count, vm.form.pin_graph_rules.min_saves, vm.unsavedChangesCount],
      [45, 2222, 333, 3],
      'Card 7 Workspace CRUD must preserve all unsaved Cards 1–4 form edits'
    );
    assert.deepEqual(vm.workspaces.map((w) => [w.id, w.name]), [[1, 'Default'], [3, 'Brand C Renamed']]);
  });

  it('5. loadCookiePool() out-of-order race guard prevents stale responses from overwriting fresher zoneAGuard, cookiePool, or savedShardCap', async () => {
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    };
    const pendingCookieGets = [];
    const pendingSettingsGets = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        if (u === '/api/workspaces/cookies' && method === 'GET') {
          const d = deferred();
          pendingCookieGets.push(d);
          return d.promise;
        }
        if (u === '/api/workspaces/cookies' && method === 'DELETE') {
          return okJson({
            success: true, workspace_id: 1, has_cookie: false, cookie_health: 'missing',
            pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0,
            deleted_count: 1, zone_a_guard: { pool_size: 0, healthy_count: 0, cooling_count: 0, expired_count: 0, daily_requests: 0 }
          });
        }
        if (u === '/api/workspaces/settings' && method === 'GET') {
          const d = deferred();
          pendingSettingsGets.push(d);
          return d.promise;
        }
        if (u === '/api/workspaces/settings' && method === 'PATCH') {
          return okJson({
            success: true, workspace_id: 1,
            settings: { default_serp_top_n: 25, auth_max_concurrent_shards_per_cookie: body.auth_max_concurrent_shards_per_cookie ?? 4, retention_enabled: false, retention_days: 95 },
            cookie_status: { has_cookie: true, cookie_health: 'valid', pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0 },
            zone_a_guard: { pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, daily_requests: 99 }
          });
        }
        if (u === '/api/workspaces/storage') return okJson({ success: true, workspace_id: 1, disk: { available: false, alert_level: 'unknown' } });
        if (u === '/api/workspaces') return okJson({ success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
        return okJson({ success: true });
      }
    });
    const vm = rig.appInstance;
    vm.confirmAction = async () => true;

    // Race A: overlapping loadCookiePool() #1 resolves AFTER #2 -> #2 fresher state wins & spinner waits for both
    const p1 = vm.loadCookiePool();
    const p2 = vm.loadCookiePool();
    assert.equal(vm.isLoadingCookiePool, true);
    pendingCookieGets[1].resolve(okJson({
      success: true, workspace_id: 1, has_cookie: true, cookie_health: 'valid',
      cookies: [{ id: 2, label: 'Fresh', is_enabled: true, cookie_health: 'valid' }],
      pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0,
      auth_max_concurrent_shards_per_cookie: 6,
      zone_a_guard: { pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, daily_requests: 77 }
    }));
    await p2;
    assert.equal(vm.isLoadingCookiePool, true, 'Spinner must remain active while earlier in-flight request settles');
    pendingCookieGets[0].resolve(okJson({
      success: true, workspace_id: 1, has_cookie: true, cookie_health: 'valid',
      cookies: [{ id: 1, label: 'Stale', is_enabled: true, cookie_health: 'valid' }],
      pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0,
      auth_max_concurrent_shards_per_cookie: 2,
      zone_a_guard: { pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, daily_requests: 11 }
    }));
    const r1 = await p1;
    assert.equal(r1.stale, true);
    assert.equal(vm.isLoadingCookiePool, false);
    assert.deepEqual([vm.cookiePool[0]?.id, vm.savedShardCap, vm.zoneAGuard.daily_requests], [2, 6, 77]);

    // Race B: slow loadCookiePool() invalidated by clearZoneACookie() -> must NOT resurrect deleted cookies or stale guard
    const p3 = vm.loadCookiePool();
    await vm.clearZoneACookie();
    assert.deepEqual([vm.cookiePool.length, vm.zoneAGuard.healthy_count, vm.poolSummary.pool_size], [0, 0, 0]);
    pendingCookieGets[2].resolve(okJson({
      success: true, workspace_id: 1, has_cookie: true, cookie_health: 'valid',
      cookies: [{ id: 9, label: 'Ghost', is_enabled: true, cookie_health: 'valid' }],
      pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0,
      auth_max_concurrent_shards_per_cookie: 4,
      zone_a_guard: { pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, daily_requests: 55 }
    }));
    await p3;
    assert.deepEqual([vm.cookiePool.length, vm.zoneAGuard.healthy_count, vm.poolSummary.pool_size, vm.isLoadingCookiePool], [0, 0, 0, false]);

    // Race C: slow loadAll() interrupted by applyShardCap(3) -> neither late cookie GET nor late settings GET reverts cap=3 or daily_requests=99
    const loadAllPromise = vm.loadAll(true);
    await vm.applyShardCap(3);
    assert.deepEqual([vm.savedShardCap, vm.shardCapInput, vm.zoneAGuard.daily_requests], [3, 3, 99]);
    pendingCookieGets[3].resolve(okJson({
      success: true, workspace_id: 1, has_cookie: true, cookie_health: 'valid',
      cookies: [{ id: 5, label: 'StaleInit', is_enabled: true, cookie_health: 'valid' }],
      pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0,
      auth_max_concurrent_shards_per_cookie: 4,
      zone_a_guard: { pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, daily_requests: 5 }
    }));
    pendingSettingsGets[0].resolve(okJson({
      success: true, workspace_id: 1,
      settings: { default_serp_top_n: 25, auth_max_concurrent_shards_per_cookie: 4, retention_enabled: false, retention_days: 95 },
      cookie_status: { has_cookie: false, cookie_health: 'missing', pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0 },
      zone_a_guard: { pool_size: 0, healthy_count: 0, cooling_count: 0, expired_count: 0, daily_requests: 3 }
    }));
    await loadAllPromise;
    assert.deepEqual([vm.savedShardCap, vm.shardCapInput, vm.zoneAGuard.daily_requests, vm.isLoadingCookiePool], [3, 3, 99, false]);
  });
});
