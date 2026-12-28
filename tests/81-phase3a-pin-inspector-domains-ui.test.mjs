/**
 * tests/81-phase3a-pin-inspector-domains-ui.test.mjs
 *
 * WT-5 Phase 3A Behavioral & SSR Verification Suite (< 480 LOC, 0 node:fs):
 * 1. Strict /pin/:id < 175 KiB SSR byte budget, /domains < 240 KiB, /keywords < 245 KiB & Alpine AST bindings
 * 2. Pin Inspector Dual Attribution (`Saved by` vs `Official Domain Owner · Claimed`), `Personal Account` badge,
 *    dynamic Quick Peek 50 personal-account detection, zero-404 link gating & `{ pinId, domain }` context forwarding
 * 3. Pin Preview Drawers (`pin-dossier-drawer.mjs` & `keywords-drawers.mjs`) dual attribution & shared-host guard
 * 4. Domain Intelligence Leaderboard & Studio verified official owner vs shared-host honesty & Quick Peek 50
 * 5. 100% user-facing `"Pidgets"` jargon purge across all owned Pin Inspector, Drawer & Domains UIs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getKeywordDrawersAndModalsHtml } from '../src/ui/keywords-drawers.mjs';
import { renderPinDossierAttribution } from '../src/ui/pin-dossier-drawer.mjs';
import { renderCreatorAttributionCard } from '../src/ui/shared/ssr-primitives.mjs';
import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../src/domain/verified-domain-ownership.mjs';
import {
  assertRigAlpineBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const plain = (val) => JSON.parse(JSON.stringify(val));

const makeRig = (studio, factoryExpr, pathname, { search = '', fetchImpl = null } = {}) => instantiateStudioWithShell({
  shellCode: PAE_SHELL_TEXT,
  cmdCode: getClientJsAsset('command-palette').code,
  studioCode: getClientJsAsset(studio).code,
  factoryExpr,
  pathname,
  search,
  ...(fetchImpl ? { fetchImpl } : {})
});

describe('81.1 — Strict SSR Byte Budgets (< 175 KiB /pin/:id), Hygiene & Alpine AST Bindings', () => {
  it('enforces < 175 KiB /pin/:id, < 240 KiB /domains, < 245 KiB /keywords, V5 hygiene, and zero Alpine binding errors', () => {
    const pinHtml = getPinDetailPageHtml('900000001234');
    const pinBytes = Buffer.byteLength(pinHtml, 'utf8');
    assert.ok(pinBytes < 175 * 1024, `/pin/:id SSR HTML (${(pinBytes / 1024).toFixed(2)} KiB) must stay strictly < 175 KiB`);
    assert.ok(pinBytes <= 172000, `/pin/:id bare SSR HTML (${pinBytes} B) must keep >= 7 KiB headroom for 35-campaign bootstrap + shared modal`);

    const domHtml = getDomainsPageHtml();
    const domDossierHtml = getDomainsPageHtml('sallysbakingaddiction.com');
    const domBytes = Buffer.byteLength(domHtml, 'utf8');
    assert.ok(domBytes < 240 * 1024, `/domains SSR HTML (${(domBytes / 1024).toFixed(2)} KiB) must stay strictly < 240 KiB`);

    const kwGlobalBytes = Buffer.byteLength(getKeywordsPageHtml(''), 'utf8');
    const kwHtml = getKeywordsPageHtml('', '12', { id: 12, name: 'Dinner Q4' });
    const kwBytes = Buffer.byteLength(kwHtml, 'utf8');
    assert.ok(kwGlobalBytes <= 228176, `/keywords global SSR HTML (${kwGlobalBytes} B) must satisfy tests/73 <= 228,176 B cap`);
    assert.ok(kwBytes <= 244196, `/campaigns/12/keywords SSR HTML (${kwBytes} B) must satisfy tests/73 <= 244,196 B cap`);
    assert.ok(kwBytes + 3584 < 250880, `/campaigns/12/keywords SSR HTML + 3.5 KiB bootstrap (${kwBytes + 3584} B) must stay < 245 KiB`);

    assertPhase4BV5HtmlHygiene([
      ['pin-details', pinHtml],
      ['domains', domHtml],
      ['domains-dossier', domDossierHtml],
      ['keywords', kwHtml]
    ]);

    const pinRig = makeRig('pin-details', "pinDetailApp('900000001234')", '/pin/900000001234');
    assertRigAlpineBindings(pinRig, pinHtml, 'phase3a-pin-details');

    const domRig = makeRig('domains', 'domainsApp()', '/domains');
    assertRigAlpineBindings(domRig, domHtml, 'phase3a-domains-leaderboard');
    assertRigAlpineBindings(domRig, domDossierHtml, 'phase3a-domains-dossier');

    const kwRig = makeRig('keywords', 'keywordStudio()', '/campaigns/1/keywords');
    assertRigAlpineBindings(kwRig, kwHtml, 'phase3a-keywords-drawers');
  });
});

describe('81.2 — Pin Inspector Dual Attribution, Personal Account Badge & Day-0 Quick Peek 50 Context', () => {
  it('separates Saved by vs Official Domain Owner · Claimed, guards personal handles against dead /creators/@ links, and forwards { pinId, domain }', async () => {
    const html = getPinDetailPageHtml('900000001234');
    assert.ok(html.includes('Saved by'), 'Pin Inspector must explicitly label Saved by attribution');
    assert.ok(html.includes('Official Domain Owner · Claimed'), 'Pin Inspector must render Official Domain Owner · Claimed badge');
    assert.ok(html.includes('Personal Account'), 'Pin Inspector must render Personal Account badge');
    assert.ok(html.includes('data-testid="official-domain-owner-card"'));
    assert.ok(html.includes('data-testid="personal-account-badge"'));
    assert.ok(html.includes('openCreatorVisualFeed(getSavedByUsername(), { pinId: pinId, domain: getPinDomain() })'));
    assert.ok(html.includes('openCreatorVisualFeed(getOfficialDomainOwner().username, { pinId: pinId, domain: getPinDomain() })'));
    assert.ok(html.includes('canOpenCreatorStudioFor(getSavedByUsername())'), 'Creator Studio link must be gated on non-personal status');
    assert.ok(html.includes('canOpenCreatorStudioFor(getOfficialDomainOwner().username)'));

    const rig = makeRig('pin-details', "pinDetailApp('900000001234')", '/pin/900000001234');
    const vmApp = rig.appInstance;

    // A. Full WT-3 backend payload: personal curator saves pin from claimed independent domain
    vmApp._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: {
        title: 'Best Chewy Brownies',
        pinner_username: 'sarah_saves_123',
        destination_url: 'https://sallysbakingaddiction.com/chewy-brownies/'
      },
      creator_summary: {
        username: 'sarah_saves_123',
        display_name: 'Sarah Curates',
        saved_by_username: 'sarah_saves_123',
        saved_by_is_personal: true,
        saved_by_is_tracked: false,
        origin_creator_username: null,
        official_domain_owner: {
          username: 'sallysbaking',
          full_name: "Sally's Baking Recipes",
          follower_count: 850000,
          is_verified_merchant: true,
          is_tracked_in_workspace: false,
          is_personal_account: false
        },
        has_distinct_official_domain_owner: true,
        is_owned: false
      },
      domain_summary: {
        is_linkless: false,
        clean_domain: 'sallysbakingaddiction.com',
        is_shared_host: false,
        has_domain_dossier: true
      }
    });

    assert.equal(vmApp.getSavedByUsername(), 'sarah_saves_123');
    assert.equal(vmApp.isSavedByPersonalAccount(), true);
    assert.equal(vmApp.isSavedByTracked(), false);
    assert.equal(vmApp.canOpenCreatorStudioFor('sarah_saves_123'), false, 'Personal saver must NOT receive internal /creators/@ link');
    assert.equal(vmApp.isPinDomainSharedHost(), false);
    assert.equal(vmApp.hasDistinctOfficialDomainOwner(), true);
    assert.deepEqual(plain(vmApp.getOfficialDomainOwner()), {
      username: 'sallysbaking',
      full_name: "Sally's Baking Recipes",
      follower_count: 850000,
      is_verified_merchant: true,
      is_tracked_in_workspace: false,
      is_personal_account: false
    });
    assert.equal(vmApp.canOpenCreatorStudioFor('sallysbaking'), false, 'Unenrolled business official owner must route to external Pinterest until tracked in workspace');
    vmApp.markHandleEnrolled('sallysbaking');
    assert.equal(vmApp.canOpenCreatorStudioFor('sallysbaking'), true, 'Enrolled business official owner must unlock internal Creator Studio link');

    // B. Graceful fallback to raw pin.metadata.domain_official_user on independent domain
    vmApp._applyDossierData({
      success: true,
      pin_id: '900000001235',
      creative: {
        pinner_username: 'curator_jane',
        destination_url: 'https://artisanbread.example/sourdough',
        metadata: {
          domain_official_user: {
            username: 'artisan_official',
            full_name: 'Artisan Bread Co',
            follower_count: 14200,
            is_verified_merchant: true
          }
        }
      },
      creator_summary: { username: 'curator_jane', is_owned: false },
      domain_summary: { is_linkless: false, clean_domain: 'artisanbread.example' }
    });
    assert.equal(vmApp.getSavedByUsername(), 'curator_jane');
    assert.equal(vmApp.hasDistinctOfficialDomainOwner(), true);
    assert.equal(vmApp.getOfficialDomainOwner().username, 'artisan_official');

    // C. Same creator saved their own claimed domain pin -> no redundant distinct-owner card
    vmApp._applyDossierData({
      success: true,
      pin_id: '900000001236',
      creative: { pinner_username: 'artisan_official' },
      creator_summary: {
        saved_by_username: 'artisan_official',
        saved_by_is_personal: false,
        saved_by_is_tracked: true,
        is_owned: true,
        official_domain_owner: { username: 'artisan_official', full_name: 'Artisan Bread Co', is_verified_merchant: true }
      },
      domain_summary: { is_linkless: false, clean_domain: 'artisanbread.example', is_shared_host: false }
    });
    assert.equal(vmApp.getOfficialDomainOwner().username, 'artisan_official');
    assert.equal(vmApp.hasDistinctOfficialDomainOwner(), false);
    assert.equal(vmApp.isSavedByTracked(), true);

    // D. Shared multi-tenant host honesty (blocks false official owner claims even if raw metadata sets one)
    for (const sharedDom of ['amazon.com', 'www.amazon.co.uk', 'etsy.com', 'shop.myshopify.com', 'linktr.ee']) {
      vmApp._applyDossierData({
        success: true,
        pin_id: '900000001237',
        creative: {
          pinner_username: 'affiliate_saver',
          metadata: { domain_official_user: { username: 'amazon', full_name: 'Amazon', is_verified_merchant: true } }
        },
        creator_summary: {
          saved_by_username: 'affiliate_saver',
          official_domain_owner: { username: 'amazon', full_name: 'Amazon' }
        },
        domain_summary: { is_linkless: false, clean_domain: sharedDom }
      });
      assert.equal(vmApp.isPinDomainSharedHost(), true, `${sharedDom} must be classified as a shared multi-tenant host`);
      assert.equal(vmApp.getOfficialDomainOwner(), null, `${sharedDom} must NEVER surface a single official domain owner`);
      assert.equal(vmApp.hasDistinctOfficialDomainOwner(), false);
    }

    // E. Dynamic Personal Account detection from Quick Peek 50 visualFeedUser payload
    vmApp._applyDossierData({
      success: true,
      pin_id: '900000001238',
      creative: { pinner_username: 'dynamic_personal_user' },
      creator_summary: { saved_by_username: 'dynamic_personal_user', saved_by_is_personal: false, is_owned: false },
      domain_summary: { is_linkless: true }
    });
    assert.equal(vmApp.isSavedByPersonalAccount(), false);
    assert.equal(vmApp.canOpenCreatorStudioFor('dynamic_personal_user'), false, 'Unenrolled business saver must NOT receive internal /creators/@ link');
    vmApp.markHandleEnrolled('dynamic_personal_user');
    assert.equal(vmApp.canOpenCreatorStudioFor('dynamic_personal_user'), true, 'Enrolled business saver unlocks internal /creators/@ link');

    vmApp.visualFeedUsername = 'dynamic_personal_user';
    vmApp.visualFeedUser = { username: 'dynamic_personal_user', is_personal_account: true };
    vmApp._syncPersonalAccountFromVisualFeed(vmApp.visualFeedUser);
    assert.equal(vmApp.isSavedByPersonalAccount(), true, 'Quick Peek 50 personal-account response must dynamically flip badge');
    assert.equal(vmApp.canOpenCreatorStudioFor('dynamic_personal_user'), false, 'Dynamic personal detection must immediately suppress /creators/@ link');

    // F. ?quick_peek=<handle> URL handoff auto-forwards { pinId, domain } to openCreatorVisualFeed
    const qpCalls = [];
    const qpRig = makeRig('pin-details', "pinDetailApp('900000001239')", '/pin/900000001239', {
      search: '?quick_peek=sallysbaking',
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        pin_id: '900000001239',
        creative: { title: 'Fudge Cake', pinner_username: 'curator_x' },
        domain_summary: { is_linkless: false, clean_domain: 'sallysbakingaddiction.com' },
        creator_summary: { saved_by_username: 'curator_x' }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    qpRig.appInstance.openCreatorVisualFeed = (handle, opts) => { qpCalls.push({ handle, opts }); };
    await qpRig.appInstance.init();
    assert.deepEqual(plain(qpCalls), [{ handle: 'sallysbaking', opts: { pinId: '900000001239', domain: 'sallysbakingaddiction.com' } }]);
  });
});

describe('81.3 — Pin Preview Drawers (pin-dossier-drawer.mjs & keywords-drawers.mjs) & [D5] Attribution', () => {
  it('delegates drawer attribution to window.PAE.pinDossierAttribution (0 _isSh), suppresses duplicate @handle, and forwards Quick Peek 50 context', () => {
    const attrHtml = renderPinDossierAttribution();
    const drawersHtml = getKeywordDrawersAndModalsHtml();

    assert.equal(/\b_isSh\b/.test(attrHtml), false, 'pin-dossier-drawer must remove inline _isSh script');
    assert.equal(/\b_isSh\b/.test(drawersHtml), false, 'keywords-drawers must contain 0 inline _isSh script');
    assert.ok(attrHtml.includes('window.PAE.pinDossierAttribution('), 'Drawer must delegate to window.PAE.pinDossierAttribution');

    for (const snippet of [
      'Saved by',
      'Official Domain Owner · Claimed',
      'Personal Account',
      'Quick Peek 50',
      'openCreatorVisualFeed(a.sv,{pinId:a.id,domain:a.dm})',
      'openCreatorVisualFeed(a.ow.username,{pinId:a.id,domain:a.dm})',
      'data-testid="drawer-personal-account-badge"',
      'data-testid="drawer-official-domain-owner"'
    ]) {
      assert.ok(attrHtml.includes(snippet), `renderPinDossierAttribution must include ${snippet}`);
      assert.ok(drawersHtml.includes(snippet), `keywords-drawers.mjs must include ${snippet}`);
    }

    const shellWin = { window: null };
    shellWin.window = shellWin;
    shellWin.globalThis = shellWin;
    vm.runInNewContext(PAE_SHELL_TEXT, shellWin);

    const personalCuratorAttr = shellWin.PAE.pinDossierAttribution(
      {
        pin_id: '777001',
        creator_summary: {
          saved_by_username: 'personal_saver',
          saved_by_is_personal: true,
          official_domain_owner: { username: 'claimed_brand', full_name: 'Claimed Brand', is_personal_account: false }
        },
        domain_summary: { is_linkless: false, clean_domain: 'claimedbrand.com', is_shared_host: false }
      },
      { pin_id: '777001', domain: 'claimedbrand.com' }
    );
    assert.equal(personalCuratorAttr.sv, 'personal_saver');
    assert.equal(personalCuratorAttr.ps, true);
    assert.equal(personalCuratorAttr.ho, true);
    assert.equal(personalCuratorAttr.ow.username, 'claimed_brand');
    assert.equal(personalCuratorAttr.id, '777001');
    assert.equal(personalCuratorAttr.dm, 'claimedbrand.com');

    // Raw pin fallback on independent domain vs shared multi-tenant host
    const rawFallbackAttr = shellWin.PAE.pinDossierAttribution(null, {
      pin_id: '777002',
      pinner_username: 'pin_saver',
      clean_domain: 'indieblog.org',
      metadata: { domain_official_user: { username: 'indie_owner', full_name: 'Indie Owner' } }
    });
    assert.equal(rawFallbackAttr.ho, true);
    assert.equal(rawFallbackAttr.ow.username, 'indie_owner');

    for (const sharedHost of [...SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY, 'www.amazon.co.uk', 'shop.myshopify.com']) {
      const sharedAttr = shellWin.PAE.pinDossierAttribution(null, {
        pin_id: '777003',
        pinner_username: 'affiliate_cur',
        clean_domain: sharedHost,
        metadata: { domain_official_user: { username: 'corp_owner', full_name: 'Corp' } }
      });
      assert.equal(sharedAttr.ow, null, `Drawer must suppress official_domain_owner on shared host ${sharedHost}`);
      assert.equal(sharedAttr.ho, false);
    }
    for (const indepHost of ['sallysbakingaddiction.com', 'notetsy.com', 'etsy.com.evil.org']) {
      assert.equal(shellWin.PAE.isSharedMultiTenantHost(indepHost, null), false, `Drawer must not misclassify independent domain ${indepHost} as shared host`);
    }

    // Verify Quick Peek 50 click handler calls openCreatorVisualFeed(handle, { pinId, domain }) when available
    const calls = [];
    const clickMatch = attrHtml.match(/@click="(typeof openCreatorVisualFeed[^"]+)"/);
    assert.ok(clickMatch, 'Drawer must wire guarded openCreatorVisualFeed click handler');
    vm.runInNewContext(clickMatch[1], {
      a: personalCuratorAttr,
      openCreatorVisualFeed: (u, opts) => calls.push({ u, opts }),
      window: { location: { href: '' } }
    });
    assert.deepEqual(plain(calls), [{ u: 'personal_saver', opts: { pinId: '777001', domain: 'claimedbrand.com' } }]);

    // [D5] renderCreatorAttributionCard suppresses duplicate @handle when displayName === handle (case-insensitive)
    const cardHtml = renderCreatorAttributionCard({ displayNameExpr: 'dn', handleExpr: 'hd' });
    const xIfMatch = cardHtml.match(/<template x-if="([^"]+)"><span class="font-mono pae-muted"/);
    assert.ok(xIfMatch, 'renderCreatorAttributionCard must guard secondary @handle span');
    const evalShowHandle = (dn, hd) => vm.runInNewContext(`(${xIfMatch[1].replace(/&amp;/g, '&').replace(/&gt;/g, '>')})`, { dn, hd });
    assert.equal(evalShowHandle('@artisan_baker', 'artisan_baker'), false);
    assert.equal(evalShowHandle('  Artisan_Baker ', '@artisan_baker'), false);
    assert.equal(evalShowHandle('Artisan Baker', 'artisan_baker'), true);
    assert.equal(evalShowHandle('', 'artisan_baker'), true);
  });
});

describe('81.4 — Domain Intelligence UI Verified Official Owner, Shared-Host Honesty & Quick Peek 50', () => {
  it('displays Claimed / Verified Owner with Quick Peek 50 ({ domain }) on independent domains and suppresses false claims on shared hosts', () => {
    const domHtml = getDomainsPageHtml();
    assert.ok(domHtml.includes('isVisualFeedModalOpen'), 'Domains page must mount shared Creator Quick Peek 50 visual feed modal');
    assert.ok(domHtml.includes('data-testid="dossier-verified-owner"'));
    assert.ok(domHtml.includes('data-testid="dossier-shared-host-badge"'));
    assert.ok(domHtml.includes('openCreatorVisualFeed(getVerifiedOfficialOwner(dossierData).username, { domain: dossierDomain })'));
    assert.ok(domHtml.includes('openCreatorVisualFeed(acc.username, { domain: dossierDomain })'));
    assert.ok(
      domHtml.includes('<template x-if="!isCreatorPersonal(acc.username, acc, \'account\')">'),
      'Domain Studio Creators tab must gate + Watchlist button strictly on non-personal accounts'
    );

    const rig = makeRig('domains', 'domainsApp()', '/domains');
    const app = rig.appInstance;
    assert.equal(typeof app.openCreatorVisualFeed, 'function', 'domainsApp must mix in createVisualFeedMixin');

    // Verified independent domain
    const verifiedRow = {
      domain: 'sallysbakingaddiction.com',
      official_owner_username: 'sallysbaking',
      official_owner_full_name: "Sally's Baking",
      official_owner_verified: true,
      official_owner_source: 'pin_official_user',
      is_shared_host: false,
      sample_accounts: ['sallysbaking', 'curator_one', 'curator_two']
    };
    assert.equal(app.isSharedHostDomain(verifiedRow), false);
    assert.equal(app.hasVerifiedOfficialOwner(verifiedRow), true);
    assert.deepEqual(plain(app.getVerifiedOfficialOwner(verifiedRow)), {
      username: 'sallysbaking',
      full_name: "Sally's Baking",
      source: 'pin_official_user',
      is_personal_account: false
    });
    assert.equal(app.getLeaderboardSampleAccounts, undefined);
    assert.equal(app.getRemainingSampleAccountsCount, undefined);

    app.dossierDomain = 'sallysbakingaddiction.com';
    app.dossierData = { domain: 'sallysbakingaddiction.com', ...verifiedRow };
    assert.equal(app.isDossierAccountVerifiedOwner({ username: 'sallysbaking' }), true);
    assert.equal(app.getDossierAccountRoleLabel({ username: 'sallysbaking', role: 'PRIMARY_BRAND' }), 'Verified Owner · Claimed');
    assert.equal(app.getDossierAccountRoleLabel({ username: 'curator_one', role: 'SATELLITE_CREATOR' }), 'Contributing Creator');

    // Unverified domain must NOT claim verified owner
    const unverifiedRow = {
      domain: 'unverifiedsite.com',
      official_owner_username: 'maybe_owner',
      official_owner_verified: false,
      official_owner_source: 'unverified',
      is_shared_host: false
    };
    assert.equal(app.hasVerifiedOfficialOwner(unverifiedRow), false);
    assert.equal(app.getVerifiedOfficialOwner(unverifiedRow), null);

    // Shared multi-tenant hosts MUST NEVER claim a single verified owner or Primary Brand
    for (const host of ['amazon.com', 'etsy.com', 'linktr.ee', 'shop.myshopify.com', 'amazon.de']) {
      const hostileSharedRow = {
        domain: host,
        official_owner_username: 'brand_claim',
        official_owner_verified: true,
        official_owner_source: 'shared_host_rejected',
        is_shared_host: host === 'amazon.com'
      };
      assert.equal(app.isSharedHostDomain(hostileSharedRow), true, `${host} must be detected as shared host`);
      assert.equal(app.hasVerifiedOfficialOwner(hostileSharedRow), false, `${host} must NEVER display verified official owner`);
      assert.equal(app.getVerifiedOfficialOwner(hostileSharedRow), null);
      app.dossierDomain = host;
      app.dossierData = hostileSharedRow;
      assert.equal(app.getDossierAccountRoleLabel({ username: 'brand_claim', role: 'PRIMARY_BRAND' }), 'Contributing Creator');
    }
  });
});

describe('81.5 — 100% "Pidgets" Jargon Purge Across Owned UIs', () => {
  it('eliminates all user-facing "Pidgets" strings from Pin Inspector, Pin Drawers, and Domains UI', () => {
    const pinHtml = getPinDetailPageHtml('900000001234');
    const pinJs = getClientJsAsset('pin-details').code;
    const domHtml = getDomainsPageHtml();
    const domJs = getClientJsAsset('domains').code;
    const drawersHtml = getKeywordDrawersAndModalsHtml();

    assert.ok(pinHtml.includes(":title=\"dossier?.creative?.is_deleted ? 'Pin removed on Pinterest (404)' : 'Sync live metrics, annotations, and article saves in parallel'\""), 'Left rail must use clean unified Sync Live Pin title with 404 tooltip');
    assert.equal(pinHtml.includes('Hydrate Metrics'), false, 'Pin Details UI must remove retired Hydrate Metrics button');
    assert.equal(pinHtml.includes('title="Hydrate visible related pins"'), false, 'Retired Hydrate visible related pins button must be removed');
    const purgeApp = makeRig('pin-details', "pinDetailApp('900000001234')", '/pin/900000001234').appInstance;
    assert.equal(purgeApp.triggerRefreshRepins, undefined, 'Legacy triggerRefreshRepins must be purged');
    assert.equal(purgeApp.triggerPidgetsRepinSync, undefined, 'Legacy triggerPidgetsRepinSync must be purged');
    assert.equal(purgeApp.isSyncingRepins, undefined, 'Legacy write-never isSyncingRepins must be purged');
    assert.equal(purgeApp.hydrateRelatedPins, undefined, 'Retired VPS related-pins hydrator must be purged from pinDetailApp');

    for (const [label, text] of [
      ['pin-details HTML', pinHtml],
      ['pin-details client JS', pinJs],
      ['domains HTML', domHtml],
      ['domains client JS', domJs],
      ['keywords-drawers HTML', drawersHtml]
    ]) {
      assert.equal(/\bPidgets\b/.test(text), false, `${label} must contain 0 standalone "Pidgets" jargon strings`);
      assert.equal(/via\s+pidgets|zero-cookie\s+pidgets|pidgets\s+rate\s+limit/i.test(text), false, `${label} must contain 0 Pidgets user-facing copy`);
    }
  });
});
