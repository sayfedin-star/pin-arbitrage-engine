/**
 * tests/helpers/t12-lifecycle-wire-tests.mjs
 *
 * Extracted behavioral tests for Suite 12 Part 1 (Phase 4A.8 Suites 1 & 2):
 * Multi-workspace lifecycle, isolation & guard order + L0 wire-sanitizer
 * prototype/DoS fuzzing, single-pass decode & outbound RETURNING * sweep.
 */

import assert from 'node:assert/strict';

import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizePopularPinsWire,
  sanitizeWireMetadata,
  decodeWireBoardVase,
  decodeWireTextOnce,
  isWireDecoded
} from '../../src/domain/wire-sanitizer.mjs';
import { formatPin } from '../../src/core/pinterest/pin-formatter.mjs';
import {
  reapOrphanedKeywordsAfterUnlink,
  deleteWorkspaceWithOrphanReap
} from '../../src/modules/workspaces/entity-lifecycle.mjs';
import {
  sanitizeCreatorProfileWire,
  deleteCompetitor,
  updateCompetitorStatus
} from '../../src/modules/creators/competitors-seeds-and-admin.mjs';
import {
  toggleFolderCreatorTracking,
  bulkPulseTrackFolderCreators
} from '../../src/modules/keywords/folders-creators.mjs';
import { addKeywordToFolder } from '../../src/modules/keywords/folders-crud.mjs';
import { listWatchlist } from '../../src/modules/workspaces/watchlist-service.mjs';
import {
  decodeSafeOptionalImageUrl,
  synthesizeCanonicalMasterRecord
} from '../../src/modules/pins/dossier-normalizers.mjs';
import { buildHiddenGemsTelemetry } from '../../src/modules/pulse/pulse-payload-builder.mjs';

export const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

export const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export async function runPhase4A8PinDeleteReapTests() {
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
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH caller_links AS|WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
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
}

export async function runPhase4A8FolderCreatorTrackingTests() {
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
}

export async function runPhase4A8ExpansionsAndGuardOrderTests() {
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
    if (/creator_workspaces/i.test(q)) return [{ id: 702, username: 'shared_creator', owned: true, other_workspace_count: 1 }];
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 702, username: 'shared_creator' }];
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
}

export function runPhase4A8WireFuzzAndSinglePassTests() {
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
}

export async function runPhase4A8OutboundReturningSweepTests() {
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

  let globalCreatorMutations = 0;
  const statusSql = createMockSql((q) => {
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 11, username: 'chef', owned: true, other_workspace_count: 0, has_full_sweep: true }];
    }
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 11, username: 'chef' }];
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/UPDATE competitor_profiles/i.test(q)) { globalCreatorMutations++; return []; }
    if (/SELECT \* FROM competitor_profiles/i.test(q)) {
      return [{ id: 11, username: 'chef', is_active: true, avatar_url: 'javascript:alert(1)', website_url: '/bad', display_name: 'A &amp; B', metadata: { avatar_url: 'javascript:alert(2)' } }];
    }
    return [];
  });
  const updated = await updateCompetitorStatus(statusSql, 11, false, { workspaceId: 1 });
  assert.equal(globalCreatorMutations, 0, 'updateCompetitorStatus must not mutate shared competitor_profiles');
  assert.equal(updated.is_active, false);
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
}
