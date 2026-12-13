/**
 * tests/helpers/phase4-pin-dossier-ui-tests.mjs
 *
 * Shared fixtures and behavioral runners for PAE V6 Phase 4 Pin Dossier UI & Drawer suite
 * (`tests/89-phase4-pin-dossier-ui.test.mjs`, <= 340 LOC, 0 node:fs reads).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { renderPinDossierAttribution } from '../../src/ui/pin-dossier-drawer.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

export function makePinDossierRig(pinId = '900000001234', { search = '', fetchImpl = null, pageData = null } = {}) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('pin-details').code,
    factoryExpr: `window.pinDetailApp('${pinId}')`,
    pathname: `/pin/${pinId}`,
    search,
    ...(pageData ? { pageData } : {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });
}

export function makeJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

export function runQuickPinDrawerGuardTests() {
  const html = renderPinDossierAttribution();

  // Personal Account 50-pin preview guards on BOTH Saved by & Official Domain Owner
  assert.ok(
    html.includes('<template x-if="!a.ps"><button type="button" @click="typeof openCreatorVisualFeed'),
    'Quick Pin Drawer must hide Saved by Quick Peek 50 for Personal Accounts'
  );
  assert.ok(
    html.includes('<template x-if="!a.op"><button type="button" @click="typeof openCreatorVisualFeed'),
    'Quick Pin Drawer must hide Official Domain Owner Quick Peek 50 for Personal Accounts'
  );
  assert.ok(html.includes('_pr(a.sv,a.st)') && html.includes('_pr(a.ow.username,a.ot)'));

  const xDataMatch = html.match(/x-data="([^"]+)"/);
  assert.ok(xDataMatch, 'renderPinDossierAttribution must emit self-contained x-data');
  const scope = vm.runInNewContext(`(${xDataMatch[1]})`, {
    creatorProfileHref: (u) => `/creators/@${u}`,
    externalPinterestProfileUrl: (u) => `https://www.pinterest.com/${u}/`
  });

  // 1. Personal repinner + unenrolled business official owner -> BOTH route externally, zero identity bleed
  const attrPersonal = scope._attr(
    {
      pin_id: '880011',
      creator_summary: {
        username: 'millionaire_chef',
        display_name: 'Millionaire Chef Brand',
        avatar_url: 'https://i.pinimg.com/chef.jpg',
        follower_count: 950000,
        is_owned: true,
        saved_by_username: 'sarah_personal',
        saved_by_is_personal: true,
        saved_by_is_tracked: false,
        official_domain_owner: {
          username: 'brand_kitchen',
          full_name: 'Brand Kitchen',
          is_personal_account: false,
          is_tracked_in_workspace: false
        }
      },
      domain_summary: { is_linkless: false, clean_domain: 'brandkitchen.com', is_shared_host: false }
    },
    { pin_id: '880011', domain: 'brandkitchen.com', metadata: { pinner: { full_name: 'Sarah Repins' } } }
  );
  assert.equal(attrPersonal.sv, 'sarah_personal');
  assert.equal(attrPersonal.sn, 'Sarah Repins', 'Must NOT bleed mismatched creator_summary.display_name onto Saved by');
  assert.equal(attrPersonal.av, '', 'Must NOT bleed mismatched creator_summary.avatar_url onto Saved by');
  assert.equal(attrPersonal.fc, null, 'Must NOT bleed mismatched creator_summary.follower_count onto Saved by');
  assert.equal(attrPersonal.ps, true);
  assert.equal(attrPersonal.st, false);
  assert.equal(attrPersonal.ot, false);
  assert.equal(scope._pr(attrPersonal.sv, attrPersonal.st), 'https://www.pinterest.com/sarah_personal/');
  assert.equal(scope._pr(attrPersonal.ow.username, attrPersonal.ot), 'https://www.pinterest.com/brand_kitchen/');

  // 2. Unenrolled business saver + enrolled business official owner -> saver external, owner internal
  const attrMixed = scope._attr(
    {
      pin_id: '880012',
      creator_summary: {
        saved_by_username: 'unenrolled_biz',
        saved_by_is_personal: false,
        saved_by_is_tracked: false,
        official_domain_owner: {
          username: 'tracked_owner',
          full_name: 'Tracked Owner',
          is_personal_account: false,
          is_tracked_in_workspace: true
        }
      },
      domain_summary: { is_linkless: false, clean_domain: 'trackedowner.com', is_shared_host: false }
    },
    { pin_id: '880012', domain: 'trackedowner.com' }
  );
  assert.deepEqual([attrMixed.ps, attrMixed.st, attrMixed.op, attrMixed.ot], [false, false, false, true]);
  assert.equal(scope._pr(attrMixed.sv, attrMixed.st), 'https://www.pinterest.com/unenrolled_biz/');
  assert.equal(scope._pr(attrMixed.ow.username, attrMixed.ot), '/creators/@tracked_owner');

  // 3. Personal official owner even if marked tracked -> personal guard wins
  const attrPersonalOwner = scope._attr(
    {
      pin_id: '880013',
      creator_summary: {
        saved_by_username: 'tracked_biz',
        saved_by_is_personal: false,
        saved_by_is_tracked: true,
        official_domain_owner: {
          username: 'personal_owner',
          is_personal_account: true,
          is_tracked_in_workspace: true
        }
      },
      domain_summary: { is_linkless: false, clean_domain: 'personalblog.example', is_shared_host: false }
    },
    { pin_id: '880013' }
  );
  assert.deepEqual([attrPersonalOwner.st, attrPersonalOwner.op, attrPersonalOwner.ot], [true, true, false]);
  assert.equal(scope._pr(attrPersonalOwner.sv, attrPersonalOwner.st), '/creators/@tracked_biz');
  assert.equal(scope._pr(attrPersonalOwner.ow.username, attrPersonalOwner.ot), 'https://www.pinterest.com/personal_owner/');
}

export async function runTrackCreatorAnd422FlipTests() {
  const calls = [];
  let creatorPostMode = 'enroll';
  let watchlistPostMode = 'ok';

  const rig = makePinDossierRig('900000001234', {
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: u, method, body });
      if (u === '/api/creators' && method === 'POST') {
        if (creatorPostMode === '422') {
          return makeJsonResponse({
            success: false,
            error: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE',
            is_personal_account: true,
            message: 'Personal accounts cannot be tracked as commercial creators.'
          }, 422);
        }
        return makeJsonResponse({ success: true, competitor: { id: 77, username: body.username } }, 200);
      }
      if (u.startsWith('/api/watchlist') && method === 'POST') {
        if (watchlistPostMode === '422') {
          return makeJsonResponse({
            success: false,
            error: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE',
            is_personal_account: true,
            message: 'Personal accounts cannot be added to creator Watchlist.'
          }, 422);
        }
        return makeJsonResponse({ success: true, item: { id: 91, sweep_mode: 'metrics_only' } }, 201);
      }
      if (u.startsWith('/api/pins/900000001234')) {
        return makeJsonResponse({ success: true, pin_id: '900000001234', creative: { title: 'Test' }, creator_summary: {}, domain_summary: { is_linkless: true } }, 200);
      }
      return makeJsonResponse({ success: true }, 200);
    }
  });
  const app = rig.appInstance;
  app.v4CampaignFolders = [{ id: 12, name: 'Q4 Baking' }, { id: 19, name: 'Holiday Recipes' }];

  app._applyDossierData({
    success: true,
    pin_id: '900000001234',
    creative: { title: 'Fudge Brownies', pinner_username: 'biz_saver', origin_creator_username: 'origin_chef' },
    creator_summary: {
      username: 'biz_saver',
      saved_by_username: 'biz_saver',
      saved_by_is_personal: false,
      saved_by_is_tracked: false,
      is_owned: false,
      is_watchlisted: false,
      origin_creator_username: 'origin_chef',
      origin_creator: {
        username: 'origin_chef',
        display_name: 'Origin Chef',
        is_personal_account: false,
        is_tracked_in_workspace: false,
        is_removed_404: true,
        removed_at: '2026-12-02T00:00:00.000Z'
      },
      official_domain_owner: {
        username: 'brand_owner',
        full_name: 'Brand Owner',
        is_personal_account: false,
        is_tracked_in_workspace: false,
        is_removed_404: true,
        removed_at: '2026-12-03T00:00:00.000Z'
      },
      has_distinct_official_domain_owner: true
    },
    domain_summary: { is_linkless: false, clean_domain: 'brandowner.com', is_shared_host: false }
  });

  // 1. Open + Track Creator modal reuses preloaded v4CampaignFolders (0 /api/folders calls)
  await app.openTrackCreatorModal('brand_owner', { domain: 'brandowner.com' });
  assert.equal(app.trackCreatorModalOpen, true);
  assert.equal(app.trackCreatorHandle, 'brand_owner');
  assert.equal(app.trackCreatorFolderId, '12');
  assert.equal(calls.some((c) => c.url.includes('/api/folders')), false, 'Must reuse preloaded v4CampaignFolders');

  // 2. Confirm + Track Creator sends full_sweep + add_to_watchlist: false (0 watchlist writes!)
  app.trackCreatorFolderId = '19';
  app.trackCreatorMode = 'full_sweep';
  const okTrack = await app.confirmTrackCreatorModal();
  assert.equal(okTrack, true);
  assert.equal(app.trackCreatorModalOpen, false);
  assert.equal(app.canOpenCreatorStudioFor('brand_owner'), true);
  assert.equal(app.isHandleWatchlisted('brand_owner'), false, 'Tracking must NOT write to Personal Watchlist');
  assert.equal(app.isCreatorWatchlisted, false);
  assert.equal(calls.some((c) => c.url.startsWith('/api/watchlist')), false, '0 /api/watchlist calls during + Track Creator');
  const creatorPost = calls.find((c) => c.url === '/api/creators' && c.method === 'POST');
  assert.deepEqual(creatorPost.body, {
    username: 'brand_owner',
    folder_id: 19,
    tracking_mode: 'full_sweep',
    sweep_mode: 'full_sweep',
    is_active: true,
    add_to_watchlist: false
  });

  // 3. HTTP 422 on + Track Creator flips unprobed handle to Personal Account in place without reload
  creatorPostMode = '422';
  await app.openTrackCreatorModal('biz_saver', { domain: 'brandowner.com' });
  const failTrack = await app.confirmTrackCreatorModal();
  assert.equal(failTrack, false);
  assert.equal(app.trackCreatorModalOpen, false);
  assert.equal(app.isSavedByPersonalAccount(), true, '422 on + Track Creator must flip saver to Personal Account');
  assert.equal(app.isHandlePersonalAccount('biz_saver'), true);
  assert.equal(app.canOpenCreatorStudioFor('biz_saver'), false);
  assert.equal(app.isSavedByTracked(), false);

  // 4. HTTP 422 on + Watchlist flips unprobed handle (origin_chef) to Personal Account in place without reload
  watchlistPostMode = '422';
  assert.equal(app.isHandlePersonalAccount('origin_chef'), false);
  const failWl = await app.toggleCreatorWatchlist('origin_chef');
  assert.equal(failWl, false);
  assert.equal(app.isHandlePersonalAccount('origin_chef'), true, '422 on + Watchlist must flip handle to Personal Account');
  assert.equal(app.getDistinctOriginCreator().is_personal_account, true);
  assert.equal(app.canOpenCreatorStudioFor('origin_chef'), false);

  // 5. Runtime defense-in-depth: openCreatorVisualFeed blocks personal handles with 0 network requests
  const beforeFeedCalls = calls.length;
  const blockedFeed = await app.openCreatorVisualFeed('biz_saver', { pinId: '900000001234', domain: 'brandowner.com' });
  assert.equal(blockedFeed, false);
  assert.equal(calls.length, beforeFeedCalls, 'Personal handle Quick Peek 50 must fire 0 network requests');
}

export async function runStrictModeShallowFreezeTests() {
  'use strict';
  const calls = [];
  const rig = makePinDossierRig('900000001234', {
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: u, method: opts.method || 'GET', body });
      if (u.includes('/annotations-intel')) {
        return makeJsonResponse({
          success: true,
          checked_count: 100,
          total_stored_count: 110,
          capped: true,
          total_search_volume: 550000,
          annotations: Array.from({ length: 100 }, (_, i) => ({
            annotation: `Visual Tag ${i + 1}`,
            annotation_id: String(1000 + i),
            search_volume: (100 - i) * 100,
            category_tree: ['Food', 'Baking'],
            category_tree_text: 'Food > Baking',
            link: `https://www.pinterest.com/ideas/tag-${i + 1}/${1000 + i}/`
          }))
        });
      }
      if (u.includes('/related-pins/track')) {
        const ids = body.candidate_pin_ids || [body.candidate_pin_id];
        return makeJsonResponse({
          success: true,
          destination: 'campaign',
          folder_id: 12,
          folder_name: 'Q4 Baking',
          is_watchlisted: false,
          tracked_pin_ids: ids,
          newly_tracked_count: ids.length,
          already_tracked_count: 0,
          enrolled_campaigns: [{ folder_id: 12, name: 'Q4 Baking' }]
        });
      }
      if (u.includes('/api/urls/global-saves')) {
        return makeJsonResponse({ success: true, global_saves: 4200 });
      }
      if (u.includes('/api/domains/enrich')) {
        return makeJsonResponse({ success: true, facts: { ad_network: 'mediavine', age_days: 900 } });
      }
      return makeJsonResponse({ success: true, item: { id: 88 } });
    }
  });
  const app = rig.appInstance;

  app._applyDossierData({
    success: true,
    pin_id: '900000001234',
    watchlist: { is_watchlisted: false, item_id: null },
    creative: {
      title: 'Frozen Row Test',
      destination_url: 'https://baker.example/pie',
      save_count: 500,
      visual_annotations: Array.from({ length: 100 }, (_, i) => `Visual Tag ${i + 1}`),
      visual_annotations_detailed: Array.from({ length: 100 }, (_, i) => ({ name: `Visual Tag ${i + 1}`, is_live: true }))
    },
    creator_summary: { saved_by_username: 'baker_co', saved_by_is_personal: false, saved_by_is_tracked: false },
    domain_summary: { is_linkless: false, clean_domain: 'baker.example', facts: null },
    dual_serp: { ranking_keywords: [{ keyword_id: 1, keyword: 'apple pie', rank_position: 3 }] },
    trajectory: {
      is_day1_baseline: true,
      daily_rows: [
        { snapshot_date: '2026-12-10', save_count: 500, daily_save_velocity: null, ranking_keywords: [{ keyword_id: 1, keyword: 'apple pie', rank_position: 3 }] },
        { snapshot_date: '2026-12-09', save_count: 450, daily_save_velocity: null, ranking_keywords: [] }
      ]
    },
    related_pins: {
      total_related_pins: 2,
      summary: { total_extracted: 2, tracked_count: 0 },
      nodes: [
        { pin_id: '910000000001', title: 'Tart', save_count: 400, age_days: 5, daily_save_velocity: null, is_day1_baseline: true, is_tracked: false, visual_annotations: ['Tart', 'Pie', 'Crust', 'Baking', 'Dessert', 'Fall'] },
        { pin_id: '910000000002', title: 'Cake', save_count: 300, age_days: 12, daily_save_velocity: 22, is_day1_baseline: false, is_tracked: false, visual_annotations: [] }
      ]
    }
  });

  // 1. Root & mutable summaries MUST remain unfrozen
  assert.equal(Object.isFrozen(app.dossier), false, 'Root dossier must NEVER be frozen');
  assert.equal(Object.isFrozen(app.dossier.creative), false, 'dossier.creative must NEVER be frozen');
  assert.equal(Object.isFrozen(app.dossier.creator_summary), false, 'dossier.creator_summary must NEVER be frozen');
  assert.equal(Object.isFrozen(app.dossier.domain_summary), false, 'dossier.domain_summary must NEVER be frozen');
  assert.equal(Object.isFrozen(app.dossier.watchlist), false, 'dossier.watchlist must NEVER be frozen');

  // 2. Leaf row collections MUST be shallow-frozen with precomputed derived fields
  assert.equal(Object.isFrozen(app.dossier.trajectory.daily_rows), true);
  assert.equal(Object.isFrozen(app.dossier.trajectory.daily_rows[0]), true);
  assert.equal(app.dossier.trajectory.daily_rows[0]._keywords_count, 1);
  assert.equal(app.dossier.trajectory.daily_rows[0]._has_keywords, true);
  assert.equal(app.dossier.trajectory.daily_rows[1]._has_keywords, false);
  assert.equal(Object.isFrozen(app.dossier.dual_serp.ranking_keywords), true);
  assert.equal(Object.isFrozen(app.dossier.related_pins.nodes), true);
  assert.equal(Object.isFrozen(app.dossier.related_pins.nodes[0]), true);
  assert.equal(app.dossier.related_pins.nodes[0]._visual_tags_count, 6);
  assert.equal(app.dossier.related_pins.nodes[0]._visual_tags_preview.length, 5);
  assert.equal(app.dossier.related_pins.nodes[0]._visual_tags_extra_count, 1);
  assert.equal(app.dossier.related_pins.nodes[0]._has_visual_tags, true);
  assert.equal(app.dossier.creative._live_tags_count, 100);
  assert.equal(app.dossier.creative._has_live_tags, true);

  // 3. Annotation inspection rows shallow-frozen + 100-tag untruncated summary (0 "top 15")
  await app.loadAnnotationsIntel(false);
  assert.equal(app.annotationsIntelRows().length, 100);
  assert.equal(Object.isFrozen(app.annotationsIntelData.annotations), true);
  assert.equal(Object.isFrozen(app.annotationsIntelData.annotations[0]), true);
  assert.equal(app.annotationsIntelData.annotations[0]._has_category_tree, true);
  assert.equal(app.formatAnnotationsIntelSummary(), '100 checked (top 100)');

  // 4. Post-fetch mutations on mutable summaries succeed under strict mode
  await app.hydrateUrlGlobalSaves('https://baker.example/pie', '900000001234');
  assert.equal(app.dossier.creative.url_global_saves, 4200);
  await app.enrichPinDomain(false);
  assert.equal(app.dossier.domain_summary.facts.ad_network, 'mediavine');
  await app.savePinToWatchlist();
  assert.equal(app.dossier.watchlist.is_watchlisted, true);

  // 5. Optimistic trackRelatedPin on FROZEN node clones + replaces + re-freezes safely under strict mode
  const prevNodesRef = app.dossier.related_pins.nodes;
  const frozenNode = prevNodesRef[0];
  app.relatedTargetFolderId = '12';
  await app.trackRelatedPin(frozenNode);
  assert.notEqual(app.dossier.related_pins.nodes, prevNodesRef, 'Must replace frozen array immutably');
  assert.equal(Object.isFrozen(app.dossier.related_pins.nodes), true, 'Replaced array must be re-frozen');
  assert.equal(Object.isFrozen(app.dossier.related_pins.nodes[0]), true, 'Updated node must be re-frozen');
  assert.equal(app.dossier.related_pins.nodes[0].is_tracked, true);
  assert.equal(app.dossier.related_pins.nodes[0].tracked_campaigns[0].name, 'Q4 Baking');
  assert.equal(frozenNode.is_tracked, false, 'Original frozen node must remain untouched');

  // 6. Isolated unit test passing an UNFROZEN node directly still gets guarded in-place fallback
  const unfrozenDirect = { pin_id: '910000000002', title: 'Cake', is_tracked: false, has_dossier: false, is_watchlisted: false };
  await app.trackRelatedPin(unfrozenDirect);
  assert.equal(unfrozenDirect.is_tracked, true, 'Guarded in-place fallback must still update unfrozen node reference');
  assert.equal(unfrozenDirect.has_dossier, true);
}
