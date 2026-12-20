/**
 * tests/35-v6-foundation-title-and-handles.test.mjs
 *
 * Pure behavioral unit suite for PAE V6 Session 2 Phase S2-A Foundation (< 450 LOC, 0 node:fs):
 * 1. L0 Creator Handle Hygiene (`normalizers.mjs` <-> migration `004` 1:1 parity)
 * 2. L0 Pin Title Engine (`pin-title-engine.mjs`, `pin-intelligence*.mjs`)
 * 3. Layer-3 Seed Ownership SSOT, Workspace Lifecycle & Settings (`seed-ownership-sql.mjs`, etc.)
 * 4. PAE Shell Safe Lucide MutationObserver, Studio Base Delegates & Visual Feed Mixin
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createMockSql, loadMigrationBytes } from './helpers/mock-harness.mjs';
import {
  INVALID_CREATOR_HANDLE_PREFIXES,
  SQL_BLOCKED_CREATOR_HANDLES,
  RESERVED_PINTEREST_PATHS,
  RESERVED_PINTEREST_HANDLES,
  LINKLESS_DOMAIN_SENTINEL,
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../src/domain/normalizers.mjs';
import {
  isAiVisionCaptionTitle,
  cleanPinTitleCandidate,
  extractAuthenticPinTitle
} from '../src/domain/pin-title-engine.mjs';
import { resolveCanonicalPinTitle } from '../src/domain/pin-intelligence-titles.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import {
  workspaceOwnsCrawledGraphSeedSql,
  workspaceCrawledGraphCandidateLinksSql,
  workspaceCrawledGraphCandidatePinIdsSql,
  otherWorkspaceCrawledGraphCandidateLinksSql,
  clusterSeedHasAnyOwnerSql
} from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { pinVisibleLinksSql, queryWorkspaceOwnedPinIds } from '../src/modules/workspaces/ownership-sql.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { deleteWorkspaceWithOrphanReap } from '../src/modules/workspaces/entity-lifecycle.mjs';
import { DEFAULT_WORKSPACE_SETTINGS, normalizeWatchlistPinsRelatedLimit } from '../src/modules/workspaces/settings-helpers.mjs';
import { fetchDueWatchlistPinSeeds } from '../scripts/lib/cluster-intel-staging.mjs';
import { getWorkspaceSettings, updateWorkspaceSettings } from '../src/modules/workspaces/settings-store.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';

describe('35. V6 Foundation — L0 Creator Handle Hygiene & 001 Schema Parity', () => {
  it('matches SQL_BLOCKED_CREATOR_HANDLES 1:1 with 001 chk_cp_valid_creator_handle and blocks bad handles', async () => {
    assert.deepEqual([...INVALID_CREATOR_HANDLE_PREFIXES], ['preview_', '__system_']);
    const mig001Sql = (await loadMigrationBytes('001_clean_schema.sql')).toString('utf8');
    const chkMatch = mig001Sql.match(/CONSTRAINT chk_cp_valid_creator_handle CHECK[\s\S]*?NOT IN \(([\s\S]*?)\)\s*\)/);
    assert.ok(chkMatch, '001 must define chk_cp_valid_creator_handle NOT IN list');
    const sqlList = [...chkMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual([...SQL_BLOCKED_CREATOR_HANDLES], sqlList, 'SQL_BLOCKED_CREATOR_HANDLES must match 001 1:1');

    for (const h of SQL_BLOCKED_CREATOR_HANDLES) assert.equal(RESERVED_PINTEREST_HANDLES.has(h), true);
    for (const p of RESERVED_PINTEREST_PATHS) assert.equal(RESERVED_PINTEREST_HANDLES.has(p), true);

    assert.equal(isValidCreatorHandle('@athleticlift'), true);
    assert.equal(isValidCreatorHandle('  MakeOurRecipe '), true);
    assert.equal(isValidCreatorHandle('a.b_c-1'), true);
    for (const bad of [
      '', ' ', 'a', 'a'.repeat(51), '_leading', 'bad handle', 'foo/bar', 'foo?x=1', 'foo#hash', 'foo@bar',
      'preview_sortra_com', '@preview_hefdon_com', '__system_bot', 'pinterest', 'community_curator',
      'anonymous', 'uploaded', 'pin', 'explore', 'newborn', { toString: 1 }
    ]) {
      assert.equal(isValidCreatorHandle(bad), false, `Expected isValidCreatorHandle(${JSON.stringify(bad)}) === false`);
    }

    assert.equal(normalizePinterestUsername('https://www.pinterest.com/AthleticLift/workouts/'), 'athleticlift');
    assert.equal(normalizePinterestUsername('  @KitchenettNook/ '), 'kitchenettnook');
    assert.equal(normalizePinterestUsername('preview_sortra_com'), '');
    assert.equal(normalizePinterestUsername('__system_internal'), '');
    assert.equal(normalizePinterestUsername('https://www.pinterest.com/pin/123456/'), '');
    assert.equal(normalizePinterestUsername('https://evil.example/athleticlift'), '');
  });
});

describe('35. V6 Foundation — L0 Pin Title Engine & Slim Metadata Preservation', () => {
  it('preserves stylized Unicode byte-for-byte (#1094937728191237429), exposes LINKLESS_DOMAIN_SENTINEL, and heals dot/OCR (#916552961641395436)', () => {
    assert.equal(LINKLESS_DOMAIN_SENTINEL, 'uploaded by user');
    const unicodeTitle = '𝙇𝙖𝙫𝙚𝙣𝙙𝙚𝙧 𝙃𝙤𝙣𝙚𝙮 𝙎𝙖𝙣𝙙𝙬𝙞𝙘𝙝';
    assert.equal(extractAuthenticPinTitle({ title: '.' }).title, '');
    assert.equal(extractAuthenticPinTitle({ title: '... ---' }).title, '');

    const unicodeRes = extractAuthenticPinTitle({ pin_id: '1094937728191237429', title: unicodeTitle });
    assert.equal(unicodeRes.title, unicodeTitle, 'Stylized Unicode title must be preserved byte-for-byte');
    assert.equal(unicodeRes.title_tier, 5);
    assert.equal(unicodeRes.source, 'title');

    const ocrRes = extractAuthenticPinTitle({
      pin_id: '916552961641395436',
      title: '.',
      ocr_text: 'christmas punch recipe with 2 cups orange juice and cranberry juice'
    });
    assert.equal(ocrRes.title, 'christmas punch recipe with 2 cups orange juice and cranberry juice');
    assert.equal(ocrRes.title_tier, 2);
    assert.equal(ocrRes.source, 'ocr_text');
  });

  it('rejects AI vision captions into auto_alt_text, strips hashtags/pipes, and ranks all 6 tiers cleanly', () => {
    for (const caption of [
      'a poster with a quote about morning coffee',
      'Someone is holding some food in their hand',
      'a close up of a glass of iced coffee',
      'an image of a recipe card on a wooden table',
      'a person holding a plate of pasta',
      'may be an image of dessert and text',
      'this is an image of a smoothie bowl',
      'there is a bowl of soup on the counter',
      'a collage of four cookie photos',
      'text that says easy high protein dinner'
    ]) {
      assert.equal(isAiVisionCaptionTitle(caption), true, `Expected AI caption match: ${caption}`);
    }
    assert.equal(isAiVisionCaptionTitle('Creamy Garlic Parmesan Chicken Pasta'), false);

    assert.equal(cleanPinTitleCandidate('Easy Pasta &amp; Soup #pasta #dinner | Minimalist Baker | Pinterest'), 'Easy Pasta & Soup');
    assert.equal(cleanPinTitleCandidate('#1 Best Brownies #baking - FoodBlog.com'), '#1 Best Brownies');
    assert.equal(cleanPinTitleCandidate('1098245059159013984', { pinId: '1098245059159013984' }), '');
    assert.equal(cleanPinTitleCandidate('https://example.com/foo'), '');
    assert.equal(cleanPinTitleCandidate('T'), '');

    const t4 = extractAuthenticPinTitle({
      title: 'Make this tonight! #pasta #easy #dinner #recipes',
      metadata: { seo_title: 'Creamy Garlic Parmesan Pasta | TastyBlog' }
    });
    assert.equal(t4.title, 'Creamy Garlic Parmesan Pasta');
    assert.equal(t4.title_tier, 4);
    assert.equal(t4.source, 'seo_title');

    const t3 = extractAuthenticPinTitle({
      title: 'a poster with text about summer salads',
      rss_title: '25 Easy Summer Salads | Pinterest'
    });
    assert.equal(t3.title, '25 Easy Summer Salads');
    assert.equal(t3.title_tier, 3);
    assert.equal(t3.source, 'rss_title');
    assert.equal(t3.auto_alt_text, 'a poster with text about summer salads');

    const t1Slug = extractAuthenticPinTitle({
      title: 'someone is holding some food in their hand',
      ocr_text: 'someone is holding some food in their hand',
      destination_url: 'https://example.com/recipes/crispy-garlic-potatoes/'
    });
    assert.equal(t1Slug.title, 'Crispy Garlic Potatoes');
    assert.equal(t1Slug.title_tier, 1);
    assert.equal(t1Slug.source, 'url_slug');

    const t1Tags = extractAuthenticPinTitle(
      { title: '.', visual_annotations: ['Iced Coffee', 'Cold Brew'] },
      { allowSlugFallback: false, allowTagFallback: true }
    );
    assert.equal(t1Tags.title, 'Iced Coffee • Cold Brew');
    assert.equal(t1Tags.source, 'visual_tags');

    assert.equal(extractAuthenticPinTitle({ title: '.' }).title, '');
    assert.equal(resolveCanonicalPinTitle({ id: '916552961641395436', title: '.', ocr_text: 'Holiday Punch Recipe' }), 'Holiday Punch Recipe');

    const meta = buildRichPinMetadataPayload({
      pin_id: '777777777777',
      rich_metadata: { title: 'Ultimate Cookie Guide', huge_nested: { x: 1 } },
      rss_title: 'RSS Cookie Guide',
      auto_alt_text: 'a close up of cookies',
      title_tier: 4,
      native_creator: 'baker_orig',
      origin_pinner: { username: 'baker_orig' },
      via_pinner: { username: 'curator_one' }
    });
    assert.equal('rich_metadata' in meta, false);
    assert.equal(meta.rich_title, 'Ultimate Cookie Guide');
    assert.equal(meta.rss_title, 'RSS Cookie Guide');
    assert.equal(meta.auto_alt_text, 'a close up of cookies');
    assert.equal(meta.title_tier, 4);
    assert.equal(meta.native_creator, 'baker_orig');
    assert.deepEqual(meta.origin_pinner, { username: 'baker_orig' });
    assert.deepEqual(meta.via_pinner, { username: 'curator_one' });
  });
});

describe('35. V6 Foundation — Layer-3 Seed Ownership SSOT, Lifecycle & Watchlist Pin Settings', () => {
  it('enforces Branch 12 crawled Watchlist Pin isolation with zero extracted_at >= created_at leaks', async () => {
    const sql = createMockSql((q) => {
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH visible_pins/i.test(q)) return [{ pin_id: '1001' }];
      return [];
    });

    const ownsFrag = workspaceOwnsCrawledGraphSeedSql(sql, 2, 'cgn.seed_pin_id');
    assert.match(ownsFrag.text, /campaign_pin_graph_seeds[\s\S]*status = 'crawled'/i);
    assert.match(ownsFrag.text, /competitor_seed_pins[\s\S]*last_crawled_at IS NOT NULL/i);
    assert.match(ownsFrag.text, /workspace_watchlist[\s\S]*entity_type = 'pin'[\s\S]*last_swept_at IS NOT NULL/i);
    assert.equal(/extracted_at\s*>=/i.test(ownsFrag.text), false);
    assert.throws(() => workspaceOwnsCrawledGraphSeedSql(sql, 2, 'bad; DROP TABLE x'), TypeError);

    const linksFrag = workspaceCrawledGraphCandidateLinksSql(sql, 2, '1001', { includeAnchorTs: true });
    assert.match(linksFrag.text, /ww_g\.last_swept_at IS NOT NULL/i);
    assert.equal(/extracted_at\s*>=/i.test(linksFrag.text), false);

    const visibleSql = pinVisibleLinksSql(sql, 2, '1001', { includeAnchorTs: true });
    assert.match(visibleSql.text, /workspace_watchlist ww_g[\s\S]*ww_g\.last_swept_at IS NOT NULL/i);
    assert.equal(/extracted_at\s*>=/i.test(visibleSql.text), false);

    assert.match(workspaceCrawledGraphCandidatePinIdsSql(sql, 2, ['1001']).text, /ww_g\.last_swept_at IS NOT NULL/i);
    assert.equal((await queryWorkspaceOwnedPinIds(sql, ['1001'], 2)).has('1001'), true);
    const batchCall = sql.calls.find((c) => /WITH visible_pins/i.test(c.sql))?.sql || '';
    assert.match(batchCall, /ww_g\.last_swept_at IS NOT NULL/i);
    assert.equal(/extracted_at\s*>=/i.test(batchCall), false);

    const otherFrag = otherWorkspaceCrawledGraphCandidateLinksSql(sql, 1, '1001');
    assert.match(otherFrag.text, /csp\.last_crawled_at IS NOT NULL/i);
    assert.match(otherFrag.text, /ww_g\.entity_type = 'pin' AND ww_g\.last_swept_at IS NOT NULL/i);
    await assertPinSoleOwnerForDestructiveOp(sql, '1001', 1);
    assert.match(sql.calls.find((c) => /WITH caller_links AS/i.test(c.sql))?.sql || '', /ww_g\.entity_type = 'pin' AND ww_g\.last_swept_at IS NOT NULL/i);

    assert.match(clusterSeedHasAnyOwnerSql(sql, 'cs').text, /workspace_watchlist ww WHERE ww\.entity_type = 'pin' AND ww\.entity_key = cs\.pin_id AND ww\.last_swept_at IS NOT NULL/i);
  });

  it('reaps crawled Watchlist Pin seeds and always deletes workspace_watchlist on workspace delete even with 0 creators', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/FROM campaign_pin_graph_seeds cpgs[\s\S]*FROM workspace_watchlist ww/i.test(q)) return [{ pin_id: '710513278754151604' }];
      if (/DELETE FROM workspaces/i.test(q)) return [{ id: 2, name: 'WS2', slug: 'ws2' }];
      return [];
    });
    assert.equal((await deleteWorkspaceWithOrphanReap(sql, 2))?.id, 2);
    assert.ok(queries.some((q) => /DELETE FROM workspace_watchlist WHERE workspace_id = \$1/i.test(q)));
    assert.match(queries.find((q) => /DELETE FROM cluster_seeds cs/i.test(q)) || '', /workspace_watchlist ww WHERE ww\.entity_type = 'pin'[\s\S]*last_swept_at IS NOT NULL/i);
  });

  it('defaults, strictly validates (400 on out-of-bounds, 200 on valid boundary) watchlist_pins_auto_related_enabled and watchlist_pins_related_limit without leaking cookies', async () => {
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_pins_auto_related_enabled, false);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_pins_related_limit, 30);
    assert.equal('related_pins' in DEFAULT_WORKSPACE_SETTINGS.extraction_targets, false);
    assert.equal(normalizeWatchlistPinsRelatedLimit(3), 10);
    assert.equal(normalizeWatchlistPinsRelatedLimit(999), 50);
    assert.equal(normalizeWatchlistPinsRelatedLimit('42'), 42);
    assert.equal(normalizeWatchlistPinsRelatedLimit(null, 25), 25);

    let capturedInsertVals = null;
    const sql = createMockSql((q, vals) => {
      if (q.includes('INSERT INTO workspace_settings')) {
        capturedInsertVals = vals;
        return [{
          workspace_id: 1,
          max_pin_age_days: Number(vals[1]),
          min_repin_count: Number(vals[2]),
          min_save_count: Number(vals[3]),
          default_serp_top_n: Number(vals[4]),
          watchlist_pins_auto_related_enabled: Boolean(vals[14]),
          watchlist_pins_related_limit: Number(vals[15]),
          pinterest_cookie_enc: 'enc:v1:MUST_NEVER_LEAK',
          has_cookie: true,
          cookie_health: 'valid'
        }];
      }
      return [];
    });

    const defSettings = await getWorkspaceSettings(sql, 1);
    assert.equal(defSettings.watchlist_pins_auto_related_enabled, false);
    assert.equal(defSettings.watchlist_pins_related_limit, 30);
    await assert.rejects(() => updateWorkspaceSettings(sql, 1, { watchlist_pins_auto_related_enabled: 'yes' }), (err) => err?.status === 400);
    for (const badPatch of [
      { watchlist_pins_related_limit: 9 },
      { watchlist_pins_related_limit: 99 },
      { default_serp_top_n: 4 },
      { default_serp_top_n: 51 },
      { max_pin_age_days: 0 },
      { max_pin_age_days: 3651 },
      { min_repin_count: -1 },
      { min_save_count: 10_000_001 }
    ]) {
      await assert.rejects(
        () => updateWorkspaceSettings(sql, 1, badPatch),
        (err) => err?.status === 400 && err?.code === 'BAD_REQUEST',
        `Expected 400 BAD_REQUEST for ${JSON.stringify(badPatch)}`
      );
    }
    const strippedLegacy = await updateWorkspaceSettings(sql, 1, { extraction_targets: { related_pins: { enabled: true, target_pins: 300 } } });
    assert.equal('related_pins' in strippedLegacy.extraction_targets, false);

    const saved = await updateWorkspaceSettings(sql, 1, {
      watchlist_pins_auto_related_enabled: true,
      watchlist_pins_related_limit: 50,
      default_serp_top_n: 50,
      max_pin_age_days: 3650
    });
    assert.equal(capturedInsertVals[14], true);
    assert.equal(capturedInsertVals[15], 50);
    assert.equal(saved.watchlist_pins_auto_related_enabled, true);
    assert.equal(saved.watchlist_pins_related_limit, 50);
    assert.equal(saved.default_serp_top_n, 50);
    assert.equal(saved.max_pin_age_days, 3650);
    assert.equal('pinterest_cookie_enc' in saved, false);

    // Scheduled watchlist pins query enforces per-workspace ROW_NUMBER() <= COALESCE(ws.watchlist_pins_related_limit, 30)
    const schedSql = createMockSql(() => []);
    await fetchDueWatchlistPinSeeds(schedSql, { workspaceId: null, shardIdx: 0, shardTotal: 4, limit: 100 });
    const schedQ = schedSql.calls.find((c) => /FROM workspace_watchlist w/i.test(c.sql))?.sql || '';
    assert.match(schedQ, /ROW_NUMBER\(\)\s+OVER\s*\(\s*PARTITION BY w\.workspace_id/i);
    assert.match(schedQ, /COALESCE\(ws\.watchlist_pins_related_limit,\s*30\)/i);
    assert.match(schedQ, /ws_rn\s*<=\s*r\.ws_pin_limit/i);
  });
});

describe('35. V6 Foundation — PAE Shell Safe Lucide Observer, Studio Base Delegates & Visual Feed Mixin', () => {
  function bootShellVm({ withMutationObserver = true, bodyInitiallyNull = false, withLucideIconsMap = true, fetchImpl = null } = {}) {
    const elements = [];
    const docListeners = new Map();
    const observers = [];
    const createIconsCalls = [];
    const rafQueue = [];

    const makeEl = (tagName, attrs = {}) => {
      const map = new Map(Object.entries(attrs));
      return {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => map.set(k, String(v)),
        hasAttribute: (k) => map.has(k),
        removeAttribute: (k) => map.delete(k),
        querySelector: () => null
      };
    };

    const doc = {
      body: bodyInitiallyNull ? null : makeEl('body'),
      documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '[data-lucide]:not(svg)'
        ? elements.filter((e) => e.tagName !== 'SVG' && e.hasAttribute('data-lucide'))
        : (sel === '[data-pae-lucide]' ? elements.filter((e) => e.hasAttribute('data-pae-lucide')) : [])),
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      }
    };

    class MockMutationObserver {
      constructor(cb) { this.cb = cb; this.observed = []; observers.push(this); }
      observe(target, opts) { this.observed.push({ target, opts }); }
    }

    const lucide = {
      ...(withLucideIconsMap ? { icons: { sparkles: ['svg'] } } : {}),
      createIcons: (opts) => {
        createIconsCalls.push(opts || null);
        const attr = (opts && opts.nameAttr) || 'data-lucide';
        for (const el of elements) {
          if (el.tagName !== 'SVG' && el.hasAttribute(attr)) el.tagName = 'SVG';
        }
      }
    };

    const activeFetch = fetchImpl || (async () => new Response(JSON.stringify({ success: true, pins: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const win = {
      URL, Headers, document: doc, lucide, requestAnimationFrame: (fn) => rafQueue.push(fn),
      addEventListener: () => {}, fetch: activeFetch,
      ...(withMutationObserver ? { MutationObserver: MockMutationObserver } : {})
    };
    win.window = win;
    win.globalThis = win;

    const ctx = {
      window: win, globalThis: win, document: doc, URL, Headers, AbortController, AbortSignal,
      fetch: activeFetch, requestAnimationFrame: win.requestAnimationFrame,
      setTimeout: (fn) => { const t = setTimeout(fn, 0); if (t.unref) t.unref(); return t; },
      clearTimeout,
      ...(withMutationObserver ? { MutationObserver: MockMutationObserver } : {})
    };
    vm.createContext(ctx);
    vm.runInContext(PAE_SHELL_TEXT, ctx);
    return { win, doc, elements, makeEl, docListeners, observers, createIconsCalls, flushRaf: () => { while (rafQueue.length > 0) rafQueue.shift()(); } };
  }

  it('uses static SVG sprite hrefs with zero runtime MutationObserver or lucide.createIcons scans', () => {
    const headRig = bootShellVm({ bodyInitiallyNull: true });
    assert.equal(headRig.observers.length, 0, 'SP-1 must install 0 MutationObservers');
    assert.equal(typeof headRig.win.PAE.refreshIcons, 'function');
    assert.equal(typeof headRig.win.PAE.refreshLucideIcons, 'function');
    assert.equal(typeof headRig.win.PAE.paeIconHref, 'function');
    assert.equal(typeof headRig.win.paeIconHref, 'function');

    headRig.doc.body = headRig.makeEl('body');
    for (const fn of (headRig.docListeners.get('DOMContentLoaded') || [])) fn();
    assert.equal(headRig.observers.length, 0, 'DOMContentLoaded must not install a legacy icon MutationObserver');

    headRig.win.__PAE_ICONS_URL__ = '/vendor/pae-icons.svg?v=abc123def456';
    assert.equal(headRig.win.paeIconHref('sparkles'), '/vendor/pae-icons.svg?v=abc123def456#icon-sparkles');
    assert.equal(headRig.win.PAE.paeIconHref('  Check-Circle-2 '), '/vendor/pae-icons.svg?v=abc123def456#icon-check-circle-2');
    assert.equal(headRig.win.paeIconHref(''), '/vendor/pae-icons.svg?v=abc123def456#icon-circle');

    assert.equal(headRig.win.PAE.refreshIcons(true), 0);
    assert.equal(headRig.win.PAE.refreshLucideIcons(true), 0);
    headRig.flushRaf();
    assert.equal(headRig.createIconsCalls.length, 0, 'SP-1 must never call lucide.createIcons');

    const noMoRig = bootShellVm({ withMutationObserver: false });
    assert.equal(noMoRig.observers.length, 0);
    assert.equal(noMoRig.win.paeIconHref('radar'), '/vendor/pae-icons.svg#icon-radar');
  });

  it('exposes all expanded studio base delegates (incl. fmtNum/toast aliases) and createVisualFeedMixin', async () => {
    const fetchLog = [];
    const resolvers = [];
    const rig = bootShellVm({
      withMutationObserver: false,
      fetchImpl: (url) => new Promise((resolve) => { fetchLog.push(String(url)); resolvers.push(resolve); })
    });

    const base = rig.win.PAE.createStudioBaseMethods({ decodeMethodNames: ['decodeTitle'] });
    for (const key of [
      'formatNumber', 'fmtNum', 'formatCompactNum', 'formatCeilingMetric', 'formatSignedDelta',
      'formatUniversalAge', 'formatAge', 'formatVelocity', 'formatDate', 'formatPinMethod',
      'getPinMethodBadgeClass', 'resolvePinImageUrl', 'resolveHdImageUrl', 'resolveLosslessImageUrl',
      'handlePinImgError', 'downloadHdAsset', 'createRequestGate', 'toast', 'showToast',
      'confirmAction', '_refreshIcons', 'decodeText', 'decodeTitle'
    ]) {
      assert.equal(typeof base[key], 'function', `Expected base.${key} to be a function`);
    }
    assert.equal(base.fmtNum(10000001), '10M+');
    assert.equal(base.fmtNum('   '), '—');
    assert.equal(base.formatCompactNum(4200), '4.2K');
    assert.equal(base.formatNumber(1200, true), '1.2K');
    assert.equal(base.decodeText('Mac &amp; Cheese'), 'Mac & Cheese');
    assert.equal(base.decodeTitle('Mac &amp; Cheese'), 'Mac & Cheese');

    const vmApp = { ...base, ...rig.win.PAE.createVisualFeedMixin() };
    assert.equal(vmApp.isVisualFeedModalOpen, false);
    assert.equal(vmApp.visualFeedError, '');
    assert.deepEqual([...vmApp.visualFeedPins], []);

    const p1 = vmApp.openCreatorVisualFeed('@firstcreator', 'First Creator');
    const p2 = vmApp.openBoardVisualFeed('@secondcreator', '987654', 'Summer Recipes');
    assert.deepEqual(fetchLog, [
      '/api/creators/firstcreator/latest-pins',
      '/api/creators/secondcreator/boards/987654/latest-pins?slug=summer-recipes'
    ]);

    resolvers[0](new Response(JSON.stringify({ success: true, pins: [{ id: 'stale_pin' }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await p1;
    assert.deepEqual([...vmApp.visualFeedPins], []);

    resolvers[1](new Response(JSON.stringify({
      success: true,
      pins: [
        { id: 'fresh_pin', title: 'First Seen' },
        { id: 'fresh_pin', title: 'Duplicate' },
        { pin_id: 'second_pin', title: 'Second' }
      ],
      board: { name: 'Summer &amp; Spring' }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await p2;
    assert.equal(vmApp.isVisualFeedModalOpen, true);
    assert.equal(vmApp.isVisualFeedLoading, false);
    assert.equal(vmApp.boardFeedModalTitle, 'Summer & Spring');
    assert.deepEqual([...vmApp.visualFeedPins], [{ id: 'fresh_pin', title: 'First Seen' }, { pin_id: 'second_pin', title: 'Second' }]);

    vmApp.closeVisualFeedModal();
    assert.equal(vmApp.isVisualFeedModalOpen, false);
  });
});
