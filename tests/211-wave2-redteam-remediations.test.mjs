/**
 * tests/211-wave2-redteam-remediations.test.mjs
 *
 * Wave 2 Red-Team Adversarial Audit Remediation Offline Regression Locks
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. [P1 #1 & P2 #3] Unified seed Mode A dismissal + `buildScopedNewbornPinsUnionSql` delegation,
 *     Mode B unconditional fail-closed `workspace_id` enforcement + `campaign_dismissed_pins` on `ct`,
 *     and clean folder-only predicates in `folders-read-counters-sql.mjs` (0 duplicate `workspace_id`, 0 KSP scans).
 *  2. [P1 #2] Campaign `popstate` immediate pagination reset, HTTP 500 failed-fetch persistence &
 *     bootstrapped `scopePinCount('all')` preservation, plus partial `/crossover` responses omitting `pagination`.
 *  3. [P2 #4] Exhaustive `public/shell/pae-serp-badges.js` edge matrix (grace, zero/string-zero ranks,
 *     unresolved guest active/grace/displaced, undefined `is_displaced`, explicit `serp_presence: 'displaced'`).
 *  4. [P2 #5A & #5B] `window.PAE.formatKeywordSearchVolume` positive-int fallback chain and
 *     `isLinklessVacuumDomain` L0 `PLACEHOLDER_DOMAIN_LIST` case-insensitive parity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PLACEHOLDER_DOMAIN_LIST } from '../src/domain/normalizers-linkless.mjs';
import {
  buildCampaignUnifiedSeedsCteSql,
  buildCampaignUnifiedSeedCountsCteSql
} from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { buildScopedNewbornPinsUnionSql } from '../src/modules/workspaces/workspace-discovery-pins-sql.mjs';
import { buildFolderPinsAndEntityCtesSql } from '../src/modules/keywords/folders-read-counters-sql.mjs';
import { isLinklessVacuumDomain } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

function bootShellWindow() {
  const win = {
    location: { pathname: '/campaigns/10', search: '', href: 'https://app.example.com/campaigns/10', origin: 'https://app.example.com' },
    history: { replaceState: () => {}, pushState: () => {} },
    addEventListener: () => {},
    dispatchEvent: () => {}
  };
  win.window = win;
  const ctx = vm.createContext({ window: win, globalThis: win, document: { addEventListener: () => {}, querySelector: () => null }, URLSearchParams, console });
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  return win;
}

function normPlaceholders(sqlText) {
  return String(sqlText || '').replace(/\$\d+/g, '$P').replace(/\s+/g, ' ').trim();
}

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('211.1 [P1 #1 & P2 #3] Unified Seeds Mode A/B Parity, Fail-Closed workspace_id & Clean Counter Binds', () => {
  it('enforces campaign_dismissed_pins on displaced SERP & tracked pins and delegates newborn attribution to buildScopedNewbornPinsUnionSql in Mode A', async () => {
    const mModeA = createMockSql(() => []);
    await mModeA`WITH ${buildCampaignUnifiedSeedsCteSql(mModeA, 7, { foldersCteName: 'scoped_folders', cteName: 'unified_seeds' })} SELECT * FROM unified_seeds`;
    const sqlA = mModeA.calls[0].sql;

    // SERP branch: preserves Active SERP (is_displaced = FALSE) auto-resurrection while excluding dismissed displaced_vault rows
    assert.match(
      sqlA,
      /AND\s+\(ksp\.is_displaced\s*=\s*FALSE\s+OR\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+campaign_dismissed_pins\s+cdp\s+WHERE\s+cdp\.workspace_id\s*=\s*\$\d+\s+AND\s+cdp\.folder_id\s*=\s*kfi\.folder_id\s+AND\s+cdp\.pin_id\s*=\s*ksp\.pin_id\s*\)\)/i,
      'Mode A SERP branch must enforce campaign_dismissed_pins on displaced rows while auto-resurrecting is_displaced = FALSE'
    );

    // campaign_tracked_pins branch: excludes campaign_dismissed_pins on (wid, ct.folder_id, ct.pin_id)
    assert.match(
      sqlA,
      /FROM\s+campaign_tracked_pins\s+ct[\s\S]*?WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+ct\.is_active\s*=\s*TRUE\s+AND\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+campaign_dismissed_pins\s+cdp\s+WHERE\s+cdp\.workspace_id\s*=\s*\$\d+\s+AND\s+cdp\.folder_id\s*=\s*ct\.folder_id\s+AND\s+cdp\.pin_id\s*=\s*ct\.pin_id\s*\)/i,
      'Mode A campaign_tracked_pins branch must enforce campaign_dismissed_pins'
    );

    // Newborn branch delegates verbatim to buildScopedNewbornPinsUnionSql (blueprint + run provenance)
    const mRef = createMockSql(() => []);
    await mRef`SELECT nb.folder_id, nb.pin_id FROM (${buildScopedNewbornPinsUnionSql(mRef, { wid: 7, scopedFoldersCte: 'scoped_folders' })}) nb`;
    const normA = normPlaceholders(sqlA);
    const normNb = normPlaceholders(mRef.calls[0].sql);
    assert.ok(normA.includes(normNb), 'Mode A must delegate newborn seed attribution verbatim to buildScopedNewbornPinsUnionSql');
    for (const token of ['crossover_blueprint', 'newborn_run_candidates', 'newborn_runs', 'newborn_keyword_clusters']) {
      assert.ok(sqlA.includes(token), `Mode A newborn attribution must include ${token}`);
    }
  });

  it('unconditionally ANDs fail-closed workspace_id and campaign_dismissed_pins in Mode B even with folder-only or OR predicates', async () => {
    const mFolderOnly = createMockSql(() => []);
    await mFolderOnly`WITH ${buildCampaignUnifiedSeedCountsCteSql(mFolderOnly, 7, {
      foldersCteName: 'scoped_folders',
      cteName: 'seed_counts',
      folderPinsCteName: 'folder_pins',
      cpgsWhereSql: mFolderOnly`s.folder_id = ${42}`,
      ctpWhereSql: mFolderOnly`ct.folder_id = ${42}`
    })} SELECT * FROM seed_counts`;
    const call1 = mFolderOnly.calls[0];
    const mS = /WHERE\s+s\.workspace_id\s*=\s*\$(\d+)\s+AND\s+\(s\.folder_id\s*=\s*\$(\d+)\)/i.exec(call1.sql);
    const mCt = /WHERE\s+ct\.workspace_id\s*=\s*\$(\d+)\s+AND\s+\(ct\.folder_id\s*=\s*\$(\d+)\)\s+AND\s+ct\.is_active\s*=\s*TRUE\s+AND\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+campaign_dismissed_pins\s+cdp\s+WHERE\s+cdp\.workspace_id\s*=\s*\$(\d+)\s+AND\s+cdp\.folder_id\s*=\s*ct\.folder_id\s+AND\s+cdp\.pin_id\s*=\s*ct\.pin_id\s*\)/i.exec(call1.sql);
    assert.ok(mS, 'Mode B must unconditionally prepend s.workspace_id = $wid AND (folder predicate)');
    assert.ok(mCt, 'Mode B must unconditionally prepend ct.workspace_id = $wid AND (folder predicate) and enforce campaign_dismissed_pins on ct');
    assert.deepEqual(
      [call1.values[Number(mS[1]) - 1], call1.values[Number(mS[2]) - 1], call1.values[Number(mCt[1]) - 1], call1.values[Number(mCt[2]) - 1], call1.values[Number(mCt[3]) - 1]],
      [7, 42, 7, 42, 7]
    );

    // Hostile OR predicate stays safely parenthesized behind workspace_id = $wid
    const mOr = createMockSql(() => []);
    await mOr`WITH ${buildCampaignUnifiedSeedCountsCteSql(mOr, 9, {
      foldersCteName: 'scoped_folders',
      cteName: 'seed_counts',
      folderPinsCteName: 'folder_pins',
      cpgsWhereSql: mOr`s.folder_id = ${42} OR s.folder_id = ${43}`,
      ctpWhereSql: mOr`ct.folder_id = ${42} OR ct.folder_id = ${43}`
    })} SELECT * FROM seed_counts`;
    assert.match(mOr.calls[0].sql, /WHERE\s+s\.workspace_id\s*=\s*\$\d+\s+AND\s+\(s\.folder_id\s*=\s*\$\d+\s+OR\s+s\.folder_id\s*=\s*\$\d+\)/i);
    assert.match(mOr.calls[0].sql, /WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+\(ct\.folder_id\s*=\s*\$\d+\s+OR\s+ct\.folder_id\s*=\s*\$\d+\)/i);

    // Null predicates still emit fail-closed workspace_id = $wid
    const mNull = createMockSql(() => []);
    await mNull`WITH ${buildCampaignUnifiedSeedCountsCteSql(mNull, 11, {
      foldersCteName: 'scoped_folders',
      cteName: 'seed_counts',
      folderPinsCteName: 'folder_pins'
    })} SELECT * FROM seed_counts`;
    assert.match(mNull.calls[0].sql, /WHERE\s+s\.workspace_id\s*=\s*\$\d+\s+AND\s+s\.seed_pin_id\s*<>\s*''/i);
    assert.match(mNull.calls[0].sql, /WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+ct\.is_active\s*=\s*TRUE/i);
  });

  it('passes clean folder-only predicates from folders-read-counters-sql.mjs with zero duplicate workspace_id binds and 0 KSP scans in/after seed_counts', async () => {
    const cases = [
      { label: 'single', opts: { wid: 7, isSingle: true, fid: 42 }, sRe: /WHERE\s+s\.workspace_id\s*=\s*\$\d+\s+AND\s+\(s\.folder_id\s*=\s*\$\d+\)/i, ctRe: /WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+\(ct\.folder_id\s*=\s*\$\d+\)/i },
      { label: 'multi', opts: { wid: 7, isSingle: false, fid: null, folderIds: [42, 43] }, sRe: /WHERE\s+s\.workspace_id\s*=\s*\$\d+\s+AND\s+\(s\.folder_id\s*=\s*ANY\(\$\d+::int\[\]\)\)/i, ctRe: /WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+\(ct\.folder_id\s*=\s*ANY\(\$\d+::int\[\]\)\)/i },
      { label: 'all', opts: { wid: 7, isSingle: false, fid: null, folderIds: null }, sRe: /WHERE\s+s\.workspace_id\s*=\s*\$\d+\s+AND\s+s\.seed_pin_id\s*<>\s*''/i, ctRe: /WHERE\s+ct\.workspace_id\s*=\s*\$\d+\s+AND\s+ct\.is_active\s*=\s*TRUE/i }
    ];
    for (const c of cases) {
      const m = createMockSql(() => []);
      await m`WITH ${buildFolderPinsAndEntityCtesSql(m, c.opts)} SELECT * FROM combined_summary`;
      const fullSql = m.calls[0].sql;
      const scStart = fullSql.indexOf('seed_counts AS (');
      const pcStart = fullSql.indexOf('pin_counts AS (');
      assert.ok(scStart > 0 && pcStart > scStart, `[${c.label}] seed_counts CTE must precede pin_counts`);
      const seedCteSql = fullSql.slice(scStart, pcStart);
      assert.match(seedCteSql, c.sRe, `[${c.label}] clean s.workspace_id + folder predicate expected`);
      assert.match(seedCteSql, c.ctRe, `[${c.label}] clean ct.workspace_id + folder predicate expected`);
      assert.equal((seedCteSql.match(/\bs\.workspace_id\s*=/gi) || []).length, 1, `[${c.label}] must have zero duplicate s.workspace_id binds`);
      assert.equal((seedCteSql.match(/\bct\.workspace_id\s*=/gi) || []).length, 1, `[${c.label}] must have zero duplicate ct.workspace_id binds`);
      assert.equal((fullSql.slice(scStart).match(/\bkeyword_serp_positions\b/gi) || []).length, 0, `[${c.label}] must have 0 keyword_serp_positions scans in/after seed_counts`);
    }
  });
});

describe('211.2 [P1 #2] Campaign popstate Reset, HTTP 500 Persistence & Partial-Response Pagination VM Locks', () => {
  it('clears prior campaign pagination immediately on popstate and persistently on HTTP 500 while preserving Campaign 20 header count and handling partial responses cleanly', async () => {
    let resolveCamp20Fetch = null;
    let nextCrossoverResponse = null;
    const camp10Payload = {
      success: true,
      crossover: {
        folder: { id: 10, name: 'Campaign 10', header_counts: { unique_pins_count: 420 } },
        all_pins: Array.from({ length: 10 }, (_, i) => ({ pin_id: String(100000000001 + i), title: `C10 Pin ${i}` })),
        summary: {
          total_unique_pins: 420,
          scope_counts: { all: 420, active_only: 300, vault_only: 120, newborn_only: 0, related_only: 0 }
        },
        pagination: { page: 2, page_size: 10, total: 420, total_filtered: 420, total_pages: 42, has_prev: true, has_next: true }
      }
    };

    const fetchImpl = async (url) => {
      const s = String(url || '');
      if (s.includes('/api/folders/10/crossover')) return makeJsonResponse(camp10Payload, 200);
      if (s.includes('/api/folders/20/crossover')) {
        if (nextCrossoverResponse) return makeJsonResponse(nextCrossoverResponse, 200);
        return await new Promise((resolve) => {
          resolveCamp20Fetch = () => resolve(makeJsonResponse({ success: false, error: 'INTERNAL_ERROR' }, 500));
        });
      }
      return makeJsonResponse({ success: true }, 200);
    };

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('10', 'crossover')",
      pathname: '/campaigns/10',
      fetchImpl
    });
    const app = rig.appInstance;
    const winListeners = new Map();
    rig.win.addEventListener = (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    };
    app.$watch = () => {};

    // Hydrate Campaign 10 (page 2 of 42, 420 total_filtered)
    await app.init();
    assert.deepEqual(
      [app._crossoverBooted, app.activeFolderId, app.currentPage, app.totalFilteredPins(), app.totalPages()],
      [true, '10', 2, 420, 42]
    );

    // Populate foldersList with Campaign 20 (bootstrapped header_counts: 5) and fire popstate -> /campaigns/20
    app.foldersList = [
      { id: 10, name: 'Campaign 10', header_counts: { unique_pins_count: 420 } },
      { id: 20, name: 'Campaign 20', header_counts: { unique_pins_count: 5 } }
    ];
    const popHandlers = winListeners.get('popstate') || [];
    assert.ok(popHandlers.length >= 1, 'foldersApp.init() must register window popstate handler');

    rig.win.location.pathname = '/campaigns/20';
    rig.win.location.href = 'http://localhost:3000/campaigns/20';
    for (const fn of popHandlers) fn({ type: 'popstate' });

    // Assert IMMEDIATELY on popstate (before HTTP 500 settles): zero leak from Campaign 10
    assert.deepEqual(
      [
        app.activeFolderId, app._crossoverBooted, app.crossoverData,
        app.totalFilteredPins(), app.totalPages(), app.currentPage,
        app.crossoverPagination.total_filtered, app.crossoverPagination.total_pages,
        app.scopePinCount('all'), app.scopePinCount('active_only')
      ],
      ['20', false, null, 0, 1, 1, 0, 1, '5', '—']
    );

    // Resolve mocked HTTP 500 for /api/folders/20/crossover and await settlement
    assert.equal(typeof resolveCamp20Fetch, 'function', 'popstate must trigger /api/folders/20/crossover fetch');
    resolveCamp20Fetch();
    for (let i = 0; i < 10 && app.crossoverLoading; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Assert PERSISTENTLY after HTTP 500 flips _crossoverBooted = true
    assert.deepEqual(
      [
        app._crossoverBooted, app.crossoverLoading, app.crossoverData,
        app.totalFilteredPins(), app.totalPages(), app.currentPage,
        app.crossoverPagination.total_filtered, app.crossoverPagination.total_pages,
        app.scopePinCount('all'), app.scopePinCount('active_only')
      ],
      [true, false, null, 0, 1, 1, 0, 1, '5', '—']
    );

    // Partial /crossover response omitting pagination (with summary.total_unique_pins: 18)
    const threePins = [
      { pin_id: '200000000001', title: 'P1' },
      { pin_id: '200000000002', title: 'P2' },
      { pin_id: '200000000003', title: 'P3' }
    ];
    app.crossoverPagination = { page: 2, page_size: 10, total: 420, total_filtered: 420, total_pages: 42, has_prev: true, has_next: true };
    app.currentPage = 2;
    nextCrossoverResponse = { all_pins: threePins, summary: { total_unique_pins: 18 } };
    await app.fetchCrossoverPage({ refresh: false });
    assert.deepEqual(
      [app.currentPage, app.totalFilteredPins(), app.totalPages(), app.crossoverPagination.total, app.crossoverPagination.total_filtered, app.crossoverPagination.total_pages, app.crossoverPagination.has_next],
      [1, 18, 2, 18, 18, 2, true]
    );

    // Partial /crossover response omitting BOTH pagination and summary ({ all_pins: [3 pins] })
    app.crossoverPagination = { page: 2, page_size: 10, total: 420, total_filtered: 420, total_pages: 42, has_prev: true, has_next: true };
    app.currentPage = 2;
    nextCrossoverResponse = { all_pins: threePins };
    await app.fetchCrossoverPage({ refresh: false });
    assert.deepEqual(
      [app.currentPage, app.totalFilteredPins(), app.totalPages(), app.crossoverPagination.total, app.crossoverPagination.total_filtered, app.crossoverPagination.total_pages, app.crossoverPagination.has_next],
      [1, 3, 1, 3, 3, 1, false]
    );

    // _applyPreloadedCrossover also normalizes partial payloads via _applyCrossoverPagination,
    // and totalFilteredPins()/totalPages() read strictly from crossoverPagination (never all_pins.length)
    app._applyPreloadedCrossover({ all_pins: threePins, summary: { total_unique_pins: 25 } });
    assert.deepEqual([app.totalFilteredPins(), app.totalPages()], [25, 3]);
    app.crossoverData = { all_pins: Array.from({ length: 99 }, (_, i) => ({ pin_id: String(300000000001 + i) })), summary: { total_unique_pins: 99 } };
    assert.deepEqual([app.totalFilteredPins(), app.totalPages()], [25, 3], 'totalFilteredPins()/totalPages() must read strictly from crossoverPagination');
  });
});

describe('211.3 [P2 #4] public/shell/pae-serp-badges.js Exhaustive Edge Matrix', () => {
  it('enforces consistent getPinSerpPresence, isPinInGrace, and formatPrimarySerpRankLabel across all 7+ edge cases', () => {
    const { PAE } = bootShellWindow();
    const cases = [
      {
        label: 'explicit non-displaced all-null grace pin',
        pin: { is_displaced: false, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null },
        presence: 'grace', grace: true, primary: 'Holding'
      },
      {
        label: 'zero and string-zero ranks must never be treated as active Auth #0',
        pin: { is_displaced: false, rank_position: 0, guest_rank_position: '0' },
        presence: 'grace', grace: true, primary: 'Holding'
      },
      {
        label: 'unresolved guest holding without explicit is_displaced: false',
        pin: { is_unresolved_guest: true, serp_presence: 'guest_unresolved', last_known_guest_rank: 6 },
        presence: 'guest_unresolved', grace: true, primary: 'Holding · Last #6'
      },
      {
        label: 'displaced unresolved guest goes to Vault · Guest · Was Guest #6',
        pin: { is_unresolved_guest: true, is_displaced: true, serp_presence: 'guest_unresolved', last_known_guest_rank: 6 },
        presence: 'displaced', grace: false, primary: 'Vault · Guest · Was Guest #6'
      },
      {
        label: 'unresolved guest flag with active guest_rank_position: 4 is active, not grace',
        pin: { is_unresolved_guest: true, is_displaced: false, serp_presence: 'guest_unresolved', guest_rank_position: 4 },
        presence: 'guest_unresolved', grace: false, primary: 'Guest #4'
      },
      {
        label: 'undefined is_displaced with null active ranks falls back to displaced Was Guest #9',
        pin: { rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 9 },
        presence: 'displaced', grace: false, primary: 'Was Guest #9'
      },
      {
        label: 'explicit serp_presence: displaced overrides is_displaced: false for grace check',
        pin: { is_displaced: false, serp_presence: 'displaced', last_known_rank: 5 },
        presence: 'displaced', grace: false, primary: 'Was Auth #5'
      },
      {
        label: 'numeric string active rank with zero guest rank formats cleanly as Auth #3',
        pin: { is_displaced: false, rank_position: '3', guest_rank_position: '0' },
        presence: 'auth_only', grace: false, primary: 'Auth #3'
      }
    ];

    for (const tc of cases) {
      assert.equal(PAE.getPinSerpPresence(tc.pin), tc.presence, `[${tc.label}] getPinSerpPresence`);
      assert.equal(PAE.isPinInGrace(tc.pin), tc.grace, `[${tc.label}] isPinInGrace`);
      assert.equal(PAE.formatPrimarySerpRankLabel(tc.pin), tc.primary, `[${tc.label}] formatPrimarySerpRankLabel`);
    }
  });
});

describe('211.4 [P2 #5A & #5B] formatKeywordSearchVolume Fallback & isLinklessVacuumDomain L0 SSOT', () => {
  it('falls through zero/blank search_volume fields to first positive leaf_search_volume/monthly_volume and returns em-dash for zero/null', () => {
    const { PAE } = bootShellWindow();
    assert.deepEqual([
      PAE.formatKeywordSearchVolume({ search_volume: 0, leaf_search_volume: 1200 }),
      PAE.formatKeywordSearchVolume({ search_volume: '', leaf_search_volume: 1200 }),
      PAE.formatKeywordSearchVolume({ search_volume: 0, leaf_search_volume: 0, monthly_volume: 800 }),
      PAE.formatKeywordSearchVolume({ search_volume: 0 }),
      PAE.formatKeywordSearchVolume(0),
      PAE.formatKeywordSearchVolume(null),
      PAE.formatKeywordSearchVolume({ search_volume: '0', leaf_search_volume: '2500' }),
      PAE.formatKeywordSearchVolume('0')
    ], ['1,200', '1,200', '800', '—', '—', '—', '2,500', '—']);
  });

  it('aligns isLinklessVacuumDomain with all 10 Layer-0 PLACEHOLDER_DOMAIN_LIST tokens case-insensitively', () => {
    assert.equal(PLACEHOLDER_DOMAIN_LIST.length, 10, 'Expected canonical 10 PLACEHOLDER_DOMAIN_LIST tokens');
    assert.equal(isLinklessVacuumDomain(''), true);
    assert.equal(isLinklessVacuumDomain('  '), true);
    assert.equal(isLinklessVacuumDomain(null), true);
    assert.equal(isLinklessVacuumDomain(undefined), true);
    for (const token of PLACEHOLDER_DOMAIN_LIST) {
      assert.equal(isLinklessVacuumDomain(token), true, `Must treat '${token}' as linkless vacuum`);
      assert.equal(isLinklessVacuumDomain(token.toUpperCase()), true, `Must treat '${token.toUpperCase()}' as linkless vacuum`);
      assert.equal(isLinklessVacuumDomain(`  ${token.toUpperCase()}  `), true, `Must treat padded '${token}' as linkless vacuum`);
    }
    assert.equal(isLinklessVacuumDomain('shop.com'), false);
    assert.equal(isLinklessVacuumDomain('valid_creator_handle'), false);
  });
});
