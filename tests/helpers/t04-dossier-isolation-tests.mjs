/**
 * tests/helpers/t04-dossier-isolation-tests.mjs
 *
 * Suite 04: Universal pin dossier synthesis, L0 HTML decoding, WS2=404 foreign delete, and shared-snapshot 409 guards.
 */

import assert from 'node:assert/strict';
import {
  fetchUniversalPinDossier,
  synthesizeCanonicalMasterRecord
} from '../../src/modules/pins/dossier-reader.mjs';
import {
  recordDeletedSnapshotTombstone,
  reconcilePinMetricsAfterSnapshotDelete,
  deletePinSnapshotByTarget
} from '../../src/modules/pins/snapshot-service.mjs';
import { assertPinVisibleWithAnchor } from '../../src/modules/workspaces/ownership-sql.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runUniversalDossierSynthesisTests() {
  const record = synthesizeCanonicalMasterRecord({
    cleanPinId: '444555666777888',
    pin: {
      pin_id: '444555666777888',
      title: 'Pasta &amp; Garlic',
      description: 'Chef&#39;s &ldquo;Secret&rdquo; Sauce',
      alt_text: 'Quick &amp; Easy Dinner',
      board_name: 'Dinner &amp; Sides',
      destination_url: 'https://amazon.com/dp/B01?a=1&amp;b=2',
      visual_annotations: ['Mac &amp; Cheese', { name: 'Garlic &amp; Herb' }],
      save_count: 250,
      repin_count: 45,
      clean_domain: 'amazon.com'
    }
  });
  assert.equal(record.pin_id, '444555666777888');
  assert.equal(record.title, 'Pasta & Garlic');
  assert.equal(record.description, 'Chef\'s \u201CSecret\u201D Sauce');
  assert.equal(record.alt_text, 'Quick & Easy Dinner');
  assert.equal(record.board_name, 'Dinner & Sides');
  assert.equal(record.destination_url, 'https://amazon.com/dp/B01?a=1&b=2');
  assert.deepEqual(record.visual_annotations, ['Mac & Cheese', 'Garlic & Herb']);

  // Encoded javascript: URI must be rejected AFTER decodeHtmlEntities
  const unsafeRecord = synthesizeCanonicalMasterRecord({
    cleanPinId: '444555666777889',
    pin: {
      pin_id: '444555666777889',
      title: 'XSS Probe',
      destination_url: '&#106;avascript:alert(1)'
    }
  });
  assert.equal(unsafeRecord.destination_url, '');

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
    sqlOwned.calls.some((c) => /\bnewborn_candidates\b|\baccount_type\b/i.test(c.sql)),
    false,
    'dossier-reader SQL must NEVER reference newborn_candidates or account_type'
  );

  const sqlUnowned = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: false, anchor_ts: null }];
    return [];
  });
  await assert.rejects(
    () => assertPinVisibleWithAnchor(sqlUnowned, '444555666777888', 2),
    (err) => err.status === 404
  );

  const tombSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00Z' }];
    if (q.includes('WITH caller_links AS')) return [{ owned: true, other_workspace_count: 0 }];
    return [{ recorded_date: '2026-01-01', save_count: 200, repin_count: 40 }];
  });
  await recordDeletedSnapshotTombstone({ sql: tombSql, pinId: '444555666777888', targetDate: '2026-01-02' });
  await reconcilePinMetricsAfterSnapshotDelete({ sql: tombSql, pinId: '444555666777888' });
  const delOut = await deletePinSnapshotByTarget({ sql: tombSql, pinId: '444555666777888', workspaceId: 1, rawTarget: '2026-01-02' });
  assert.ok(delOut);

  // Tombstoned snapshot reconciliation: evaluates full metadata without velocity fast-path skip,
  // keeps ALL 8 live velocity/gain columns strictly NULL while reconciling counts and preserving linked annotations.
  const deadRecSql = createMockSql((q) => {
    if (/FROM\s+pins_daily_metrics/i.test(q)) {
      return [
        { recorded_date: '2026-12-09', is_hydrated: true, save_count: 100, repin_count: 20, created_at_pinterest: '2026-01-01T00:00:00.000Z' },
        { recorded_date: '2026-12-10', is_hydrated: true, save_count: 150, repin_count: 35, created_at_pinterest: '2026-01-01T00:00:00.000Z' }
      ];
    }
    if (/FROM\s+universal_master_pins\s+ump/i.test(q)) {
      return [{
        is_tombstoned: true,
        metadata: {
          is_deleted: true,
          deleted_status: 'archived_404',
          deleted_at: '2026-12-11T00:00:00.000Z',
          annotations_with_links: [{ name: 'Ceramic Mug', idea_id: '777', url: '/ideas/ceramic-mug/777/' }]
        }
      }];
    }
    return [];
  });
  await reconcilePinMetricsAfterSnapshotDelete({ sql: deadRecSql, pinId: '444555666777889' });
  const statusProbeCall = deadRecSql.calls.find((c) => /FROM\s+universal_master_pins\s+ump/i.test(c.sql));
  assert.ok(statusProbeCall, 'snapshot-reconcile must inspect full master-pin tombstone metadata before writing');
  assert.equal(/pg_column_size\([^)]+\)\s*>\s*1024/i.test(statusProbeCall.sql), false, 'snapshot-reconcile must disable velocity fast-path skip (hasVelocityColumn: false)');
  const deadUmpUpd = deadRecSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql));
  assert.ok(deadUmpUpd, 'snapshot-reconcile must still reconcile historical save_count/repin_count on tombstoned pin');
  assert.equal(deadUmpUpd.values[1], 150, 'historical save_count must still reconcile to 150');
  assert.equal(deadUmpUpd.values[2], 35, 'historical repin_count must still reconcile to 35');
  assert.deepEqual(
    deadUmpUpd.values.slice(3, 11),
    [null, null, null, null, null, null, null, null],
    'tombstoned snapshot reconciliation must keep all 8 velocity & rolling gain columns strictly NULL'
  );
  assert.equal(/\bmetadata\s*=/i.test(deadUmpUpd.sql), false, 'snapshot-reconcile UPDATE must not mutate metadata or strip annotations_with_links');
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

  const app = makeTestApp({ sql: sharedSql });
  try {
    // WS2 foreign pin -> 404
    const ws2Del = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2Del.statusCode, 404);

    // WS1 shared pin -> 200 unlinked_only (no UMP delete, FOR UPDATE ran inside tx, kip scoped, CTE covers graph & competitor seeds)
    const ws1Del = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(ws1Del.statusCode, 200);
    const ws1Payload = ws1Del.json();
    assert.equal(ws1Payload.purged, false);
    assert.equal(ws1Payload.unlinked_only, true);
    assert.equal(
      sharedSql.calls.some((c) => c.sql.includes('DELETE FROM universal_master_pins')),
      false,
      'Shared pin delete must unlink caller workspace only, never purge universal_master_pins'
    );
    const cteCall = sharedSql.calls.find((c) => c.sql.includes('WITH caller_links AS'));
    assert.ok(
      cteCall && cteCall.sql.includes('FROM candidate_graph_nodes cgn') && cteCall.sql.includes('FROM competitor_seed_pins csp'),
      'caller_links/other_ws_links CTE must cover candidate_graph_nodes and competitor_seed_pins'
    );
    assert.ok(
      sharedSql.calls.some((c) => c.sql.includes('SELECT pin_id FROM universal_master_pins WHERE pin_id =') && c.sql.includes('FOR UPDATE')),
      'DELETE /api/pins/:id must acquire FOR UPDATE row lock inside transaction'
    );
    const kipDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM keyword_ignored_pins kip'));
    assert.ok(
      kipDel && kipDel.sql.includes('kip.workspace_id =') && kipDel.values.includes(1),
      'keyword_ignored_pins delete must be scoped by kip.workspace_id ='
    );
    const cspDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM competitor_seed_pins'));
    assert.ok(
      cspDel && cspDel.sql.includes('workspace_id =') && cspDel.values.includes(1),
      'competitor_seed_pins delete must unlink caller workspace via workspace_id ='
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

    // Canonical pin snapshot delete fails closed with 409 PIN_SNAPSHOT_SHARED; retired aliases return 404
    const snap409 = await app.inject({
      method: 'DELETE',
      url: '/api/pins/1098245059167667976/snapshots/2026-11-10',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(snap409.statusCode, 409);
    assert.equal(snap409.json().error, 'PIN_SNAPSHOT_SHARED');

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
