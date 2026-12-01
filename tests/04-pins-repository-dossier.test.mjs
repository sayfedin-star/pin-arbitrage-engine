/**
 * tests/04-pins-repository-dossier.test.mjs
 *
 * Pure behavioral suite for the unified pin repository (`ingestPinsBatch`),
 * Snowflake ID enforcement, symmetric positive `save_count`/`repin_count` +
 * monotonic `GREATEST` engagement counters, TOAST metadata pruning & reactions
 * preservation, `fetchUniversalPinDossier`, workspace pin ownership (`WS1` vs `WS2`),
 * `FOR UPDATE` transactional unlinking, `409 PIN_SNAPSHOT_SHARED` guards,
 * annotations intelligence, and `/api/pins/*` + `/api/internal/ingest` routes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ingestPinsBatch
} from '../src/modules/pins/repository.mjs';
import {
  fetchUniversalPinDossier,
  synthesizeCanonicalMasterRecord,
  getPinDossier
} from '../src/modules/pins/dossier-reader.mjs';
import {
  assertPinInWorkspace,
  recordDeletedSnapshotTombstone,
  reconcilePinMetricsAfterSnapshotDelete,
  deletePinSnapshotByTarget
} from '../src/modules/pins/snapshot-service.mjs';
import {
  extractIdeaIdFromUrl,
  extractSlugFromIdeaUrl,
  slugifyAnnotationTerm,
  extractStoredPinAnnotations,
  formatFeedUpdateTime,
  buildIdeasLink,
  resolveAnnotationsIntel
} from '../src/modules/pins/annotations-intel.mjs';
import { handlePinsRoutes } from '../src/routes/pins.mjs';
import { handleCreatorsRoutes } from '../src/routes/creators.mjs';
import { buildCanonicalCacheKey } from '../src/http/security-and-response.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './helpers/mock-harness.mjs';

function makeJsonResponse(payload, status = 200) {
  return { status, payload };
}

function makeMethodNotAllowed(allowed = 'GET, OPTIONS') {
  return { status: 405, payload: { error: 'METHOD_NOT_ALLOWED', allowed } };
}

describe('04. Unified Pin Repository (ingestPinsBatch SSOT)', () => {
  it('filters obfuscated e1_* IDs, dedupes numeric Snowflake pins, enforces symmetric positive save_count/repin_count + GREATEST counters, strips 10 TOAST blob keys, and derives scalar reaction_count', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '123456789012345678', is_inserted: true }];
      }
      if (q.includes('INSERT INTO keyword_serp_positions')) {
        return [{ pin_id: '123456789012345678' }];
      }
      if (q.includes('INSERT INTO competitor_board_pins')) {
        return [{ pin_id: '123456789012345678' }];
      }
      return [];
    });

    const result = await ingestPinsBatch(sql, [
      {
        pin_id: 'e1_obfuscated_bad_id',
        title: 'Must Be Rejected',
        save_count: 999
      },
      {
        pin_id: '123456789012345678',
        title: 'Cozy Boho Kitchen',
        domain: 'youtube.com',
        destination_url: 'https://www.youtube.com/watch?v=abc',
        save_count: 420,
        repin_count: 85,
        has_explicit_saves: true,
        has_explicit_repins: true,
        reactions: { '1': 11, '13': 4 },
        keyword_id: 10,
        rank_position: 2,
        competitor_id: 5,
        board_id: '998877665544'
      },
      {
        pin_id: '123456789012345678',
        save_count: 510,
        repin_count: 92,
        has_explicit_saves: true,
        has_explicit_repins: true,
        reactions: { '1': 11, '13': 4 },
        keyword_id: 10,
        rank_position: 1
      }
    ], { pillar: 'keyword', inTransaction: true });

    assert.equal(result.ok, true);
    assert.equal(result.ingested, 1);

    const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(umpQuery, 'Must execute universal_master_pins batch upsert');
    assert.ok(!umpQuery.values.some((v) => String(v).includes('e1_obfuscated_bad_id')));

    // Symmetric positive update on save_count / repin_count (preserving existing >0 over NULL/0 stubs)
    assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.save_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.save_count/i);
    assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.repin_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.repin_count/i);
    // Monotonic GREATEST on comment_count, share_count, reaction_count
    assert.match(umpQuery.sql, /comment_count\s*=\s*GREATEST\(/i);
    assert.match(umpQuery.sql, /share_count\s*=\s*GREATEST\(/i);
    assert.match(umpQuery.sql, /reaction_count\s*=\s*GREATEST\(/i);
    // Dropped legacy columns first_saved_at / last_resaved_at must not appear in ingestPinsBatch SQL
    assert.equal(
      /\bfirst_saved_at\b|\blast_resaved_at\b/i.test(umpQuery.sql),
      false,
      'ingestPinsBatch must omit dropped first_saved_at and last_resaved_at columns'
    );
    // Removed legacy <100 & >=500 SQL divergence must stay absent
    assert.equal(
      /prev\.save_count\s*<\s*100\s+AND\s+rb\.save_count\s*>=\s*500/i.test(umpQuery.sql),
      false,
      'Removed legacy <100 & >=500 SQL divergence must stay absent'
    );
    // All 10 TOAST blob keys stripped & existing non-empty reactions preserved
    assert.ok(
      umpQuery.sql.includes("ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]"),
      'Upsert must strip all 10 TOAST blob keys from existing metadata'
    );
    assert.ok(
      umpQuery.sql.includes("universal_master_pins.metadata->'reactions' <> '{}'::jsonb"),
      'Upsert must preserve existing non-empty reactions object against empty EXCLUDED reactions'
    );

    const payloadArg = JSON.parse(String(umpQuery.values[0]));
    assert.equal(payloadArg.length, 1);
    assert.equal(payloadArg[0].pin_id, '123456789012345678');
    assert.equal(payloadArg[0].save_count, 510);
    assert.equal(payloadArg[0].clean_domain, 'youtube.com');
    assert.equal(
      payloadArg[0].reaction_count,
      15,
      'Scalar reaction_count must derive from reactions breakdown when top-level reaction_count is omitted'
    );
  });

  it('supports creator_hub pillar and filterQualified gating cleanly', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '223456789012345678', is_inserted: true }];
      }
      return [];
    });
    const recentIso = new Date(Date.now() - 3 * 86400_000).toISOString();
    const res = await ingestPinsBatch(sql, [
      { pin_id: '223456789012345678', save_count: 300, repin_count: 40, created_at_pinterest: recentIso },
      { pin_id: '323456789012345678', save_count: 2, repin_count: 0, created_at_pinterest: recentIso }
    ], 'testcreator', {
      pillar: 'creator_hub',
      filterQualified: true,
      rules: { min_saves: 50, max_age_days: 60 }
    });
    assert.equal(res.ok, true);
    assert.equal(res.filtered, 1);
    assert.equal(res.ingested, 1);
  });
});

describe('04. Universal Pin Dossier, Workspace Isolation, Shared-Snapshot 409 Guards & Annotations Intel', () => {
  it('synthesizes canonical master records, enforces pin workspace ownership, and deletes snapshots with tombstones', async () => {
    const record = synthesizeCanonicalMasterRecord({
      cleanPinId: '444555666777888',
      pin: {
        pin_id: '444555666777888',
        title: 'Pasta &amp; Garlic',
        save_count: 250,
        repin_count: 45,
        clean_domain: 'amazon.com'
      }
    });
    assert.equal(record.pin_id, '444555666777888');
    assert.equal(record.title, 'Pasta &amp; Garlic');

    const sqlOwned = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM universal_master_pins')) {
        return [{
          pin_id: '444555666777888',
          title: 'Pasta & Garlic',
          save_count: 250,
          repin_count: 45,
          clean_domain: 'amazon.com',
          visual_annotations: ['garlic pasta'],
          metadata: {}
        }];
      }
      return [];
    });

    const ownership = await assertPinInWorkspace(sqlOwned, '444555666777888', 1);
    assert.equal(ownership.owned, true);
    assert.equal(ownership.otherWorkspaceCount, 0);

    const dossier = await fetchUniversalPinDossier({ sql: sqlOwned, pinId: '444555666777888', workspaceId: 1 });
    assert.ok(dossier);
    assert.equal(dossier.pin_id, '444555666777888');
    const aliasDossier = await getPinDossier(sqlOwned, '444555666777888', { workspaceId: 1 });
    assert.equal(aliasDossier.pin_id, '444555666777888');

    const sqlUnowned = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces')) return [{ owned: false, other_workspace_count: 1 }];
      return [];
    });
    await assert.rejects(
      () => assertPinInWorkspace(sqlUnowned, '444555666777888', 2),
      (err) => err.status === 404
    );

    const tombSql = createMockSql(() => [{ recorded_date: '2026-01-01', save_count: 200, repin_count: 40 }]);
    await recordDeletedSnapshotTombstone(tombSql, '444555666777888', '2026-01-02');
    await reconcilePinMetricsAfterSnapshotDelete(tombSql, '444555666777888');
    const delOut = await deletePinSnapshotByTarget(tombSql, '444555666777888', '2026-01-02', { workspaceId: 1 });
    assert.ok(delOut);
  });

  it('enforces WS2=404 foreign pin delete, WS1 shared unlinked_only with FOR UPDATE tx + scoped keyword_ignored_pins delete, and 409 PIN_SNAPSHOT_SHARED across pin/creator snapshot deletes', async () => {
    const sharedSql = createMockSql((q, vals) => {
      if (q.includes('WITH pin_workspaces AS')) {
        const wid = Number(vals[vals.length - 1]);
        return wid === 1
          ? [{ owned: true, other_workspace_count: 1 }]
          : [{ owned: false, other_workspace_count: 1 }];
      }
      return [];
    });
    const makePinCtx = (pathname, workspaceId) => ({
      pathname,
      method: 'DELETE',
      request: { headers: new Headers() },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql: sharedSql,
      workspaceId,
      isValidPinId: (id) => /^\d{6,30}$/.test(String(id || '')),
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      invalidateEdgeCache: async () => {},
      buildCanonicalCacheKey,
      redactSecrets: (s) => s
    });

    // WS2 foreign pin -> 404
    const ws2Del = await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976', 2));
    assert.equal(ws2Del.status, 404);

    // WS1 shared pin -> 200 unlinked_only (no UMP delete, FOR UPDATE ran inside tx, kip scoped, CTE covers graph & competitor seeds)
    const ws1Del = await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976', 1));
    assert.equal(ws1Del.status, 200);
    assert.equal(ws1Del.payload.purged, false);
    assert.equal(ws1Del.payload.unlinked_only, true);
    assert.equal(
      sharedSql.calls.some((c) => c.sql.includes('DELETE FROM universal_master_pins')),
      false,
      'Shared pin delete must unlink caller workspace only, never purge universal_master_pins'
    );
    const cteCall = sharedSql.calls.find((c) => c.sql.includes('WITH pin_workspaces AS'));
    assert.ok(
      cteCall && cteCall.sql.includes('FROM candidate_graph_nodes cgn') && cteCall.sql.includes('FROM competitor_seed_pins csp'),
      'pin_workspaces CTE must cover candidate_graph_nodes and competitor_seed_pins'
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
    assert.equal(
      sharedSql.calls.some((c) => c.sql.includes('newborn_candidate_snapshots')),
      false,
      'DELETE /api/pins/:id must not query dropped newborn_candidate_snapshots'
    );

    // Shared pin snapshot / daily-metrics / creator pin-snapshot all fail closed with 409 PIN_SNAPSHOT_SHARED
    const snap409 = await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976/snapshots/2026-11-10', 1));
    assert.equal(snap409.status, 409);
    const dm409 = await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976/daily-metrics/2026-11-10', 1));
    assert.equal(dm409.status, 409);

    const creatorPinSnap409 = await handleCreatorsRoutes({
      pathname: '/api/creators/pin-snapshot',
      method: 'DELETE',
      request: { headers: new Headers(), json: async () => ({}) },
      searchParams: new URLSearchParams('id=2026-11-10&pin_id=1098245059167667976'),
      env: {},
      ctx: null,
      sql: sharedSql,
      workspaceId: 1,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      clampLimit: (v, d) => Number(v) || d,
      buildCanonicalCacheKey,
      getCachedOrFetch: async (_k, fn) => fn(),
      invalidateEdgeCache: async () => {},
      safeWaitUntil: () => {},
      tripPinterestCircuitBreaker: () => {}
    });
    assert.equal(creatorPinSnap409.status, 409);
    assert.equal(creatorPinSnap409.payload.error, 'PIN_SNAPSHOT_SHARED');
  });

  it('parses Pinterest idea URLs, annotation slugs, exact UTC feed update dates, and resolves stored annotations intel', async () => {
    assert.equal(extractIdeaIdFromUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), '912345678');
    assert.equal(extractSlugFromIdeaUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), 'boho-living-room');
    assert.equal(slugifyAnnotationTerm('Boho Living Room!'), 'boho-living-room');
    assert.equal(
      buildIdeasLink({ urlName: 'boho-living-room', annotationId: '912345678', term: 'Boho Living Room' }),
      'https://www.pinterest.com/ideas/boho-living-room/912345678/'
    );
    assert.equal(formatFeedUpdateTime('2026-11-15T12:00:00Z'), 'Nov 15, 2026');
    assert.equal(formatFeedUpdateTime('1970-01-01T00:00:00Z'), null);
    assert.equal(formatFeedUpdateTime(null), null);

    const stored = extractStoredPinAnnotations({
      visual_annotations: ['Boho Living Room'],
      metadata: {
        annotations_with_links: {
          'Boho Living Room': 'https://www.pinterest.com/ideas/boho-living-room/912345678/'
        }
      }
    });
    assert.ok(Array.isArray(stored.items) && stored.items.length >= 1);
    assert.equal(stored.items[0].idea_id, '912345678');
    const intel = await resolveAnnotationsIntel({
      annotations: stored.items,
      fetchInterestFn: async () => ({
        success: true,
        id: '912345678',
        url_name: 'boho-living-room',
        internal_search_count: 15000,
        seo_breadcrumbs: ['Home Decor']
      })
    });
    assert.ok(intel && Array.isArray(intel.annotations));
    assert.equal(intel.resolved_count, 1);
    assert.equal(intel.total_search_volume, 15000);
  });

  it('accepts POST /api/internal/ingest with valid API key and rejects unauthorized calls', async () => {
    const sql = createMockSql(() => [{ pin_id: '555666777888999', is_inserted: true }]);
    const app = makeTestApp({ sql });
    try {
      const unauth = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        payload: { pins: [{ pin_id: '555666777888999' }] }
      });
      assert.equal(unauth.statusCode, 401);

      const ok = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: {
          creator: 'testcreator',
          pins: [{ pin_id: '555666777888999', save_count: 100 }]
        }
      });
      assert.equal(ok.statusCode, 202);
      assert.equal(ok.json().queued, true);
      assert.equal(ok.json().received, 1);
    } finally {
      await app.close();
    }
  });
});
