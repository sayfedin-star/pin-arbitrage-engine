/**
 * tests/12-phase-4a8-closure.test.mjs
 *
 * Phase 4A.8 Zero-Trust Audit Closure — Behavioral Regression & Adversarial Probes:
 *   1. Multi-workspace lifecycle & isolation (P1-1 pin-delete creator reap, P1-2 ON CONFLICT DO NOTHING &
 *      non-leaking tracked:false, P1-3 workspace-scoped keyword_expansions & deleteWorkspace guard order,
 *      P2-5 tracking_mode 400 validation, P3-14 non-sole-owner seed-pin cleanup & WS1 unowned allowance).
 *   2. L0 wire-sanitizer prototype/DoS fuzzing, single-pass HTML decoding idempotency, strict absolute
 *      image/destination URLs, and outbound RETURNING * / JSONB sanitization sweep (P1-4, P1-5, P1-6, P2-8, P3-2, P3-4).
 *   3. Option A circuit-breaker scoping, workflow ref & 503 GITHUB_TOKEN_MISSING, Newborn rule_profile
 *      validation, cross-WS ownership on creators/pins/expansions, targeted DELETE /api/newborn/runs,
 *      read-only SERP no-auto-create, and strict non-empty scalar IDs (P2-1..P2-7, P3-1).
 *   4. Static AST gate hardening (CAST/parenthesized ::json/::jsonb, workers/, nested destructuring,
 *      export * dead-export propagation, createRequire/process.getBuiltinModule), board matcher hardening,
 *      and BaseSearchResource scope=boards ZERO_COOKIE routing (P2-9, P3-3, P3-4).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizePopularPinsWire,
  sanitizeWireMetadata,
  decodeWireBoardVase,
  decodeWireTextOnce,
  isWireDecoded
} from '../src/domain/wire-sanitizer.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { resolveEffectiveZoneForUrl } from '../src/core/pinterest/client-transport.mjs';
import {
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
} from '../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import {
  reapOrphanedKeywordsAfterUnlink,
  deleteWorkspaceWithOrphanReap
} from '../src/modules/workspaces/entity-lifecycle.mjs';
import {
  sanitizeCreatorProfileWire,
  deleteCompetitor,
  updateCompetitorStatus
} from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import {
  toggleFolderCreatorTracking,
  bulkPulseTrackFolderCreators
} from '../src/modules/keywords/folders-creators.mjs';
import { addKeywordToFolder } from '../src/modules/keywords/folders-crud.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import {
  decodeSafeOptionalImageUrl,
  synthesizeCanonicalMasterRecord
} from '../src/modules/pins/dossier-normalizers.mjs';
import { buildHiddenGemsTelemetry } from '../src/modules/pulse/pulse-payload-builder.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import {
  inspectRuntimeRawJsonbHygiene,
  inspectTestFileAstHygiene,
  parseModuleInfo
} from '../scripts/lib/dag-ast-hygiene.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-board-matcher.mjs';

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

describe('12. Phase 4A.8 Suite 1 — Multi-Workspace Lifecycle, Isolation & Guard Order (P1-1..P1-3, P2-5, P3-14)', () => {
  it('P1-1: DELETE /api/pins/:pin_id in WS2 reaps orphaned WS2-only creators unlinked from workspace_creator_tracked_pins while preserving shared WS1 creators', async () => {
    const state = {
      creators: [
        { id: 901, username: 'ws2_pin_only_creator', source_folder_id: null },
        { id: 902, username: 'shared_ws1_creator', source_folder_id: 10 }
      ],
      fci: [{ folder_id: 10, workspace_id: 1, competitor_id: 902 }],
      wctp: [
        { workspace_id: 2, competitor_id: 901, pin_id: '900000000901' },
        { workspace_id: 2, competitor_id: 902, pin_id: '900000000901' }
      ],
      folders: [{ id: 10, workspace_id: 1 }]
    };

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/DELETE FROM workspace_creator_tracked_pins/i.test(q)) {
        const wid = Number(vals[0]);
        const pid = String(vals[1]);
        const removed = [];
        state.wctp = state.wctp.filter((row) => {
          if (row.workspace_id === wid && row.pin_id === pid) {
            removed.push({ competitor_id: row.competitor_id });
            return false;
          }
          return true;
        });
        return removed;
      }
      if (/SELECT cp\.id[\s\S]*FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) {
        const ids = (vals[0] || []).map(Number);
        return state.creators.filter((c) => (
          ids.includes(c.id)
          && !state.fci.some((x) => x.competitor_id === c.id)
          && !state.folders.some((f) => f.id === c.source_folder_id)
          && !state.wctp.some((t) => t.competitor_id === c.id)
        )).map((c) => ({ id: c.id }));
      }
      if (/DELETE FROM competitor_profiles WHERE id = ANY/i.test(q)) {
        const ids = (vals[0] || []).map(Number);
        state.creators = state.creators.filter((c) => !ids.includes(c.id));
        return [];
      }
      if (/SELECT id FROM universal_master_pins|DELETE FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '900000000901' }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/pins/900000000901',
        headers: WS_HEADERS(2)
      });
      assert.equal(res.statusCode, 200);
      assert.equal(state.creators.some((c) => c.id === 901), false, 'WS2-only creator unlinked via pin delete must be reaped');
      assert.equal(state.creators.some((c) => c.id === 902), true, 'Shared WS1 creator must survive WS2 pin delete');
    } finally {
      await app.close();
    }
  });

  it('P1-2 & P2-5: toggleFolderCreatorTracking & bulkPulseTrackFolderCreators never overwrite WS1 creator fields, never leak unlinked IDs on tracked:false, and reject invalid tracking_mode (400)', async () => {
    let simulateRace = false;
    let selectCount = 0;
    const sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [];
      if (/FROM competitor_profiles/i.test(q)) {
        selectCount++;
        if (simulateRace && selectCount === 1) return [];
        return [{ id: 501, username: 'ws1_chef', is_active: true }];
      }
      if (/SELECT competitor_id FROM folder_competitor_items/i.test(q)) return [];
      return [];
    });

    // 1. tracked: false on creator not linked to folder 20 returns competitor_id: null (no cross-WS ID leak)
    const unlinkedRes = await toggleFolderCreatorTracking(sql, 20, 'ws1_chef', { tracked: false, workspaceId: 2 });
    assert.equal(unlinkedRes.is_tracked, false);
    assert.equal(unlinkedRes.competitor_id, null);

    // 2. tracked: true on new/raced creator uses ON CONFLICT (username) DO NOTHING (never DO UPDATE clobbering WS1 fields)
    sql.calls.length = 0;
    simulateRace = true;
    selectCount = 0;
    const linkRes = await toggleFolderCreatorTracking(sql, 20, 'ws1_chef', { tracked: true, workspaceId: 2 });
    assert.equal(linkRes.is_tracked, true);
    assert.equal(linkRes.competitor_id, 501);
    const insertCall = sql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.ok(insertCall, 'must issue competitor_profiles insert');
    assert.match(insertCall.sql, /ON CONFLICT \(username\) DO NOTHING/i);
    assert.doesNotMatch(insertCall.sql, /DO UPDATE/i);

    // 3. Invalid tracking_mode rejected with 400 before DB write
    await assert.rejects(
      () => bulkPulseTrackFolderCreators(sql, 20, { usernames: ['ws1_chef'], tracking_mode: 'evil_mode' }, { workspaceId: 2 }),
      (err) => err?.status === 400
    );
  });

  it('P1-3 & P3-14: keyword_expansions deletes stay workspace-scoped, deleteWorkspaceWithOrphanReap guards before mutations, and non-sole-owner deleteCompetitor cleans WS2 seed pins only', async () => {
    // 1. P1-3(A): reapOrphanedKeywordsAfterUnlink scopes DELETE keyword_expansions to workspace_id = wid and NULLs seed_keyword_id for foreign workspaces
    const reapSql = createMockSql((q) => {
      if (/SELECT tk\.id[\s\S]*FROM tracked_keywords tk/i.test(q)) return [{ id: 301 }];
      return [];
    });
    const reaped = await reapOrphanedKeywordsAfterUnlink(reapSql, [301], 2);
    assert.deepEqual(reaped, [301]);
    const delExp = reapSql.calls.find((c) => /DELETE FROM keyword_expansions/i.test(c.sql));
    const updExp = reapSql.calls.find((c) => /UPDATE keyword_expansions\s+SET seed_keyword_id = NULL/i.test(c.sql));
    assert.ok(delExp && /workspace_id\s*=/i.test(delExp.sql), 'keyword_expansions DELETE must be scoped to workspace_id');
    assert.ok(updExp && /workspace_id\s*<>/i.test(updExp.sql), 'foreign keyword_expansions must preserve rows with seed_keyword_id = NULL');

    // 2. P1-3(B): deleteWorkspaceWithOrphanReap with unauthorized ownerUserId returns null with ZERO child DELETEs
    const guardSql = createMockSql((q) => {
      if (/SELECT DISTINCT kfi\.keyword_id/i.test(q)) return [{ id: 301 }];
      if (/SELECT DISTINCT fci\.competitor_id/i.test(q)) return [{ id: 801 }];
      if (/DELETE FROM workspaces/i.test(q)) return [];
      return [];
    });
    const delWsRes = await deleteWorkspaceWithOrphanReap(guardSql, 2, { ownerUserId: 999 });
    assert.equal(delWsRes, null);
    assert.equal(
      guardSql.calls.some((c) => /DELETE FROM (?:keyword_folder_items|folder_competitor_items|workspace_watchlist|workspace_creator_tracked_pins|tracked_keywords|competitor_profiles)/i.test(c.sql)),
      false,
      'Failed DELETE FROM workspaces must NEVER execute child deletes or orphan reaping'
    );

    // 3. P3-14: deleteCompetitor when another workspace still owns the creator cleans WS2 competitor_seed_pins without deleting competitor_profiles
    const sharedDelSql = createMockSql((q) => {
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 702, username: 'shared_creator' }];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      return [];
    });
    const sharedDelRes = await deleteCompetitor(sharedDelSql, 702, { workspaceId: 2 });
    assert.equal(sharedDelRes.deleted, 'shared_creator');
    assert.ok(
      sharedDelSql.calls.some((c) => /DELETE FROM competitor_seed_pins/i.test(c.sql) && /workspace_id/i.test(c.sql)),
      'Non-sole-owner creator delete must clean workspace-scoped competitor_seed_pins'
    );
    assert.equal(
      sharedDelSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)),
      false,
      'Non-sole-owner creator delete must NOT delete shared competitor_profiles row'
    );
  });
});

describe('12. Phase 4A.8 Suite 2 — L0 Wire Sanitizer, Prototype/DoS Fuzz, Single-Pass Decode & Outbound Sweep (P1-4..P1-6, P2-8, P3-2, P3-4)', () => {
  it('P1-4, P1-6 & P2-8: resists hostile toString/valueOf objects & prototype pollution, decodes HTML entities once, and enforces strict absolute image/destination URLs', () => {
    const hostileObj = { toString: 1, valueOf: 1 };
    const pollutedJson = '{"__proto__":{"polluted4a8":true},"constructor":{"prototype":{"pwned4a8":true}},"title":"Tom &amp;amp; Jerry","image_url":"/rel/evil.jpg","avatarUrl":"/rel/av.png","destinationUrl":"/api/admin","websiteUrl":"/internal","images":["/rel.jpg","javascript:alert(1)","//i.pinimg.com/736x/ok.jpg"],"avatars":[["/rel.png","https://i.pinimg.com/75x75/a.jpg"]],"src":"/rel.png","board_url":"/chef/dinner/","idea_url":"/ideas/dinner/123/","url":"/rel/blocked"}';

    // 1. Prototype pollution & strict relative URL rejection
    const pass1 = sanitizeWireMetadata(pollutedJson);
    assert.equal(({}).polluted4a8, undefined, 'Object.prototype must never be polluted');
    assert.equal(({}).pwned4a8, undefined, 'constructor.prototype must never be polluted');
    assert.equal(Object.prototype.hasOwnProperty.call(pass1, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pass1, 'constructor'), false);
    assert.equal(pass1.title, 'Tom &amp; Jerry', 'Single-pass HTML entity decoding must decode &amp;amp; -> &amp; once');
    assert.equal(pass1.image_url, undefined);
    assert.equal(pass1.avatarUrl, undefined);
    assert.equal(pass1.destinationUrl, undefined);
    assert.equal(pass1.websiteUrl, undefined);
    assert.equal(pass1.src, undefined);
    assert.deepEqual(pass1.images, ['https://i.pinimg.com/736x/ok.jpg']);
    assert.deepEqual(pass1.avatars, [['https://i.pinimg.com/75x75/a.jpg']]);
    assert.equal(pass1.board_url, '/chef/dinner/');
    assert.equal(pass1.idea_url, '/ideas/dinner/123/');
    assert.equal(pass1.url, undefined);

    // 2. Idempotent second pass does NOT double-decode 'Tom &amp; Jerry' -> 'Tom & Jerry'
    assert.equal(isWireDecoded(pass1), true);
    const pass2 = sanitizeWireMetadata(pass1);
    assert.equal(pass2.title, 'Tom &amp; Jerry', 'Second sanitizeWireMetadata pass must be single-pass idempotent');

    // 3. Hostile toString/valueOf objects never throw TypeError in board_vase or ideas_pivots
    const vaseOut = decodeWireBoardVase([{ text: hostileObj, link: 'javascript:alert(1)' }, { text: 'Pasta &amp;amp; Wine', link: '/ideas/pasta/1/' }]);
    assert.equal(vaseOut.length, 1);
    assert.equal(vaseOut[0].text, 'Pasta &amp; Wine');
    const vaseOut2 = decodeWireBoardVase(vaseOut);
    assert.equal(vaseOut2[0].text, 'Pasta &amp; Wine');

    const pivotsOut = sanitizeWireMetadata({
      ideas_pivots: [{ id: hostileObj, url: 'javascript:alert(1)', label: 'A &amp;amp; B' }, { id: '12345', url: '/ideas/ok/12345/', label: 'Ok' }]
    });
    assert.equal(pivotsOut.ideas_pivots[0].id, '');
    assert.equal(pivotsOut.ideas_pivots[0].url, '');
    assert.equal(pivotsOut.ideas_pivots[1].id, '12345');

    // 4. P2-8 direct primitives: sanitizeDestinationUrl & decodeSafeOptionalImageUrl reject relative paths
    assert.equal(sanitizeDestinationUrl('/api/workspaces'), '');
    assert.equal(sanitizeDestinationUrl('https://shop.example.com/item?a=1&amp;b=2'), 'https://shop.example.com/item?a=1&b=2');
    assert.equal(decodeSafeOptionalImageUrl('/local/img.jpg'), null);
    assert.equal(decodeSafeOptionalImageUrl('//i.pinimg.com/736x/safe.jpg'), 'https://i.pinimg.com/736x/safe.jpg');
    assert.equal(sanitizeHttpUrl('//evil.example.com/a.jpg', { allowRelative: false }), '');

    // 5. P3-4 pin-formatter: single-pass decode + no outer decodeHtmlEntities before URL sanitizer
    const fp = formatPin({
      id: '900000000101',
      title: 'R &amp;amp; D',
      link: '&amp;#106;avascript:alert(1)',
      image_url: '//i.pinimg.com/736x/a.jpg'
    });
    assert.equal(fp.title, 'R &amp; D');
    assert.equal(fp.link, '');
    assert.equal(fp.image_url, 'https://i.pinimg.com/736x/a.jpg');

    // 6. synthesizeCanonicalMasterRecord & pulse-payload-builder single-pass idempotency
    const master = synthesizeCanonicalMasterRecord({
      pin: { pin_id: '900000000102', title: 'X &amp;amp; Y', board_name: 'B &amp;amp; C', image_url: '/rel/bad.jpg', destination_url: '/rel/bad' },
      cleanPinId: '900000000102'
    });
    assert.equal(master.title, 'X &amp; Y');
    assert.equal(master.image_url, '');
    assert.equal(master.destination_url, '');
    assert.equal(decodeWireTextOnce(master.title, isWireDecoded(master)), 'X &amp; Y');

    const gemMap = new Map([['k1', { board_name: master.board_name, creator_username: 'chef', pin_count: 1, total_velocity: 5, total_saves: 10 }]]);
    const gems = buildHiddenGemsTelemetry({
      boardStatsMap: gemMap,
      vacuumHijackCandidates: [],
      domainlessViralCandidates: [],
      allActivePins: [master],
      activeSerpRows: [],
      creationMethodMap: new Map(),
      colorStatsMap: new Map(),
      domainRollups: [],
      windowParam: '24h'
    });
    assert.equal(gems.winningBoards[0].board_name, 'B &amp; C');
  });

  it('P1-5 & P3-2: sanitizes outbound RETURNING * and JSONB across creator status, watchlist, folder items, and popular_pins', async () => {
    const dirtyProfile = sanitizeCreatorProfileWire({
      id: 11,
      username: 'chef',
      display_name: 'Chef &amp;amp; Co',
      bio: 'Bio &amp;amp; Text',
      avatar_url: '&#106;avascript:alert(1)',
      website_url: '/relative/path',
      metadata: { image_url: 'javascript:alert(2)', safe_img: 'https://i.pinimg.com/736x/x.jpg' }
    });
    assert.equal(dirtyProfile.display_name, 'Chef &amp; Co');
    assert.equal(dirtyProfile.bio, 'Bio &amp; Text');
    assert.equal(dirtyProfile.avatar_url, null);
    assert.equal(dirtyProfile.website_url, null);
    assert.equal(dirtyProfile.metadata.image_url, undefined);

    const statusSql = createMockSql((q) => {
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 11, username: 'chef' }];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/UPDATE competitor_profiles[\s\S]*SET is_active/i.test(q)) {
        return [{ id: 11, username: 'chef', is_active: false, avatar_url: 'javascript:alert(1)', website_url: '/bad', display_name: 'A &amp; B', metadata: { avatar_url: 'javascript:alert(2)' } }];
      }
      return [];
    });
    const updated = await updateCompetitorStatus(statusSql, 11, false, { workspaceId: 1 });
    assert.equal(updated.avatar_url, null);
    assert.equal(updated.website_url, null);
    assert.equal(updated.display_name, 'A & B');
    assert.equal(updated.metadata.avatar_url, undefined);

    const wlSql = createMockSql((q) => {
      if (/FROM campaign_tracked_pins/i.test(q)) {
        return [{ pin_id: '900000000555', folder_id: 5, folder_name: 'Dinner &amp; Drinks', folder_color: '#111', source_type: 'tracked' }];
      }
      if (/FROM workspace_watchlist/i.test(q)) {
        return [{
          id: 1,
          workspace_id: 1,
          entity_type: 'pin',
          entity_key: '900000000555',
          label: 'Pin &amp; Co',
          notes: 'Note &amp; 1',
          metadata: { image_url: 'javascript:alert(1)', safe_url: 'https://example.com' }
        }];
      }
      return [];
    });
    const wl = await listWatchlist(wlSql, { workspaceId: 1 });
    assert.equal(wl.items[0].metadata.image_url, undefined);
    assert.equal(wl.items[0].campaigns[0].folder_name, 'Dinner & Drinks');

    const fkSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, workspace_id: 1, name: 'F', metadata: {} }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) {
        return [{ id: 1, folder_id: 5, keyword_id: 9, notes: 'Pasta &amp; Pizza', metadata: { thumbnail_url: 'javascript:alert(1)' } }];
      }
      return [];
    });
    const addedItem = await addKeywordToFolder(fkSql, 5, 9, 'Pasta &amp; Pizza', { workspaceId: 1 });
    assert.equal(addedItem.notes, 'Pasta & Pizza');
    assert.equal(addedItem.metadata.thumbnail_url, undefined);

    const popOut = sanitizePopularPinsWire(['javascript:alert(1)', '/rel/img.jpg', '//i.pinimg.com/736x/ok.jpg']);
    assert.deepEqual(popOut, ['https://i.pinimg.com/736x/ok.jpg']);
  });
});

describe('12. Phase 4A.8 Suite 3 — Circuit Breaker Option A, Workflow 503, Rule Profiles, Ownership & Strict IDs (P2-1..P2-7, P3-1)', () => {
  it('P2-1 & P2-2: enforces Option A CB scoping (fleet & pure-DB GET non-blocking; direct mode 429 after validation) and returns 503 GITHUB_TOKEN_MISSING + ref forwarding', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000000777', title: 'Pin', metadata: {} }];
      if (/FROM competitor_boards/i.test(q)) return [{ id: 1, board_id: 'b1', name: 'Dinner', url: '/chef/dinner/', metadata: {} }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_baker', is_active: true }];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 50, keyword: 'pasta' }];
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', metadata: {} }];
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
    try {
      await tripPinterestCircuitBreaker({}, 'test_p2_1_open', 60);

      // Fleet-default routes with invalid payloads return 400 (NOT 429) even when CB is OPEN
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/full-sweep', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/build', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);

      // Pure-DB GET routes with ?refresh=true are NEVER blocked by CB
      const pinGet = await app.inject({ method: 'GET', url: '/api/pins/900000000777?refresh=true', headers: WS_HEADERS(1) });
      assert.notEqual(pinGet.statusCode, 429);
      const bdGet = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=chef_baker&board_name=Dinner&refresh=true', headers: WS_HEADERS(1) });
      assert.notEqual(bdGet.statusCode, 429);

      // Direct-mode routes return 429 with X-Circuit-Breaker: OPEN AFTER validation
      for (const req of [
        { method: 'POST', url: '/api/creators/sync', payload: JSON.stringify({ username: 'chef_baker', execution_mode: 'direct' }) },
        { method: 'POST', url: '/api/keywords/sync', payload: JSON.stringify({ keyword_id: 50, execution_mode: 'direct' }) },
        { method: 'POST', url: '/api/pins/900000000777/sync', payload: '{}' },
        { method: 'POST', url: '/api/keywords/trends', payload: JSON.stringify({ term: 'pasta' }) },
        { method: 'POST', url: '/api/keywords/trends/refresh', payload: JSON.stringify({ term: 'pasta' }) },
        { method: 'POST', url: '/api/newborn/discover', payload: JSON.stringify({ seed_keyword: 'pasta', execution_mode: 'direct' }) }
      ]) {
        const res = await app.inject({ ...req, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 429, `${req.url} in direct mode must return 429 when CB is OPEN`);
        assert.equal(res.headers['x-circuit-breaker'], 'OPEN');
      }

      // P2-2: Missing GitHub token returns 503 GITHUB_TOKEN_MISSING across fleet dispatch routes
      const kwDisp = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: WS_HEADERS(1), payload: JSON.stringify({ folder_id: 10 }) });
      assert.equal(kwDisp.statusCode, 503);
      assert.equal(kwDisp.json().error, 'GITHUB_TOKEN_MISSING');

      const crDisp = await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(1), payload: JSON.stringify({ username: 'chef_baker', execution_mode: 'fleet' }) });
      assert.equal(crDisp.statusCode, 503);
      assert.equal(crDisp.json().error, 'GITHUB_TOKEN_MISSING');

      const bpDisp = await app.inject({ method: 'POST', url: '/api/folders/10/creators/bulk-pulse-track', headers: WS_HEADERS(1), payload: JSON.stringify({ usernames: ['chef_baker'], sync_now: true }) });
      assert.equal(bpDisp.statusCode, 503);
      assert.equal(bpDisp.json().error, 'GITHUB_TOKEN_MISSING');

      const nbDisp = await app.inject({ method: 'POST', url: '/api/newborn/fleet-dispatch', headers: WS_HEADERS(1), payload: JSON.stringify({ seed_keyword: 'pasta' }) });
      assert.equal(nbDisp.statusCode, 503);
      assert.equal(nbDisp.json().error, 'GITHUB_TOKEN_MISSING');

      // P2-2: dispatchGitHubWorkflow forwards clean ref in JSON body
      let sentBody = null;
      await withMockedGlobalFetch(async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }, async () => {
        const okRes = await dispatchGitHubWorkflow({ GITHUB_TOKEN: 'ghp_test_token_1234567890' }, {
          workflowFile: 'keyword-intelligence-velocity.yml',
          ref: 'feat/v5-clean-slate',
          inputs: { workspace_id: '1' }
        });
        assert.equal(okRes.ok, true);
        assert.equal(sentBody?.ref, 'feat/v5-clean-slate');
      });
    } finally {
      await resetPinterestCircuitBreaker({});
      await app.close();
    }
  });

  it('P2-3, P2-4, P2-6, P2-7 & P3-1: validates Newborn rule_profile, cross-WS ownership on creators/pins/expansions, targeted DELETE /api/newborn/runs, read-only SERP 404, and strict scalar IDs', async () => {
    let insertedKeywords = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/INSERT INTO tracked_keywords/i.test(q)) { insertedKeywords++; return [{ id: 999 }]; }
      if (/FROM tracked_keywords/i.test(q)) return [];
      if (/WITH pin_workspaces AS/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'actual_chef' }];
      if (/FROM keyword_expansions/i.test(q)) return [];
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        return (fid === 20 && wid === 2) ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
      }
      if (/FROM newborn_runs/i.test(q)) {
        return [{ id: 42, status: 'completed', workspace_id: 2 }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      // P2-3: Malformed profile_id (400) & unknown rule_profile (404) rejected upfront on discover & settings
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_queries: ['pasta'], profile_id: 'bad' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_queries: ['pasta'], rule_profile: 'bogus_profile' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ profile_id: 'bad' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ rule_profile: 'bogus_profile' }) })).statusCode, 404);

      // P2-4: Foreign pin sync (404), foreign creator ID on POST /api/creators (404), foreign expansion route (404)
      assert.equal((await app.inject({ method: 'POST', url: '/api/pins/900000000111/sync', headers: WS_HEADERS(2), payload: '{}' })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ creator_id: 77, username: 'actual_chef' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: WS_HEADERS(2), payload: JSON.stringify({ expansion_ids: [55] }) })).statusCode, 404);

      // P2-6: Targeted DELETE /api/newborn/runs supports run_id / run_ids / folder_id and rejects bad IDs (400) / foreign folder (404)
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs?run_id=bad', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs?folder_id=10', headers: WS_HEADERS(2) })).statusCode, 404);
      const delRun = await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: WS_HEADERS(2), payload: JSON.stringify({ run_ids: [42] }) });
      assert.equal(delRun.statusCode, 200);

      // P2-7: GET /api/keywords/serp-compare with unknown keyword returns 404 and NEVER inserts into tracked_keywords
      const serpRes = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword=nonexistent_kw_xyz', headers: WS_HEADERS(2) });
      assert.equal(serpRes.statusCode, 404);
      assert.equal(insertedKeywords, 0, 'Read-only GET /api/keywords/serp-compare must NEVER auto-create tracked_keywords');

      // P3-1: Strict non-empty scalar IDs rejected with 400
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/bad', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: WS_HEADERS(2), payload: JSON.stringify({ expansion_ids: [1], folder_id: ['20'] }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/pulse/24h?folder_id=abc', headers: WS_HEADERS(2) })).statusCode, 400);
    } finally {
      await app.close();
    }
  });
});

describe('12. Phase 4A.8 Suite 4 — AST Hygiene Gate, Board Matcher & L2 Transport (P2-9, P3-3, P3-4)', () => {
  it('P2-9: AST gate catches CAST/parenthesized ::json/::jsonb, workers/ casts, destructuring exports, export * dead exports, and createRequire/process.getBuiltinModule fs bypasses', async () => {
    const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

    // 1. Raw ::json / ::jsonb / CAST() variants caught, static '{}'::jsonb allowed
    const badSqlCode = [
      'const q1 = sql`SELECT (${x})::jsonb`;',
      'const q2 = sql`SELECT ${x}::json`;',
      'const q3 = sql`SELECT CAST(${x} AS jsonb)`;',
      'const q4 = sql`SELECT CAST((${x}) AS json)`;',
      "const q5 = sql`SELECT ((meta #>> '{}'))::json`;",
      "const ok = sql`SELECT '{}'::jsonb, ${jsonbParam(sql, x)}`;"
    ].join('\n');
    const viols = inspectRuntimeRawJsonbHygiene(parse(badSqlCode), badSqlCode, 'src/sample.mjs');
    assert.equal(viols.length, 5, `Expected exactly 5 violations, got: ${viols.join('; ')}`);

    // 2. Test AST hygiene catches createRequire & process.getBuiltinModule fs bypasses
    const bypass1 = "import { createRequire } from 'node:module'; const r = createRequire(import.meta.url); r('node:fs');";
    const bypass2 = "import { createRequire as mkReq } from 'module'; mkReq(import.meta.url)('fs/promises');";
    const bypass3 = "const m = process.getBuiltinModule('node:fs');";
    const safeTest = "import { mkdtemp, writeFile, rm } from 'node:fs/promises'; export const ok = [mkdtemp, writeFile, rm];";
    assert.equal(inspectTestFileAstHygiene(parse(bypass1), bypass1).hasFsReadViolation, true);
    assert.equal(inspectTestFileAstHygiene(parse(bypass2), bypass2).hasFsReadViolation, true);
    assert.equal(inspectTestFileAstHygiene(parse(bypass3), bypass3).hasFsReadViolation, true);
    assert.equal(inspectTestFileAstHygiene(parse(safeTest), safeTest).hasFsReadViolation, false);

    // 3. Temp synthetic repo: nested destructuring exports + export * barrel dead-export propagation + workers/ raw ::jsonb
    await withTempSyntheticRepo('pae-4a8-dag-', {
      'src/leaf.mjs': 'export const { a: [nestedB, ...nestedC], d = 1, ...restObj } = { a: [1, 2], d: 3, e: 4 }; export const deadOne = 99;\n',
      'src/barrel.mjs': "export * from './leaf.mjs';\n",
      'src/entry.mjs': "import { nestedB, nestedC, d, restObj } from './barrel.mjs'; console.log(nestedB, nestedC, d, restObj);\n",
      'workers/bad-worker.mjs': 'export function run(sql, x) { return sql`SELECT ${x}::json`; }\n'
    }, (rootDir) => {
      const info = parseModuleInfo(`${rootDir}/src/leaf.mjs`);
      assert.ok(info.declaredExports.has('nestedB'));
      assert.ok(info.declaredExports.has('nestedC'));
      assert.ok(info.declaredExports.has('d'));
      assert.ok(info.declaredExports.has('restObj'));
      assert.ok(info.declaredExports.has('deadOne'));

      const report = verifyAcyclicModuleDag(rootDir);
      assert.equal(report.ok, false);
      const leafDead = report.deadExports.find((e) => e.file === 'src/leaf.mjs');
      assert.ok(leafDead && leafDead.exports.includes('deadOne'), 'export * barrel must NOT hide deadOne in src/leaf.mjs');
      assert.equal(leafDead.exports.includes('nestedB'), false, 'Imported destructured export nestedB must be marked used via barrel');
      assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('workers/bad-worker.mjs:')), 'workers/ must be scanned for raw ::json/::jsonb casts');
    });
  });

  it('P3-3 & P3-4: hardens matchesTargetBoard against non-HTTP schemes, IPv4/localhost/port/underscore hosts, %2f/%5c & reserved paths, and routes BaseSearchResource scope=boards to ZERO_COOKIE', () => {
    const board = { board_id: '777', name: 'Dinner: Quick Meals', url: '/chef/dinner-recipes/', username: 'chef' };

    // Valid matches (multi-segment section URL + colon board name + explicit owner)
    assert.equal(matchesTargetBoard(board, ['https://www.pinterest.com/chef/dinner-recipes/weeknight/']), true);
    assert.equal(matchesTargetBoard(board, ['Dinner: Quick Meals']), true);
    assert.equal(matchesTargetBoard({ board_id: '778', name: 'Pasta', url: '', username: 'other_chef' }, ['/chef/pasta/']), false);

    // Adversarial non-board & non-Pinterest tokens MUST all be rejected
    const badTokens = [
      'ftp://pinterest.com/chef/dinner-recipes/',
      'javascript:alert(1)',
      'file:///chef/dinner-recipes/',
      '127.0.0.1/chef/dinner-recipes/',
      'localhost:3000/chef/dinner-recipes/',
      'localhost/chef/dinner-recipes/',
      'evil:8080/chef/dinner-recipes/',
      'bad_sub.evil.com/chef/dinner-recipes/',
      'https://www.pinterest.com/chef%2fother/dinner-recipes/',
      'https://www.pinterest.com/chef%5cother/dinner-recipes/',
      'https://www.pinterest.com/pin/777/',
      'https://www.pinterest.com/search/pins/?q=dinner',
      'https://www.pinterest.com/ideas/dinner-recipes/777/',
      '/_/_/dinner-recipes/',
      '/chef/_saved/'
    ];
    for (const tok of badTokens) {
      assert.equal(matchesTargetBoard(board, [tok]), false, `Adversarial token must be rejected: ${tok}`);
    }

    // P3-4: BaseSearchResource scope=boards routes strictly to ZERO_COOKIE
    assert.equal(
      resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22boards%22%7D%7D', 'AUTH_COOKIE'),
      'ZERO_COOKIE'
    );
    assert.equal(
      resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?scope=boards&q=pasta', 'AUTH_COOKIE'),
      'ZERO_COOKIE'
    );
    assert.equal(
      resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22pins%22%7D%7D', 'AUTH_COOKIE'),
      'AUTH_COOKIE'
    );
  });
});
