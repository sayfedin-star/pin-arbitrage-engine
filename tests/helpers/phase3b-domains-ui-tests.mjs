/**
 * tests/helpers/phase3b-domains-ui-tests.mjs
 *
 * Pure behavioral & SSR/VM verification helpers for PAE V6 Phase 3B Domains UI
 * (Pillars 3B-1, 3B-2, and 3B-3). Zero `node:fs` reads, strictly < 450 LOC.
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './ui-shell-alpine-audit.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DOM_CODE = getClientJsAsset('domains').code;

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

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

export function runPillar3B1StructureAndLinklessTests() {
  const lbHtml = getDomainsPageHtml();
  const scopedHtml = getDomainsPageHtml('', '42');
  const extDossierHtml = getDomainsPageHtml('sallysbakingaddiction.com');
  const linklessHtml = getDomainsPageHtml('uploaded by user');

  for (const [label, html] of [
    ['domains-leaderboard', lbHtml],
    ['domains-campaign-scoped', scopedHtml],
    ['domains-external-dossier', extDossierHtml],
    ['domains-linkless-dossier', linklessHtml]
  ]) {
    const bytes = Buffer.byteLength(html, 'utf8');
    assert.ok(bytes < 240 * 1024, `${label} SSR (${bytes} B) must stay strictly < 240 KiB`);
  }

  assertPhase4BV5HtmlHygiene([
    ['phase3b-domains-lb', lbHtml],
    ['phase3b-domains-scoped', scopedHtml],
    ['phase3b-domains-ext-dossier', extDossierHtml],
    ['phase3b-domains-linkless-dossier', linklessHtml]
  ]);

  // Strictly 4 executive KPI cards (no 5th Multi-Account card) and pure 5-column table
  assert.ok(lbHtml.includes('Ranked Domains') && lbHtml.includes('Top-5 Share') && lbHtml.includes('Young Domains') && lbHtml.includes('Avg Pins / URL'));
  for (const retired of ['Multi-Account', 'multi_acct', 'pbn_3', 'Sybil', 'Opportunity Score', 'arbitrage_score', 'gains_5d', 'gains_10d', 'gains_15d', 'colspan="7"', 'colspan="6"', 'Primary Brand', 'Creators &amp; Actions']) {
    assert.equal(lbHtml.includes(retired), false, `Domains HTML must retire "${retired}"`);
  }
  assert.ok(lbHtml.includes('paginatedDossierKeywords()') && lbHtml.includes('setDossierKeywordsPageSize('), 'By-Keyword tab must wire [10, 25, 50] pagination');
  assert.equal((lbHtml.match(/colspan="5"/g) || []).length, 3, 'Loading, error, and empty rows must all use colspan="5"');
  const theadMatch = lbHtml.match(/<thead>[\s\S]*?<\/thead>/i);
  assert.ok(theadMatch, 'Leaderboard table must render <thead>');
  const thCount = (theadMatch[0].match(/<th\b/gi) || []).length;
  assert.equal(thCount, 5, 'Leaderboard table must have strictly 5 <th> columns');

  // Static Alpine template binding audit across all 4 variants
  for (const [label, html, factoryExpr, pathname] of [
    ['phase3b-lb', lbHtml, 'domainsApp()', '/domains'],
    ['phase3b-scoped', scopedHtml, "domainsApp('', '42')", '/campaigns/42/domains'],
    ['phase3b-ext-dossier', extDossierHtml, "domainsApp('sallysbakingaddiction.com')", '/domains/sallysbakingaddiction.com'],
    ['phase3b-linkless-dossier', linklessHtml, "domainsApp('uploaded by user')", '/domains/uploaded%20by%20user']
  ]) {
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

  // Honest Day-1 null/sentinel velocity, authentic Ex-<Network> switch guard, and linkless mutations
  const reqs = [];
  const rig = makeDomainsRig({
    fetchImpl: async (url, opts = {}) => {
      reqs.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase() });
      return makeJsonRes({ success: true });
    }
  });
  const app = rig.appInstance;

  assert.equal(app.getRowDailyVelocity({ daily_saves_velocity: null, avg_velocity: null }), null);
  assert.equal(app.getRowDailyVelocity({ daily_saves_velocity: -1, avg_velocity: -1 }), null);
  assert.equal(app.formatVelocity(app.getRowDailyVelocity({ daily_saves_velocity: null })), '—');
  assert.equal(app.formatVelocity(app.getRowDailyVelocity({ daily_saves_velocity: 0 })), '0/d');
  assert.equal(app.formatVelocity(app.getRowDailyVelocity({ daily_saves_velocity: 14.5 })), '+14.5/d');

  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'mediavine', previous_ad_network: 'ezoic' }), true);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'mediavine', previous_ad_network: 'mediavine' }), false);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'protected', previous_ad_network: 'mediavine' }), false);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'mediavine', previous_ad_network: 'failed' }), false);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'mediavine', previous_ad_network: 'affiliate_only' }), false);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'affiliate_only', previous_ad_network: 'mediavine' }), false);
  assert.equal(app.hasValidAdNetworkSwitch({ ad_network: 'organic_unlinked', previous_ad_network: 'adsense' }), false);

  assert.equal(app.getDomainDossierHref('uploaded by user'), '/domains?domain_type=linkless');
  assert.equal(app.getUnifiedMonetizationChip({ current_ad_network: 'organic_unlinked', ads_txt_status: 'organic_unlinked' }).label, 'Organic / Linkless');

  app.selectedFolderId = '42';
  app.toggleWatchlistDomain('uploaded by user');
  app.togglePinDomain('uploaded by user');
  assert.equal(reqs.length, 0, 'Linkless bucket must block domain watchlist and folder pin mutations');

  // Linkless upload boards survive filteredDossierArticles and search by board_name
  app.dossierData = app.hydrateDossierPinRefs({
    summary: { is_organic_vault: true, upload_boards_count: 1, pins_per_url: null },
    ranked_pins: [{ pin_id: '11', title: 'DIY Vase', saves: 800 }],
    money_urls: [{ clean_slug: '/cozy-crafts', board_name: 'Cozy Crafts', is_upload_board: true, sample_url: null, total_saves: 800, daily_velocity: null, pin_ids: ['11'] }]
  });
  app.dossierSearch = 'cozy';
  assert.deepEqual(Array.from(app.filteredDossierArticles(), (a) => a.board_name), ['Cozy Crafts']);

  // Root-only external domain preserves '/' for 1:1 Header KPI vs By-Article reconciliation, while multi-article drops '/'
  app.dossierSearch = '';
  app.dossierData = app.hydrateDossierPinRefs({
    summary: { is_organic_vault: false, unique_urls: 1 },
    ranked_pins: [{ pin_id: '21', title: 'Homepage Pin', saves: 500 }],
    money_urls: [{ clean_slug: '/', is_upload_board: false, sample_url: 'https://rootonly.com/', total_saves: 500, daily_velocity: 4, pin_ids: ['21'] }]
  });
  assert.deepEqual(Array.from(app.filteredDossierArticles(), (a) => a.clean_slug), ['/']);
  app.dossierData = app.hydrateDossierPinRefs({
    summary: { is_organic_vault: false, unique_urls: 1 },
    ranked_pins: [{ pin_id: '21', title: 'Home', saves: 500 }, { pin_id: '22', title: 'Guide', saves: 900 }],
    money_urls: [
      { clean_slug: '/', is_upload_board: false, sample_url: 'https://multi.com/', total_saves: 500, daily_velocity: 4, pin_ids: ['21'] },
      { clean_slug: '/guide', is_upload_board: false, sample_url: 'https://multi.com/guide', total_saves: 900, daily_velocity: 9, pin_ids: ['22'] }
    ]
  });
  assert.deepEqual(Array.from(app.filteredDossierArticles(), (a) => a.clean_slug), ['/guide']);
}

export async function runPillar3B2Zero404AndCampaignPickerTests() {
  const apiCalls = [];
  const rig = makeDomainsRig({
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      apiCalls.push({ url: u, method, body });
      if (u === '/api/creators' && method === 'POST') {
        return makeJsonRes({ success: true, competitor: { id: 901, username: body.username } });
      }
      return makeJsonRes({ success: true, folders: [] });
    }
  });
  const app = rig.appInstance;

  // Zero heuristic Primary Brand guessing
  app.dossierDomain = 'acmehome.com';
  app.dossierData = { domain: 'acmehome.com', official_owner_verified: false, is_shared_host: false };
  assert.equal(app.getDossierAccountRoleLabel({ username: 'acmehome', role: 'PRIMARY_BRAND', is_official_owner: false }), 'Contributing Creator');
  app.dossierData = { domain: 'acmehome.com', official_owner_verified: true, official_owner_username: 'acmehome', is_shared_host: false };
  assert.equal(app.getDossierAccountRoleLabel({ username: 'acmehome', is_official_owner: true }), 'Verified Owner · Claimed');

  // Verify ALL 6 creator surfaces enforce 3-state Zero-404 routing
  const lbRow = {
    domain: 'acmehome.com',
    official_owner_username: 'owner_unenrolled',
    official_owner_verified: true,
    official_owner_is_tracked: false,
    official_owner_is_personal: false,
    sample_accounts: ['owner_unenrolled', 'sample_enrolled', 'sample_personal'],
    sample_accounts_meta: [
      { username: 'owner_unenrolled', is_tracked_in_workspace: false, is_personal_account: false, is_official_owner: true },
      { username: 'sample_enrolled', is_tracked_in_workspace: true, is_personal_account: false, is_official_owner: false },
      { username: 'sample_personal', is_tracked_in_workspace: false, is_personal_account: true, is_official_owner: false }
    ]
  };
  app.domains = [lbRow];

  // Surface 1: Leaderboard verified owner (unenrolled business -> external Pinterest + trackable)
  assert.equal(app.getCreatorNavHref('owner_unenrolled', lbRow, 'owner'), 'https://www.pinterest.com/owner_unenrolled/');
  assert.equal(app.isCreatorExternalNav('owner_unenrolled', lbRow, 'owner'), true);
  assert.equal(app.canTrackCreatorInline('owner_unenrolled', lbRow, 'owner'), true);

  // Surface 2: Leaderboard sample creators (enrolled vs personal)
  assert.equal(app.getCreatorNavHref('sample_enrolled', lbRow, 'sample'), '/creators/@sample_enrolled');
  assert.equal(app.isCreatorExternalNav('sample_enrolled', lbRow, 'sample'), false);
  assert.equal(app.canTrackCreatorInline('sample_enrolled', lbRow, 'sample'), false);

  assert.equal(app.getCreatorNavHref('sample_personal', lbRow, 'sample'), 'https://www.pinterest.com/sample_personal/');
  assert.equal(app.isCreatorExternalNav('sample_personal', lbRow, 'sample'), true);
  assert.equal(app.isCreatorPersonal('sample_personal', lbRow, 'sample'), true);
  assert.equal(app.canTrackCreatorInline('sample_personal', lbRow, 'sample'), false);

  // Surfaces 3, 4, 5, 6 in Dossier
  const dossierPin = { pin_id: '551', creator_username: 'owner_unenrolled', creator_is_tracked_in_workspace: false, creator_is_personal_account: false };
  const personalPin = { pin_id: '552', creator_username: 'sample_personal', creator_is_tracked_in_workspace: false, creator_is_personal_account: true };
  const dossierAccount = { username: 'owner_unenrolled', is_tracked_in_workspace: false, is_personal_account: false, is_official_owner: true };
  app.dossierData = app.hydrateDossierPinRefs({
    domain: 'acmehome.com',
    official_owner_username: 'owner_unenrolled',
    official_owner_verified: true,
    official_owner_is_tracked: false,
    official_owner_is_personal: false,
    summary: { official_owner_username: 'owner_unenrolled', official_owner_verified: true, official_owner_is_tracked: false, official_owner_is_personal: false },
    accounts: [dossierAccount, { username: 'sample_personal', is_tracked_in_workspace: false, is_personal_account: true }],
    ranked_pins: [dossierPin, personalPin],
    money_urls: [{ clean_slug: '/guide', pin_ids: ['551', '552'] }],
    keyword_monopoly: [{ keyword_id: 1, keyword_name: 'boho lamp', top_slot_pin_id: '551', slot_refs: [{ pin_id: '551', rank_position: 1, is_displaced: false }] }]
  });
  const kwSlot = app.dossierData.keyword_monopoly[0].slots[0];

  // Surface 3 (Dossier header), 4 (Accounts tab), 5 (Article pins), 6 (By-Pin & Keyword slots)
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.dossierData, 'owner'), 'https://www.pinterest.com/owner_unenrolled/');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', dossierAccount, 'account'), 'https://www.pinterest.com/owner_unenrolled/');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', dossierPin, 'pin'), 'https://www.pinterest.com/owner_unenrolled/');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', kwSlot, 'pin'), 'https://www.pinterest.com/owner_unenrolled/');
  assert.equal(app.canTrackCreatorInline('sample_personal', personalPin, 'pin'), false);

  // Unscoped with 0 campaigns -> warning toast, ZERO POST /api/creators, ZERO /api/watchlist
  app._foldersLoadedOnce = true;
  app.folders = [];
  const toasts = [];
  app.showToast = (msg, kind) => toasts.push({ msg, kind });
  const zeroCampOk = await app.handleTrackCreatorClick('owner_unenrolled', { domain: 'acmehome.com' });
  assert.equal(zeroCampOk, false);
  assert.equal(app.trackCreatorPickerOpen, false);
  assert.equal(apiCalls.length, 0, '0 campaigns must NEVER send POST /api/creators or write to /api/watchlist');
  assert.ok(toasts.some((t) => t.kind === 'warning' && /campaign/i.test(t.msg)));

  // Unscoped with campaigns -> opens picker -> confirms campaign #19 -> reactively promotes ALL 6 surfaces!
  app.folders = [{ id: 12, name: 'Q1 Home' }, { id: 19, name: 'Q2 Decor' }];
  const openOk = await app.handleTrackCreatorClick('owner_unenrolled', { domain: 'acmehome.com' });
  assert.equal(openOk, true);
  assert.equal(app.trackCreatorPickerOpen, true);
  assert.equal(app.trackCreatorPickerHandle, 'owner_unenrolled');
  assert.equal(app.trackCreatorPickerFolderId, '12');

  app.trackCreatorPickerFolderId = '19';
  const enrolledOk = await app.confirmTrackCreatorPicker();
  assert.equal(enrolledOk, true);
  assert.equal(app.trackCreatorPickerOpen, false);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, '/api/creators');
  assert.deepEqual(apiCalls[0].body, { username: 'owner_unenrolled', folder_id: 19, is_active: true, add_to_watchlist: false });

  // Verify instant reactive promotion across ALL 6 surfaces without reload!
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.domains[0], 'owner'), '/creators/@owner_unenrolled');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.domains[0], 'sample'), '/creators/@owner_unenrolled');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.dossierData, 'owner'), '/creators/@owner_unenrolled');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.dossierData.accounts[0], 'account'), '/creators/@owner_unenrolled');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.dossierData.money_urls[0].pins[0], 'pin'), '/creators/@owner_unenrolled');
  assert.equal(app.getCreatorNavHref('owner_unenrolled', app.dossierData.keyword_monopoly[0].slots[0], 'pin'), '/creators/@owner_unenrolled');
  assert.equal(app.canTrackCreatorInline('owner_unenrolled', app.domains[0], 'owner'), false);

  // Scoped campaign context enrolls directly without opening picker
  app.selectedFolderId = '42';
  await app.handleTrackCreatorClick('direct_creator', { domain: 'acmehome.com' });
  assert.equal(app.trackCreatorPickerOpen, false);
  assert.equal(apiCalls.length, 2);
  assert.deepEqual(apiCalls[1].body, { username: 'direct_creator', folder_id: 42, is_active: true, add_to_watchlist: false });

  // Personal account cannot be added to Watchlist and dynamic markCreatorPersonal hides Dossier Watchlist strictly
  const domHtml = getDomainsPageHtml();
  assert.ok(domHtml.includes('<template x-if="!isCreatorPersonal(acc.username, acc, \'account\')">'), 'Dossier Creators tab must gate Watchlist strictly on !isCreatorPersonal');
  assert.equal(domHtml.includes('data-testid="domain-verified-owner"'), false, 'Pure 5-column leaderboard must retire 6th-column creator cells');
  assert.ok(domHtml.includes('<template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, \'owner\')">'), 'Dossier header must gate official owner Watchlist and Quick Peek 50 strictly on !isCreatorPersonal');
  app.watchlistCreators = new Set(['dynamic_pers']);
  const dynAcc = { username: 'dynamic_pers', is_personal_account: false, is_tracked_in_workspace: false };
  assert.equal(app.isCreatorPersonal('dynamic_pers', dynAcc, 'account'), false);
  app.markCreatorPersonal('dynamic_pers');
  assert.equal(app.isCreatorPersonal('dynamic_pers', dynAcc, 'account'), true, 'Dynamic markCreatorPersonal must hide creator Watchlist on Surface 4 even if watchlisted');
  app.markCreatorPersonal('sample_personal');
  await app.toggleWatchlistCreator('sample_personal');
  assert.equal(apiCalls.some((c) => c.url.startsWith('/api/watchlist')), false);

  // Dossier velocity nulls-last & sentinel sorting across pins, articles, and keywords (both velocity & gains_7d tiebreakers)
  assert.equal(app.compareVelocityDesc(0, null) < 0, true, 'Measured 0 velocity must sort ahead of null');
  assert.equal(app.compareVelocityDesc(0, -1) < 0, true, 'Measured 0 velocity must sort ahead of negative sentinel');
  app.dossierData = app.hydrateDossierPinRefs({
    summary: { is_organic_vault: false },
    ranked_pins: [
      { pin_id: 'p_null', saves: 100, velocity: null, gains_7d: 50 },
      { pin_id: 'p_sent', saves: 100, velocity: -1, gains_7d: 50 },
      { pin_id: 'p_zero', saves: 100, velocity: 0, gains_7d: 50 },
      { pin_id: 'p_pos', saves: 100, velocity: 8, gains_7d: 50 }
    ],
    money_urls: [
      { clean_slug: '/null-art', total_saves: 100, daily_velocity: null, gains_7d: 20, pin_ids: ['p_null'] },
      { clean_slug: '/zero-art', total_saves: 100, daily_velocity: 0, gains_7d: 20, pin_ids: ['p_zero'] }
    ],
    keyword_monopoly: [
      { keyword_id: 1, keyword_name: 'kw-null', total_saves: 100, daily_velocity: null, gains_7d: 10, slot_refs: [{ pin_id: 'p_null', rank_position: 3 }] },
      { keyword_id: 2, keyword_name: 'kw-zero', total_saves: 100, daily_velocity: 0, gains_7d: 10, slot_refs: [{ pin_id: 'p_zero', rank_position: 2 }] }
    ]
  });
  app.dossierSort = 'gains_7d';
  assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id).slice(0, 2), ['p_pos', 'p_zero']);
  assert.deepEqual(Array.from(app.filteredDossierArticles(), (a) => a.clean_slug), ['/zero-art', '/null-art']);
  assert.deepEqual(Array.from(app.filteredDossierKeywords(), (k) => k.keyword_name), ['kw-zero', 'kw-null']);
  assert.equal(app.dossierKeywordsPerPage, 10);
  app.dossierData = {
    summary: { is_organic_vault: false },
    keyword_monopoly: Array.from({ length: 14 }, (_, i) => ({ keyword_id: i + 1, keyword_name: `kw-${i + 1}`, total_saves: 1000 - i }))
  };
  assert.equal(app.paginatedDossierKeywords().length, 10);
  assert.equal(app.totalDossierKeywordsPages(), 2);
  app.nextDossierKeywordsPage();
  assert.equal(app.paginatedDossierKeywords().length, 4);
  app.setDossierKeywordsPageSize(25);
  assert.equal(app.paginatedDossierKeywords().length, 14);

  // Canonical %20-safe keyword links (preserving folder_id=42 context) & Cmd+Click preservation
  assert.equal(app.getKeywordHref('boho bedroom lamp'), '/keywords/boho-bedroom-lamp?folder_id=42');
  assert.equal(app.getKeywordHref('boho%20bedroom%20lamp'), '/keywords/boho-bedroom-lamp?folder_id=42');
  let openedDossier = 0;
  let prevented = 0;
  app.openDossier = () => { openedDossier++; };
  app.onOpenDossierLinkClick({ metaKey: true, button: 0, preventDefault: () => { prevented++; } }, 'acmehome.com');
  assert.equal(openedDossier, 0);
  assert.equal(prevented, 0);
  app.onOpenDossierLinkClick({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0, preventDefault: () => { prevented++; } }, 'acmehome.com');
  assert.equal(openedDossier, 1);
  assert.equal(prevented, 1);
}

export async function runPillar3B3VelocityFilterAndDualPathCsvTests() {
  const lbHtml = getDomainsPageHtml();

  // Free-form Min Saves & Min +/d numeric threshold inputs replace legacy preset dropdowns
  assert.equal(/x-model="savesFilter"/.test(lbHtml), false, 'Legacy savesFilter dropdown must be retired');
  assert.equal(/x-model="velocityFilter"/.test(lbHtml), false, 'Legacy velocityFilter dropdown must be retired');
  assert.ok(lbHtml.includes('x-model="minSaves"') && lbHtml.includes('placeholder="Min Saves"'), 'Must render free-form Min Saves numeric input');
  assert.ok(lbHtml.includes('x-model="minVelocity"') && lbHtml.includes('placeholder="Min +/d"'), 'Must render free-form Min +/d numeric input');

  // Filter state wiring, legacy URL compat, hasActiveFilters, Reset, and Dual-Path CSV Export
  const fetchedUrls = [];
  let resolveSlowExport = null;
  let slowMode = false;
  const rig = makeDomainsRig({
    search: '?saves_filter=vel_20&search=recipe',
    fetchImpl: async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (slowMode) {
        return new Promise((resolve) => {
          resolveSlowExport = () => resolve(makeJsonRes({
            success: true,
            total: 2,
            domains: [
              { domain: '=HYPERLINK("http://evil")', official_owner_username: '+admin', official_owner_verified: true, is_shared_host: false, ad_network: 'mediavine', previous_ad_network: 'ezoic', total_pins: 10, unique_urls: 5, pins_per_url: 2, active_serp_pins: 4, top3_pins: 1, top10_pins: 3, displaced_pins: 0, decay_rate_pct: 0, avg_rank: 4.2, visibility_score: 88, total_saves: 2500, daily_saves_velocity: 0, accounts_count: 1 },
              { domain: '-cmd.com', official_owner_username: '@evil', official_owner_verified: false, is_shared_host: false, ad_network: 'adsense', total_pins: 4, unique_urls: 2, pins_per_url: 2, active_serp_pins: 1, top3_pins: 0, top10_pins: 1, displaced_pins: 0, decay_rate_pct: 0, avg_rank: 9.0, visibility_score: 20, total_saves: 500, daily_saves_velocity: null, accounts_count: 1 }
            ]
          }));
        });
      }
      return makeJsonRes({ success: true, domains: [], overview: {}, total: 0 });
    }
  });
  const app = rig.appInstance;

  // Legacy URL param saves_filter=vel_20 transparently normalizes to minSaves='' + minVelocity='20'
  app.init();
  assert.equal(app.minSaves, '');
  assert.equal(app.minVelocity, '20');
  assert.equal(app.hasActiveFilters(), true);
  assert.ok(fetchedUrls.some((u) => u.includes('/api/domains?') && u.includes('min_velocity=20') && !u.includes('saves_filter=vel_20')));

  app.resetFilters();
  assert.equal(app.minVelocity, '');
  assert.equal(app.minSaves, '');
  assert.equal(app.velocityFilter, 'all');
  assert.equal(app.savesFilter, 'all');
  assert.equal(app.hasActiveFilters(), false);

  app.minVelocity = '50';
  assert.equal(app.hasActiveFilters(), true);
  app.minVelocity = '';

  // Dual-Path CSV Export — Path 1: Synchronous same-tick in-memory fast-path (0 fetch, 0 await)
  const beforeSyncFetchCount = fetchedUrls.length;
  app.currentPage = 1;
  app.totalDomains = 0; // isolated harness / all rows in memory
  app.domains = [
    { domain: '=evil.com', official_owner_username: '@boss', official_owner_verified: true, is_shared_host: false, ad_network: 'raptive', ad_manager_domain: '+mgr.com', previous_ad_network: 'mediavine', age_years: 1.5, age_days: 548, domain_created_at: '2025-01-01', total_pins: 20, unique_urls: 5, pins_per_url: 4, active_serp_pins: 10, top3_pins: 3, top10_pins: 7, displaced_pins: 1, decay_rate_pct: 9.1, avg_rank: 5.5, visibility_score: 120, total_saves: 9000, daily_saves_velocity: null, accounts_count: 2 },
    { domain: '\tmeasured-zero.com', official_owner_username: null, official_owner_verified: false, is_shared_host: false, ad_network: 'adsense', total_pins: 5, unique_urls: 5, pins_per_url: 1, active_serp_pins: 2, top3_pins: 0, top10_pins: 1, displaced_pins: 0, decay_rate_pct: 0, avg_rank: 12, visibility_score: 15, total_saves: 600, daily_saves_velocity: 0, accounts_count: 1 },
    { domain: 'uploaded by user', total_pins: 12, unique_urls: 0, pins_per_url: null, active_serp_pins: 6, top3_pins: 2, top10_pins: 5, displaced_pins: 0, decay_rate_pct: 0, avg_rank: 6, visibility_score: 40, total_saves: 1500, daily_saves_velocity: 12.5, accounts_count: 4 }
  ];
  const syncCsv = app.downloadDomainsCsv();
  assert.equal(typeof syncCsv, 'string', 'Fast-path CSV export must complete synchronously on the same tick');
  assert.equal(fetchedUrls.length, beforeSyncFetchCount, 'Fast-path CSV export must make 0 network requests');

  const lines = syncCsv.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0].includes('catalog_only_pins'), false);
  assert.equal(lines[0].includes('arbitrage_score'), false);
  assert.equal(lines[0].includes('monthly_reach'), false);
  assert.ok(lines[0].includes('"official_owner_username"') && lines[0].includes('"daily_saves_velocity"') && lines[0].includes('"is_shared_host"'));
  // Formula-injection protection on leading =, +, \t
  assert.ok(lines[1].startsWith('"\'=evil.com"'), 'Leading = must be neutralized with single quote');
  assert.ok(lines[1].includes('"\'+mgr.com"'), 'Leading + must be neutralized with single quote');
  assert.ok(lines[2].startsWith('"\'\tmeasured-zero.com"'), 'Leading tab must be neutralized with single quote');
  // Null velocity -> "" vs measured 0 -> "0" vs positive -> "12.5"
  const hdrs = lines[0].split(',').map((h) => h.replace(/^"|"$/g, ''));
  const velIdx = hdrs.indexOf('daily_saves_velocity');
  assert.equal(lines[1].split(',')[velIdx], '""', 'Unmeasured null velocity must export as empty string ""');
  assert.equal(lines[2].split(',')[velIdx], '"0"', 'Measured 0 velocity must export as "0"');
  assert.equal(lines[3].split(',')[velIdx], '"12.5"', 'Positive velocity must export numerically');

  // Dual-Path CSV Export — Path 2: Async full-dataset fetch up to 10,000 rows + duplicate-click guard
  app.searchQuery = 'keto';
  app.domainTypeFilter = 'external';
  app.selectedFolderId = '7';
  app.selectedAdNetwork = 'mediavine';
  app.ageFilter = 'le_2';
  app.rankFilter = 'top10';
  app.minSaves = '1000';
  app.minVelocity = '100';
  app.sizeFilter = 'mult_ge_3';
  app.logicMode = 'or';
  app.sortBy = 'velocity';
  app.currentPage = 2;
  app.totalDomains = 500;
  slowMode = true;

  const fetchStart = fetchedUrls.length;
  const p1 = app.downloadDomainsCsv();
  assert.equal(app.exportingCsv, true, 'Async export must set exportingCsv=true immediately');
  app.downloadDomainsCsv(); // Duplicate concurrent click must be ignored
  assert.equal(fetchedUrls.length, fetchStart + 1, 'Duplicate concurrent CSV click must be guarded');

  const exportUrl = fetchedUrls[fetchStart];
  for (const expectedParam of [
    'page=1', 'limit=10000', 'search=keto', 'domain_type=external', 'folder_id=7',
    'ad_network=mediavine', 'age_filter=le_2', 'rank_filter=top10',
    'min_saves=1000', 'min_velocity=100', 'size_filter=mult_ge_3',
    'logic_mode=or', 'sort=velocity'
  ]) {
    assert.ok(exportUrl.includes(expectedParam), `Async CSV export URL must forward ${expectedParam} (got: ${exportUrl})`);
  }

  resolveSlowExport();
  const asyncCsv = await p1;
  assert.equal(app.exportingCsv, false);
  assert.equal(typeof asyncCsv, 'string');
  assert.ok(asyncCsv.includes('"\'=HYPERLINK(""http://evil"")"'), 'Async CSV must sanitize leading = and double quotes');
  assert.ok(asyncCsv.includes('"\'-cmd.com"'), 'Async CSV must sanitize leading -');
  assert.ok(asyncCsv.includes('"\'+admin"'), 'Async CSV must sanitize leading +');
}
