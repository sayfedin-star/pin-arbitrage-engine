/**
 * tests/213-pr3-domains-leaderboard-ux-polish.test.mjs
 *
 * PR-3 Zero-DDL Domains Leaderboard UI/UX Polish Verification Suite (`<= 490 NL`,
 * LF-only, 0 `node:fs`, 0 public IPv4):
 *  - 213.1 Decision 3-A: zero duplicate Export CSV / Refresh across `/domains` &
 *          `/campaigns/:id/domains`, `x-show="!scopedFolderId"` lock, < 240 KiB SSR,
 *          Alpine AST binding audit, & zero banned legacy DOM copy.
 *  - 213.2 External vs Linkless count reconciliation (`WS1 === WSN` + Refinement 2)
 *          across KPI #1 subtitle, table header, pagination footer, & interactive
 *          `Uploaded by user · N linkless pins` badge toggle (0 stale bleed).
 *  - 213.3 Strict 2,000-row CSV export alignment (`limit=2000`, tooltip, & exact
 *          truncation toast contract parity with `tests/151`).
 *  - 213.4 Rebalanced 2-row filter grid, active sort indicators (`↑`/`↓`, emphasis,
 *          `aria-sort`) across all 4 sortable columns, row polish (`opacity-40`,
 *          descriptive `Shielded` tooltip), & `ssr-bootstrap.mjs` preload parity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { evaluateDomainsPageContract } from '../scripts/lib/verify-live-v6-evaluators.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DOM_CODE = getClientJsAsset('domains').code;

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

function makeDomainsRig({ factoryExpr = 'domainsApp()', pathname = '/domains', search = '', fetchImpl = null } = {}) {
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: CMD_CODE,
    studioCode: DOM_CODE,
    factoryExpr,
    pathname,
    search,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  rig.appInstance.$watch = () => {};
  rig.appInstance.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
  return rig;
}

describe('213.1 — Decision 3-A: Zero Duplicate Export CSV & Refresh, SSR Budgets & Alpine Audit', () => {
  it('removes duplicate Export CSV & Refresh from unscoped header, gates toolbar Refresh via x-show="!scopedFolderId", and passes all 4 SSR & Alpine contracts', () => {
    const lbHtml = getDomainsPageHtml();
    const scopedHtml = getDomainsPageHtml('', '42');
    const extDossierHtml = getDomainsPageHtml('sallysbakingaddiction.com');
    const linklessHtml = getDomainsPageHtml('uploaded by user');

    const variants = [
      ['pr3-domains-lb', lbHtml, 'domainsApp()', '/domains'],
      ['pr3-domains-scoped', scopedHtml, "domainsApp('', '42')", '/campaigns/42/domains'],
      ['pr3-domains-ext-dossier', extDossierHtml, "domainsApp('sallysbakingaddiction.com')", '/domains/sallysbakingaddiction.com'],
      ['pr3-domains-linkless-dossier', linklessHtml, "domainsApp('uploaded by user')", '/domains/uploaded%20by%20user']
    ];

    for (const [label, html, factoryExpr, pathname] of variants) {
      const bytes = Buffer.byteLength(html, 'utf8');
      assert.ok(bytes < 240 * 1024, `${label} SSR (${bytes} B) must remain strictly < 240 KiB`);
      const rig = makeDomainsRig({ factoryExpr, pathname });
      assertAlpineTemplateBindings({
        html,
        appInstance: rig.appInstance,
        win: rig.win,
        doc: rig.doc,
        storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
        label
      });
    }

    assertPhase4BV5HtmlHygiene(variants.map(([label, html]) => [label, html]));

    // Both unscoped and campaign-scoped leaderboard views pass V6 4-KPI / 5-column evaluator
    for (const [label, html] of [['unscoped', lbHtml], ['scoped', scopedHtml]]) {
      const contract = evaluateDomainsPageContract(html);
      assert.equal(contract.pass, true, `${label} must satisfy evaluateDomainsPageContract`);
      assert.equal(contract.kpiCount, 4);
      assert.equal(contract.columnCount, 5);
      assert.equal((html.match(/colspan="5"/g) || []).length, 3, `${label} must preserve strictly 3 colspan="5" rows`);
      assert.equal(html.includes('<template x-if="scopedFolderId">'), false, `${label} must never use <template x-if="scopedFolderId">`);
      assert.equal((html.match(/downloadDomainsCsv\(\)/g) || []).length, 1, `${label} must render strictly 1 Export CSV button`);
      assert.ok(html.includes('title="Export up to 2,000 matching domains to CSV"'), `${label} Export CSV tooltip must state 2,000 rows`);
      assert.equal(html.includes('10,000'), false, `${label} must have 0 stale 10,000 CSV copy`);
      for (const banned of ['Monthly Reach', 'Profile Views', 'Visual Lens', 'Ungrouped', 'UNASSIGNED', 'tracked_only_pins_count', '_isSh', 'SSOT']) {
        assert.equal(html.includes(banned), false, `${label} must contain 0 banned legacy copy "${banned}"`);
      }
    }

    // Unscoped /domains hero section header keeps ONLY Watchlist | Discovery | Campaigns navigation links
    const heroMatch = lbHtml.match(/<template x-if="!scopedFolderId && !isDossierOpen">([\s\S]*?)<\/template>/);
    assert.ok(heroMatch, 'Unscoped /domains must render studio section header template');
    const heroHtml = heroMatch[1];
    assert.ok(heroHtml.includes('href="/watchlist"') && heroHtml.includes('href="/discover"') && heroHtml.includes('href="/campaigns"'));
    assert.equal(heroHtml.includes('downloadDomainsCsv'), false, 'Hero header must not duplicate Export CSV');
    assert.equal(heroHtml.includes('refreshDomains'), false, 'Hero header must not duplicate Refresh');

    // Leaderboard toolbar Refresh is gated with x-show="!scopedFolderId" (strictly 1 refreshDomains() inside <main>)
    const mainMatch = lbHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    assert.ok(mainMatch, 'Unscoped /domains must render <main>');
    assert.equal((mainMatch[1].match(/refreshDomains\(\)/g) || []).length, 1, 'Unscoped /domains <main> must contain strictly 1 refreshDomains() action');
    const lbViewMatch = lbHtml.match(/<div x-show="!isDossierOpen"([\s\S]*?)<div x-show="isDossierOpen"/);
    assert.ok(lbViewMatch, 'Unscoped /domains must render Domain Radar Leaderboard View');
    const lbRefreshButtons = lbViewMatch[1].match(/<button\b[^>]*@click="refreshDomains\(\)"[^>]*>/g) || [];
    assert.equal(lbRefreshButtons.length, 1, 'Leaderboard view must render strictly 1 Refresh button');
    assert.ok(lbRefreshButtons[0].includes('x-show="!scopedFolderId"'), 'Toolbar Refresh must be gated via x-show="!scopedFolderId"');

    // Campaign-scoped /campaigns/:id/domains renders CampaignWorkspaceHeader Refresh while toolbar Refresh hides via x-show="!scopedFolderId"
    assert.ok(scopedHtml.includes('aria-label="Refresh workspace data"'), 'CampaignWorkspaceHeader must render workspace Refresh');
    const scopedLbView = scopedHtml.match(/<div x-show="!isDossierOpen"([\s\S]*?)<div x-show="isDossierOpen"/);
    assert.ok(scopedLbView, 'Scoped /campaigns/:id/domains must render Domain Radar Leaderboard View');
    const scopedRefreshBtns = scopedLbView[1].match(/<button\b[^>]*@click="refreshDomains\(\)"[^>]*>/g) || [];
    assert.equal(scopedRefreshBtns.length, 1, 'Scoped leaderboard view must render strictly 1 Refresh button');
    assert.ok(scopedRefreshBtns[0].includes('x-show="!scopedFolderId"'), 'Campaign-scoped toolbar Refresh must remain gated by x-show="!scopedFolderId"');
  });
});

describe('213.2 — External vs Linkless Count Reconciliation (WS1 === WSN + Refinement 2) & Badge Toggle', () => {
  it('reconciles KPI #1 subtitle, table header, and pagination footer dynamically across all 4 branches with 0 stale bleed', async () => {
    let nextResponse = {
      success: true,
      overview: { total_domains: 1273, top5_monopoly_pct: 42.5, baby_giants_count: 19, avg_pins_per_url: 2.4 },
      linkless_summary: { total_pins: 42 },
      domains: [{ domain: 'alpha.com', total_pins: 10 }, { domain: 'uploaded by user', is_linkless: true, total_pins: 42 }],
      total: 1274,
      total_pages: 128
    };
    const requestedUrls = [];
    const rig = makeDomainsRig({
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return makeJsonRes(nextResponse);
      }
    });
    const app = rig.appInstance;

    // Branch 1: WS1 All (ext > 0 && linklessRowCount > 0)
    await app.loadDomains(true);
    assert.equal(app.formatNumber(app.overview.total_domains), '1,273');
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (+1 linkless group)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(1,273 external + 1 linkless)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1 - 10 of 1,274 (1,273 external + 1 linkless)');
    assert.equal(app.linklessSummary.total_pins, 42);

    // Pagination offset formatting on final page
    app.currentPage = 128;
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1,271 - 1,274 of 1,274 (1,273 external + 1 linkless)');

    // Branch 2a (Refinement 2): Linkless tab (ext === 0 && linklessRowCount > 0)
    nextResponse = {
      success: true,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      linkless_summary: { total_pins: 42 },
      domains: [{ domain: 'uploaded by user', is_linkless: true, total_pins: 42 }],
      total: 1,
      total_pages: 1
    };
    app.setDomainTypeFilter('linkless');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.domainTypeFilter, 'linkless');
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (viewing 1 linkless group)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(1 linkless group)');
    assert.equal(app.getLeaderboardHeaderCountLabel().includes('0 external'), false);
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1 - 1 of 1 (1 linkless group)');
    assert.equal(app.linklessSummary.total_pins, 42, 'Linkless summary badge stays hydrated while viewing Linkless tab');

    // Click-to-toggle from Linkless back to All
    nextResponse = {
      success: true,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      linkless_summary: { total_pins: 42 },
      domains: [{ domain: 'uploaded by user', is_linkless: true, total_pins: 42 }],
      total: 1,
      total_pages: 1
    };
    app.setDomainTypeFilter(app.domainTypeFilter === 'linkless' ? 'all' : 'linkless');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.domainTypeFilter, 'all');

    // Branch 2b (Refinement 2): Searching "uploaded" on All (ext === 0 && linklessRowCount > 0)
    app.searchQuery = 'uploaded';
    await app.loadDomains(true);
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (viewing 1 linkless group)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(1 linkless group)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1 - 1 of 1 (1 linkless group)');

    // Branch 3: WSN with 0 linkless pins on Linkless tab (linklessRowCount === 0 && domainTypeFilter === 'linkless')
    app.searchQuery = '';
    nextResponse = {
      success: true,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      linkless_summary: null,
      domains: [],
      total: 0,
      total_pages: 1
    };
    app.setDomainTypeFilter('linkless');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.linklessSummary, null, 'Must clear stale linklessSummary on workspace/filter with 0 linkless pins');
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (0 linkless)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(0 linkless)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 0 - 0 of 0');

    // Branch 4a: External Domains tab (linklessRowCount === 0, zero phantom +1 linkless)
    nextResponse = {
      success: true,
      overview: { total_domains: 1273, top5_monopoly_pct: 42.5, baby_giants_count: 19, avg_pins_per_url: 2.4 },
      linkless_summary: null,
      domains: [{ domain: 'alpha.com', total_pins: 10 }],
      total: 1273,
      total_pages: 128
    };
    app.setDomainTypeFilter('external');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (click to reset)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(1,273 external)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1 - 10 of 1,273');
    assert.equal(app.getLeaderboardFooterSummary().includes('linkless'), false);

    // Branch 4b: WSN All with 0 linkless pins (WS1 === WSN parity, zero phantom +1 linkless)
    nextResponse = {
      success: true,
      overview: { total_domains: 48, top5_monopoly_pct: 61.0, baby_giants_count: 3, avg_pins_per_url: 1.9 },
      linkless_summary: null,
      domains: [{ domain: 'wsn-site.com', total_pins: 8 }],
      total: 48,
      total_pages: 5
    };
    app.setDomainTypeFilter('all');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.linklessSummary, null);
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (click to reset)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(48 external)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 1 - 10 of 48');

    // Branch 4c: Empty WSN with 0 ranked keywords & 0 domains
    nextResponse = {
      success: true,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      linkless_summary: null,
      domains: [],
      total: 0,
      total_pages: 1
    };
    await app.loadDomains(true);
    assert.equal(app.getRankedDomainsKpiSubtitle(), 'External domains (click to reset)');
    assert.equal(app.getLeaderboardHeaderCountLabel(), '(0 external)');
    assert.equal(app.getLeaderboardFooterSummary(), 'Showing 0 - 0 of 0');
    assert.ok(requestedUrls.length >= 6);

    // SSR markup check for interactive linkless summary badge toggle + active ring
    const lbHtml = getDomainsPageHtml();
    assert.equal(lbHtml.includes("domainTypeFilter !== 'linkless'"), false, 'Linkless summary badge must stay visible on Linkless tab');
    assert.ok(lbHtml.includes("setDomainTypeFilter(domainTypeFilter === 'linkless' ? 'all' : 'linkless')"), 'Badge must click-to-toggle');
    assert.ok(lbHtml.includes(':aria-pressed="domainTypeFilter === \'linkless\'"'), 'Badge must bind aria-pressed');
    assert.ok(lbHtml.includes('ring-1'), 'Badge active state must include ring-1 emphasis');
  });
});

describe('213.3 — Strict 2,000-Row CSV Export Alignment & Exact Truncation Toast Preservation', () => {
  it('requests limit=2000 on async CSV export and preserves exact truncation toast contract', async () => {
    const requested = [];
    const rows2000 = Array.from({ length: 2000 }, (_, i) => ({
      domain: `d-${i + 1}.example.com`,
      total_pins: 5,
      total_saves: 250,
      daily_saves_velocity: 1.2
    }));

    const rig = makeDomainsRig({
      fetchImpl: async (url) => {
        requested.push(String(url));
        return makeJsonRes({ success: true, total: 2600, limit: 2000, domains: rows2000 });
      }
    });
    const app = rig.appInstance;
    const toasts = [];
    app.showToast = (msg, kind) => toasts.push({ msg: String(msg), kind: String(kind) });
    app.paeExportCsv = (filename, rows) => ({ filename, count: rows.length });

    app.currentPage = 1;
    app.totalDomains = 2600;
    app.domains = rows2000.slice(0, 10);
    await app.downloadDomainsCsv();

    assert.equal(requested.length, 1);
    assert.ok(requested[0].includes('limit=2000'), `CSV export must request limit=2000 (got ${requested[0]})`);
    assert.equal(requested[0].includes('limit=10000'), false, 'CSV export must never request limit=10000');
    assert.ok(requested[0].includes('export=csv') && requested[0].includes('for_export=true'));
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 2000 domains to CSV (first 2,000 rows)', kind: 'success' });

    // Exact boundary parity: 1,999 rows omits cap note; 2,000 of 2,000 omits cap note
    app._exportDomainRowsToCsv(rows2000.slice(0, 1999), 2600);
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 1999 domains to CSV', kind: 'success' });
    app._exportDomainRowsToCsv(rows2000, 2000);
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 2000 domains to CSV', kind: 'success' });
  });
});

describe('213.4 — Filter Grid Rebalance, All-4 Sortable Column Indicators, Row Polish & Preload Parity', () => {
  it('rebalances filter grid across unscoped/scoped views, wires ↑/↓ & aria-sort across all 4 sortable columns, polishes rows, and preserves preload URL defaults', () => {
    const lbHtml = getDomainsPageHtml();
    const scopedHtml = getDomainsPageHtml('', '42');

    // 1. Rebalanced filter grid (retires cramped lg:grid-cols-7)
    assert.equal(lbHtml.includes('lg:grid-cols-7'), false, 'Cramped lg:grid-cols-7 must be retired');
    assert.ok(lbHtml.includes("scopedFolderId ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-4'"), 'Row 1 must balance unscoped 4-col vs scoped 3-col');
    assert.ok(lbHtml.includes('x-model="minSaves"') && lbHtml.includes('placeholder="Min Saves"'));
    assert.ok(lbHtml.includes('x-model="minVelocity"') && lbHtml.includes('placeholder="Min +/d"'));
    assert.ok(lbHtml.includes('Match:') && lbHtml.includes('Clear filters'), 'Row 2 must pair Match AND/OR between thresholds and Clear filters button');

    // 2. All 4 sortable <th> columns keep native columnheader role (no role="button" conflict) with inner <button>, :aria-sort, emphasis & getSortIndicator; Ad Network stays static
    const thead = lbHtml.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i)?.[1] || '';
    const thTags = thead.match(/<th\b[\s\S]*?<\/th>/gi) || [];
    assert.equal(thTags.length, 5, 'Table must preserve strictly 5 <th> columns');
    assert.equal(/<th\b[^>]*role="button"/i.test(thead), false, 'Sortable <th> must never override native columnheader role with role="button"');
    for (const [idx, col, label] of [
      [0, 'domain', '# &amp; Domain'],
      [2, 'pins_count', 'Pins &amp; Multiplier'],
      [3, 'visibility', 'SERP Distribution'],
      [4, 'saves', 'Saves &amp; Total Daily Velocity']
    ]) {
      assert.ok(thTags[idx].includes(label), `Column ${idx} must keep exact label ${label}`);
      assert.ok(thTags[idx].includes('scope="col"') && thTags[idx].includes(`:aria-sort="getColumnSortDirection('${col}')"`), `Column ${col} must bind scope="col" and aria-sort on native <th>`);
      assert.ok(thTags[idx].includes(`<button type="button" @click="toggleSortColumn('${col}')"`), `Column ${col} must trigger sort via native inner <button>`);
      assert.ok(thTags[idx].includes(`isSortColumnActive('${col}')`), `Column ${col} must emphasize active sort state`);
      assert.ok(thTags[idx].includes(`getSortIndicator('${col}')`), `Column ${col} must render ↑/↓ sort indicator`);
    }
    assert.ok(thTags[1].includes('Ad Network') && !thTags[1].includes('aria-sort') && !thTags[1].includes('toggleSortColumn'));

    // Behavioral sort indicator checks in VM across every sort option
    const rig = makeDomainsRig();
    const app = rig.appInstance;
    app.loadDomains = () => {};

    // Default sortBy === 'visibility' highlights SERP Distribution with descending ↓
    assert.equal(app.sortBy, 'visibility');
    assert.equal(app.getColumnSortDirection('visibility'), 'descending');
    assert.equal(app.isSortColumnActive('visibility'), true);
    assert.equal(app.getSortIndicator('visibility'), '\u2193');
    for (const other of ['domain', 'pins_count', 'saves']) {
      assert.equal(app.getColumnSortDirection(other), 'none');
      assert.equal(app.isSortColumnActive(other), false);
      assert.equal(app.getSortIndicator(other), '');
    }

    // avg_rank highlights SERP Distribution with ascending ↑
    app.sortBy = 'avg_rank';
    assert.deepEqual([app.getColumnSortDirection('visibility'), app.getSortIndicator('visibility')], ['ascending', '\u2191']);

    // Domain toggle asc <-> desc + age_asc / age_desc
    app.toggleSortColumn('domain');
    assert.deepEqual([app.sortBy, app.getColumnSortDirection('domain'), app.getSortIndicator('domain')], ['domain_asc', 'ascending', '\u2191']);
    app.toggleSortColumn('domain');
    assert.deepEqual([app.sortBy, app.getColumnSortDirection('domain'), app.getSortIndicator('domain')], ['domain_desc', 'descending', '\u2193']);
    app.sortBy = 'age_asc';
    assert.deepEqual([app.getColumnSortDirection('domain'), app.getSortIndicator('domain')], ['ascending', '\u2191']);

    // Pins & Multiplier (pins_count & multiplier)
    app.toggleSortColumn('pins_count');
    assert.deepEqual([app.getColumnSortDirection('pins_count'), app.getSortIndicator('pins_count')], ['descending', '\u2193']);
    app.sortBy = 'multiplier';
    assert.deepEqual([app.getColumnSortDirection('pins_count'), app.getSortIndicator('pins_count')], ['descending', '\u2193']);

    // Saves & Total Daily Velocity (saves & velocity)
    app.toggleSortColumn('saves');
    assert.deepEqual([app.getColumnSortDirection('saves'), app.getSortIndicator('saves')], ['descending', '\u2193']);
    app.sortBy = 'velocity';
    assert.deepEqual([app.getColumnSortDirection('saves'), app.getSortIndicator('saves')], ['descending', '\u2193']);

    // 3. Row polish (opacity-40 re-scan & descriptive Shielded tooltip)
    assert.ok(lbHtml.includes('opacity-40 group-hover:opacity-100 group-focus-within:opacity-100'), 'Ad Network re-scan button must use opacity-40');
    assert.equal(lbHtml.includes('opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'), false, 'Legacy opacity-0 re-scan button must be replaced');
    assert.ok(
      lbHtml.includes('title="WHOIS registration date is privacy-shielded by the registrar; click the refresh icon to re-check."'),
      'Shielded badge must carry descriptive WHOIS registrar tooltip'
    );
    assert.ok(scopedHtml.includes('opacity-40 group-hover:opacity-100 group-focus-within:opacity-100'));

    // 4. SSR Preload compatibility (`limit: 10`, `sortBy: 'visibility'`, `logicMode: 'and'`)
    const unscopedApp = makeDomainsRig().appInstance;
    assert.deepEqual([unscopedApp.limit, unscopedApp.sortBy, unscopedApp.logicMode], [10, 'visibility', 'and']);
    assert.equal(
      '/api/domains?' + unscopedApp.buildDomainQueryParams({ page: 1, limit: unscopedApp.limit }).toString(),
      '/api/domains?page=1&limit=10&sort=visibility&pillar=all&logic_mode=and'
    );

    const scopedApp = makeDomainsRig({ factoryExpr: "domainsApp('', '42')", pathname: '/campaigns/42/domains' }).appInstance;
    assert.deepEqual([scopedApp.limit, scopedApp.sortBy, scopedApp.logicMode], [10, 'visibility', 'and']);
    assert.equal(
      '/api/domains?' + scopedApp.buildDomainQueryParams({ page: 1, limit: scopedApp.limit }).toString(),
      '/api/domains?page=1&limit=10&sort=visibility&pillar=all&folder_id=42&logic_mode=and'
    );
  });
});
