/**
 * tests/helpers/t05-shared-keyword-autocomplete-tests.mjs
 *
 * Suite 05: Shared-keyword 409 guards, multi-entity autocomplete, and batch-global-saves rate limiter tests.
 */

import assert from 'node:assert/strict';
import {
  updateAppSettings,
  updateKeywordSettings,
  resolveKeywordBySlug
} from '../../src/modules/keywords/settings.mjs';
import { ignoreAndRemoveSerpPin } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { pruneFolderPins } from '../../src/modules/keywords/folders-crud.mjs';
import {
  AUTOCOMPLETE_MIN_CHARS,
  AUTOCOMPLETE_MAX_QUERY_LEN,
  normalizeAutocompleteQuery,
  resolveKeywordUrl,
  resolveCreatorUrl,
  parseRequestedTypes,
  searchMultiEntityAutocomplete
} from '../../src/modules/search/autocomplete-service.mjs';
import {
  BATCH_GLOBAL_SAVES_MAX_KEYS,
  _resetBatchGlobalSavesRateLimit,
  _getBatchGlobalSavesRateStoreStats,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
} from '../../src/routes/urls-global-saves.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runSharedKeyword409AndPruneTests() {
  // B1: resolveKeywordBySlug(autoCreate=true) scopes SELECT by workspace & links folder atomically
  const b1Sql = createMockSql((q, vals) => {
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      const wid = vals[vals.length - 1];
      return Number(wid) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    if (q.includes('SELECT id') && q.includes('FROM keyword_folders') && q.includes('WHERE workspace_id =')) {
      return Number(vals[0]) === 2 ? [{ id: 202 }] : [];
    }
    if (q.includes('INSERT INTO tracked_keywords')) {
      return [{ id: 101, keyword: 'ws1 soup' }];
    }
    return [];
  });
  const ws2Resolved = await resolveKeywordBySlug(b1Sql, 'ws1-soup', true, { workspaceId: 2 });
  assert.equal(ws2Resolved.id, 101);
  assert.ok(
    b1Sql.calls.some((c) => c.sql.includes('FROM tracked_keywords tk') && c.sql.includes('kf.workspace_id =') && c.values.includes(2))
  );
  assert.ok(
    b1Sql.calls.some((c) => c.sql.includes('INSERT INTO keyword_folder_items') && c.values.includes(202) && c.values.includes(101))
  );

  // POST /api/keywords/sync with WS2 in fleet mode without GITHUB_TOKEN -> 503 GITHUB_TOKEN_MISSING (V6 symmetric workspace_keywords allows folder-less WS2)
  const noFolderSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    if (q.includes('INSERT INTO tracked_keywords')) {
      return [{ id: 101, keyword: 'ws1 soup', canonical_keyword: 'ws1-soup', category: 'Organic Search' }];
    }
    return [];
  });
  const noFolderApp = makeTestApp({ sql: noFolderSql });
  try {
    const syncWs2Res = await noFolderApp.inject({
      method: 'POST',
      url: '/api/keywords/sync',
      headers: {
        'x-api-key': TEST_API_KEY,
        'x-workspace-id': '2',
        'content-type': 'application/json'
      },
      payload: { slug: 'ws1-soup' }
    });
    assert.equal(syncWs2Res.statusCode, 503);
    assert.equal(syncWs2Res.json().error, 'GITHUB_TOKEN_MISSING');
  } finally {
    await noFolderApp.close();
  }

  // B2: V6 apply_to_all & updateKeywordSettings scope mutations strictly to workspace_id on keyword_folder_items & keyword_serp_positions (0 shared tracked_keywords mutations)
  const b2Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('FROM workspace_settings')) return [];
    if (q.includes('other_workspace_count')) return [{ owned: true, other_workspace_count: 1 }];
    if (q.includes('FROM tracked_keywords') && q.includes('LIMIT 1')) return [{ id: 101, keyword: 'shared kw', canonical_keyword: 'shared-kw', category: 'General' }];
    if (q.includes('FROM keyword_serp_positions')) return [{ pin_id: '123456789012' }];
    return [];
  });
  await updateAppSettings(b2Sql, { max_serp_pins: 100, apply_to_all: true }, { workspaceId: 1 });
  const updateKfi = b2Sql.calls.find((c) => c.sql.includes('UPDATE keyword_folder_items'));
  const updateKsp = b2Sql.calls.find((c) => c.sql.includes('UPDATE keyword_serp_positions'));
  assert.ok(updateKfi && updateKfi.sql.includes('WHERE workspace_id =') && updateKfi.values.includes(1));
  assert.ok(updateKsp && updateKsp.sql.includes('WHERE ksp.workspace_id =') && updateKsp.values.includes(1));
  assert.equal(b2Sql.calls.some((c) => c.sql.includes('UPDATE tracked_keywords')), false, 'V6 apply_to_all must never mutate shared tracked_keywords');

  const updatedSharedKw = await updateKeywordSettings(b2Sql, 101, { target_pin_count: 50 }, { workspaceId: 1 });
  assert.equal(updatedSharedKw.target_pin_count, 50);
  assert.equal(b2Sql.calls.some((c) => c.sql.includes('UPDATE tracked_keywords')), false, 'V6 updateKeywordSettings must never mutate shared tracked_keywords');

  const b2App = makeTestApp({ sql: b2Sql });
  try {
    const retiredToggleRes = await b2App.inject({
      method: 'POST',
      url: '/api/keywords/toggle',
      headers: {
        'x-api-key': TEST_API_KEY,
        'x-workspace-id': '1',
        'content-type': 'application/json'
      },
      payload: { id: 101, is_active: false }
    });
    assert.equal(retiredToggleRes.statusCode, 404, 'Retired POST /api/keywords/toggle must return 404');

    const statusSharedRes = await b2App.inject({
      method: 'POST',
      url: '/api/keywords/status',
      headers: {
        'x-api-key': TEST_API_KEY,
        'x-workspace-id': '1',
        'content-type': 'application/json'
      },
      payload: { id: 101, is_active: false }
    });
    assert.equal(statusSharedRes.statusCode, 200, 'V6 POST /api/keywords/status updates strictly caller workspace_keywords/keyword_folder_items');
    assert.equal(b2Sql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql)), false);

    // V6 SERP tombstones are strictly per-workspace (workspace_id, keyword_id, pin_id)
    const ignRes = await ignoreAndRemoveSerpPin(b2Sql, { keywordId: 101, pinId: '1098245059167667976', workspaceId: 1 });
    assert.equal(ignRes.pairs.length, 1);
    const delSerpCall = b2Sql.calls.find((c) => /DELETE FROM keyword_serp_positions/i.test(c.sql));
    assert.ok(delSerpCall && delSerpCall.sql.includes('WHERE workspace_id =') && delSerpCall.values.includes(1));

    const delSerpRes = await b2App.inject({
      method: 'DELETE',
      url: '/api/keywords/44/pins/123456789012',
      headers: {
        'x-api-key': TEST_API_KEY,
        'x-workspace-id': '2'
      }
    });
    assert.equal(delSerpRes.statusCode, 200);
  } finally {
    await b2App.close();
  }

  // pruneFolderPins forwards workspaceId=3 into assertKeywordInWorkspace
  const kwWorkspaceChecks = [];
  const pruneForwardSql = createMockSql((q, vals) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      kwWorkspaceChecks.push({ workspaceId: Number(vals[vals.length - 1]), keywordId: Number(vals[0]) });
      return [{ owned: true, other_workspace_count: 0 }];
    }
    if (/FROM keyword_folders\b/i.test(q)) return [{ id: 12, workspace_id: 3, name: 'WS3 Folder' }];
    if (/FROM keyword_folder_items i/i.test(q)) {
      return [{ keyword_id: 99, pin_id: '555000111222', save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
    }
    if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ keyword_id: 99, pin_id: '555000111222' }];
    return [];
  });
  const pruneOut = await pruneFolderPins(pruneForwardSql, 12, { dry_run: 'false', max_saves: 1 }, { workspaceId: 3 });
  assert.equal(pruneOut.pruned_count, 1);
  assert.ok(kwWorkspaceChecks.some((c) => c.keywordId === 99 && c.workspaceId === 3));

  // V6 POST /api/folders/7/prune-pins tombstones & deletes strictly within caller workspace_id=2 (never affects WS1)
  const sharedFolderPruneSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Shared Folder', workspace_id: 2, metadata: {} }];
    if (/FROM keyword_folder_items i/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
    if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
    return [];
  });
  const folderPruneApp = makeTestApp({ sql: sharedFolderPruneSql });
  try {
    const folderPruneRes = await folderPruneApp.inject({
      method: 'POST',
      url: '/api/folders/7/prune-pins',
      headers: {
        'x-api-key': TEST_API_KEY,
        'x-workspace-id': '2',
        'content-type': 'application/json'
      },
      payload: { dry_run: false, max_saves: 0 }
    });
    assert.equal(folderPruneRes.statusCode, 200);
    const delKsp = sharedFolderPruneSql.calls.find((c) => /DELETE FROM keyword_serp_positions/i.test(c.sql));
    assert.ok(delKsp && delKsp.sql.includes('WHERE workspace_id =') && delKsp.values.includes(2));
  } finally {
    await folderPruneApp.close();
  }
}

export async function runMultiEntityAutocompleteTests() {
  assert.ok(AUTOCOMPLETE_MIN_CHARS >= 1);
  assert.ok(AUTOCOMPLETE_MAX_QUERY_LEN >= 64);
  const norm = normalizeAutocompleteQuery('  Chicken Dinner  ');
  assert.equal(norm.lower, 'chicken dinner');
  assert.match(resolveKeywordUrl({ keyword: 'chicken dinner' }), /\/keywords\/chicken-dinner/);
  assert.match(resolveCreatorUrl('@chef_test'), /chef_test/);
  assert.ok(parseRequestedTypes('keywords,folders').has('folders'));

  const sql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders kf')) {
      return [{ id: 5, name: 'Chicken Dinner', color: '#E11D48', icon: 'folder', keyword_count: 3 }];
    }
    return [];
  });
  const out = await searchMultiEntityAutocomplete(sql, { query: 'chicken', types: 'folders', workspaceId: 1 });
  assert.equal(out.entities.folders.length, 1);
  assert.equal(out.entities.folders[0].type, 'folder');
  assert.equal(out.counts.folders, 1);
}

export function runBatchGlobalSavesRateLimitTests() {
  assert.ok(BATCH_GLOBAL_SAVES_MAX_KEYS >= 20);
  _resetBatchGlobalSavesRateLimit();

  const forgedCheck = verifySameOriginBrowserOrApiRequest(
    { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'forged-key' }) },
    { API_SECRET_KEY: 'real-secret' }
  );
  assert.equal(forgedCheck.allowed, false);

  const validKeyCheck = verifySameOriginBrowserOrApiRequest(
    { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'real-secret' }) },
    { API_SECRET_KEY: 'real-secret' }
  );
  assert.equal(validKeyCheck.allowed, true);

  const sessionModeCheck = verifySameOriginBrowserOrApiRequest(
    { authMode: 'session', url: '/api/urls/batch-global-saves', headers: new Headers() },
    { NODE_ENV: 'production', API_SECRET_KEY: 'real-secret' }
  );
  assert.equal(sessionModeCheck.allowed, true);

  const sameOriginOk = verifySameOriginBrowserOrApiRequest(
    {
      headers: {
        host: 'app.hymum.com',
        origin: 'https://app.hymum.com',
        'sec-fetch-site': 'same-origin'
      },
      fullUrl: 'https://app.hymum.com/api/urls/batch-global-saves',
      url: '/api/urls/batch-global-saves'
    },
    { NODE_ENV: 'production', API_SECRET_KEY: 'secret-key-123' }
  );
  assert.equal(sameOriginOk.allowed, true);

  // Trusted request.ip buckets cleanly and ignores spoofed cf-connecting-ip and X-Forwarded-For headers
  const now = 1_700_000_000_000;
  for (let i = 0; i < 3; i++) {
    const res = enforceBatchGlobalSavesRateLimit(
      {
        ip: '203.0.113.5',
        socket: { remoteAddress: '127.0.0.1' },
        headers: new Headers({
          'cf-connecting-ip': `198.51.100.${i + 1}`,
          'x-forwarded-for': `192.0.2.${i + 1}`
        })
      },
      now + i,
      3,
      50
    );
    assert.equal(res.limited, false);
  }
  const spoofedCfHeader = enforceBatchGlobalSavesRateLimit(
    {
      ip: '203.0.113.5',
      socket: { remoteAddress: '127.0.0.1' },
      headers: new Headers({
        'cf-connecting-ip': '198.51.100.99',
        'x-forwarded-for': '192.0.2.99'
      })
    },
    now + 10,
    3,
    50
  );
  assert.equal(spoofedCfHeader.limited, true, 'Same trusted request.ip must share one bucket ignoring spoofed cf-connecting-ip & X-Forwarded-For');

  // Socket remoteAddress fallback when request.ip is absent ignores spoofed cf-connecting-ip & X-Forwarded-For
  for (let i = 0; i < 3; i++) {
    enforceBatchGlobalSavesRateLimit(
      {
        socket: { remoteAddress: '192.0.2.42' },
        headers: new Headers({
          'cf-connecting-ip': `198.51.100.${20 + i}`,
          'x-forwarded-for': `198.51.100.${20 + i}`
        })
      },
      now + 20 + i,
      3,
      50
    );
  }
  const socketBlocked = enforceBatchGlobalSavesRateLimit(
    {
      socket: { remoteAddress: '192.0.2.42' },
      headers: new Headers({
        'cf-connecting-ip': '198.51.100.250',
        'x-forwarded-for': '198.51.100.250'
      })
    },
    now + 30,
    3,
    50
  );
  assert.equal(socketBlocked.limited, true, 'Socket remoteAddress fallback must ignore spoofed cf-connecting-ip & X-Forwarded-For');
  assert.ok(_getBatchGlobalSavesRateStoreStats().size >= 2);
  _resetBatchGlobalSavesRateLimit();
}
