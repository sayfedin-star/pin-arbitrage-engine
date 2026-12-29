/**
 * tests/helpers/t04-dossier-isolation-tests.mjs
 *
 * Suite 04: Universal pin dossier synthesis, L0 HTML decoding, WS2=404 foreign delete, and shared-snapshot 409 guards.
 */

import assert from 'node:assert/strict';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import { assertPinVisibleWithAnchor } from '../../src/modules/workspaces/ownership-sql.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runUniversalDossierSynthesisTests() {
  const sqlOwned = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-18T00:00:00Z' }];
    if (q.includes('WITH other_ws_links')) return [{ other_workspace_count: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '444555666777888',
        title: 'Pasta &amp; Garlic',
        description: 'Rich &amp; Creamy',
        alt_text: 'Fresh &amp; Hot',
        board_name: 'Recipes &amp; More',
        destination_url: 'https://amazon.com/dp/B01?tag=pae&amp;ref=1',
        creator_username: 'chef_demo',
        save_count: 250,
        repin_count: 45,
        clean_domain: 'amazon.com',
        domain: 'amazon.com',
        visual_annotations: ['Garlic &amp; Pasta'],
        metadata: { utm_link: '&#106;avascript:alert(1)' }
      }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{
        id: 77,
        username: 'chef_demo',
        display_name: 'Chef &amp; Co.',
        is_active: true,
        monthly_reach: 120000,
        is_watchlisted: true,
        watchlist_status: 'full_sweep',
        is_creator_tracked_pin: true,
        workspace_tracked_pins: 1,
        workspace_held_pins: 5
      }];
    }
    if (q.includes('WITH ws_serp AS')) {
      return [{
        serp_json: [],
        campaigns_json: [{
          folder_id: 9,
          folder_name: 'Pasta &amp; Bowls',
          seed_query: 'garlic pasta',
          is_active: true,
          source_type: 'tracked'
        }],
        newborn_json: {
          pin_id: '444555666777888',
          stage: 'watchlist',
          qualified: true,
          seed_query: 'garlic pasta',
          discovery_surface: 'pin_serp_capsules',
          discovered_surfaces: ['pin_serp_capsules'],
          golden_score: 84.5,
          is_golden_pin: true
        }
      }];
    }
    return [];
  });

  const ownership = await assertPinVisibleWithAnchor(sqlOwned, '444555666777888', 1);
  assert.equal(ownership.owned, true);
  assert.equal(ownership.anchorDate, '2026-11-18');
  const ownedCte = sqlOwned.calls.find((c) => c.sql.includes('WITH visible_links'));
  assert.ok(ownedCte.sql.includes('FROM workspace_newborn_pins wnp'), 'assertPinVisibleWithAnchor must check workspace_newborn_pins');
  assert.ok(ownedCte.sql.includes('FROM workspace_creator_tracked_pins wctp'), 'assertPinVisibleWithAnchor must check workspace_creator_tracked_pins');
  assert.equal(/\bnewborn_candidates\b/i.test(ownedCte.sql), false, 'assertPinVisibleWithAnchor must NEVER reference dropped newborn_candidates');

  const dossier = await fetchUniversalPinDossier({ sql: sqlOwned, pinId: '444555666777888', workspaceId: 1 });
  assert.ok(dossier);
  assert.equal(dossier.pin_id, '444555666777888');
  assert.equal(dossier.creative.title, 'Pasta & Garlic');
  assert.equal(dossier.creative.description, 'Rich & Creamy');
  assert.equal(dossier.creative.alt_text, 'Fresh & Hot');
  assert.equal(dossier.creative.destination_url, 'https://amazon.com/dp/B01?tag=pae&ref=1');
  assert.equal(dossier.creative.tracked_link, null);
  assert.equal(dossier.creative.board_name, 'Recipes & More');
  assert.deepEqual(dossier.creative.visual_annotations, ['Garlic & Pasta']);
  assert.equal(dossier.creator_summary.display_name, 'Chef & Co.');
  assert.equal(dossier.creator_summary.is_owned, true);
  assert.equal(dossier.creator_summary.is_creator_tracked_pin, true);
  assert.equal(dossier.creator_summary.workspace_tracked_pins, 1);
  assert.equal('account_type' in dossier.creator_summary, false, 'creator_summary must omit dropped account_type');
  assert.equal('pillar_1_creator_context' in dossier, false, 'Phase E1 dossier must omit retired pillar_1_creator_context');
  assert.equal(dossier.campaigns.length, 1);
  assert.equal(dossier.campaigns[0].folder_name, 'Pasta & Bowls');
  assert.equal(dossier.newborn_context.stage, 'watchlist');
  assert.equal(dossier.newborn_context.is_golden_pin, true);
  assert.equal(
    sqlOwned.calls.some((c) => /\bnewborn_candidates\b|\baccount_type\b|\bgains_(?:5|10|15)d\b/i.test(c.sql)),
    false,
    'dossier-reader SQL must NEVER reference newborn_candidates, account_type, or retired gains_5d/10d/15d'
  );
  assert.deepEqual(['gains_5d' in dossier.creative, 'gains_10d' in dossier.creative, 'gains_15d' in dossier.creative, 'gains_7d' in dossier.creative], [false, false, false, true]);

  // Encoded javascript: destination_url is rejected after decodeHtmlEntities inside fetchUniversalPinDossier
  const unsafeSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-18T00:00:00Z' }];
    if (q.includes('WITH other_ws_links')) return [{ other_workspace_count: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{ pin_id: '444555666777889', title: 'XSS Probe', destination_url: '&#106;avascript:alert(1)', metadata: {} }];
    }
    return [];
  });
  const unsafeDossier = await fetchUniversalPinDossier({ sql: unsafeSql, pinId: '444555666777889', workspaceId: 1 });
  assert.equal(unsafeDossier.creative.destination_url, '');

  const sqlUnowned = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: false, anchor_ts: null }];
    return [];
  });
  await assert.rejects(
    () => assertPinVisibleWithAnchor(sqlUnowned, '444555666777888', 2),
    (err) => err.status === 404
  );
}

export async function runDossierWorkspaceDeleteGuardsTests() {
  const sharedSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('WITH caller_links AS')) {
      const wid = Number(vals[0]);
      return wid === 1
        ? [{ owned: true, other_workspace_count: 1 }]
        : [{ owned: false, other_workspace_count: 1 }];
    }
    if (q.includes('WITH visible_links')) {
      const wid = Number(vals[0]);
      return wid === 1
        ? [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }]
        : [{ owned: false, anchor_ts: null }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql: sharedSql });
  try {
    // WS2 foreign pin -> 404
    const ws2Del = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2Del.statusCode, 404);

    // WS1 shared pin -> 200 tenant-blind response (no UMP delete, FOR UPDATE ran inside tx, kip/cdp preserved, CTE covers graph & competitor seeds)
    const ws1Del = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(ws1Del.statusCode, 200);
    const ws1Payload = ws1Del.json();
    assert.equal(ws1Payload.deleted, true);
    assert.equal('purged' in ws1Payload, false);
    assert.equal('unlinked_only' in ws1Payload, false);
    assert.equal(
      sharedSql.calls.some((c) => c.sql.includes('DELETE FROM universal_master_pins')),
      false,
      'Shared pin delete must unlink caller workspace only, never purge universal_master_pins'
    );
    const cteCall = sharedSql.calls.find((c) => c.sql.includes('WITH caller_links AS'));
    assert.ok(
      cteCall && cteCall.sql.includes('FROM candidate_graph_nodes cgn') && cteCall.sql.includes('workspace_creator_tracked_pins') && !cteCall.sql.includes('competitor_seed_pins'),
      'caller_links/other_ws_links CTE must cover candidate_graph_nodes + wctp/cbp with 0 retired competitor_seed_pins'
    );
    assert.ok(
      sharedSql.calls.some((c) => c.sql.includes('SELECT pin_id FROM universal_master_pins WHERE pin_id =') && c.sql.includes('FOR UPDATE')),
      'DELETE /api/pins/:id must acquire FOR UPDATE row lock inside transaction'
    );
    assert.equal(
      sharedSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?keyword_ignored_pins\b/i.test(c.sql)),
      false,
      'DELETE /api/pins/:id must preserve keyword_ignored_pins tombstones (0 deletes)'
    );
    assert.equal(
      sharedSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?campaign_dismissed_pins\b/i.test(c.sql)),
      false,
      'DELETE /api/pins/:id must preserve campaign_dismissed_pins tombstones (0 deletes)'
    );
    assert.equal(
      sharedSql.calls.some((c) => c.sql.includes('competitor_seed_pins')),
      false,
      'DELETE /api/pins/:id must emit 0 retired competitor_seed_pins SQL'
    );
    const wnpDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM workspace_newborn_pins'));
    assert.ok(
      wnpDel && wnpDel.sql.includes('workspace_id =') && wnpDel.values.includes(1),
      'DELETE /api/pins/:id must unlink workspace_newborn_pins scoped by workspace_id'
    );
    const wctpDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM workspace_creator_tracked_pins'));
    assert.ok(
      wctpDel && wctpDel.sql.includes('workspace_id =') && wctpDel.values.includes(1),
      'DELETE /api/pins/:id must unlink workspace_creator_tracked_pins scoped by workspace_id'
    );
    assert.equal(
      sharedSql.calls.some((c) => /\bnewborn_candidates\b|\bnewborn_candidate_snapshots\b/i.test(c.sql)),
      false,
      'DELETE /api/pins/:id must NEVER query dropped newborn_candidates or newborn_candidate_snapshots'
    );

    // Retired snapshot delete route and legacy aliases all return 404
    const snapRetired = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976/snapshots/2026-11-10',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(snapRetired.statusCode, 404);

    const dmRetired = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976/daily-metrics/2026-11-10',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(dmRetired.statusCode, 404);

    const creatorPinSnapRetired = await app.inject({
      method: 'DELETE',
      url: '/api/creators/pin-snapshot?id=2026-11-10&pin_id=1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(creatorPinSnapRetired.statusCode, 404);
  } finally {
    await app.close();
  }
}
