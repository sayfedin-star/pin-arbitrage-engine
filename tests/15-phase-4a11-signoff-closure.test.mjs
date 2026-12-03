/**
 * Phase 4A.11 Final Sign-Off Closure Regression Suite (`tests/15-phase-4a11-signoff-closure.test.mjs`)
 *
 * Live `app.inject()` and runtime wire/AST verification closing every Stage 1 finding:
 *  - Suite 1: Global non-plain-object JSON body rejection (`[201]`, `null`, `""`, `"{}"`, `"str"`, `123`, `true`)
 *    across Creator, Folder, and Newborn mutating endpoints (both `application/json` and `text/plain`).
 *  - Suite 2: Creator & Folder target/alias closure (`searchParams` forwarding on `tracked-pins/bulk`,
 *    `related-pins/seeds`, and `folders/:id/creators`; `WS1` unowned creator `102` symmetry;
 *    batch+single conflict & ownership-first ordering on `fast-refresh`/`audit-sweep`/`dispatch-crawl`;
 *    presence-aware empty/null `username`, `handle`/`target_account` conflicts, `folder_id: null`,
 *    `DELETE /api/creators/related-pins/seeds` ownership-first `404` & mismatch `400`,
 *    `DELETE /api/creators/pin-snapshot`, and `bulk-remove` batch alias conflicts).
 *  - Suite 3: Newborn target/alias & rule profile closure (`DELETE /api/newborn/runs` conflicting
 *    `run_id`+`runIds` / `run_ids`+`ids`; sibling routes `{ folder_id: '', folderId: 10 }`, `{ settings: [1] }`,
 *    `clusterId` on `cluster/enrich`; `body.settings` & mixed `body` + `body.settings` rule profile validation
 *    across `auto-run`, `discover`, `snowball`, `cluster/hunt`, and `fleet-dispatch`).
 *  - Suite 4: Non-primitive scalar immunity (`competitor_boards.metadata.image_cover_url`,
 *    `competitor_profiles.metadata.account_created_at`, `intraday_snapshots[].recorded_at`, array drop on
 *    scalar/singular URL keys, `pin-pidgets`/`pin-formatter`/`serp-crawler-enrich`), `__proto__` rebuilders,
 *    and Store-Raw / Decode-`1x` across `sync-boards` -> `boards`/`board-detail`/`detail`,
 *    `harvest-live` -> `intersections`, Visual Search HTML fallback, Newborn Cluster `key`/`l1_interest`/`include_terms`,
 *    `sanitizePopularPinsList` non-pin filtering, and `GET /api/keywords` / `serp-compare` `tags[]`.
 *  - Suite 5: `UndiciHeaders` Two-Zone stripping, `/resource//BaseSearchResource` + `?bad=%ZZ&scope=%62oards`
 *    + `\u0062oards` zero-cookie enforcement, WHATWG `[\t\n\r]` dot-segment board matcher defense, and
 *    `dag-ast-hygiene` / `dag-jsonb-hygiene` / `check-module-dag` AST bypass closure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import { Headers as UndiciHeaders } from 'undici';
import {
  TEST_API_KEY,
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';
import { sanitizeWireMetadata } from '../src/domain/wire-sanitizer.mjs';
import { sanitizeParsedJsonBody } from '../src/http/json-body-sanitizer.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import {
  enforceCookieZoneHeaders,
  isBaseSearchBoardsUrl,
  normalizeHeadersToPlainObject,
  resolveEffectiveZoneForUrl
} from '../src/core/pinterest/client-transport.mjs';
import {
  resolveUrlCookieZone,
  normalizeHeadersToPlainObject as normalizeRouterHeaders,
  stripAllCookiesFromHeaders,
  NewbornCookieRouter
} from '../src/modules/newborn/cookie-router.mjs';
import { extractPinAnnotationsDetailed } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import { extractAnnotations } from '../src/core/pinterest/pin-formatter-annotations.mjs';
import {
  formatPin,
  extractCanonicalNumericPinId,
  findPinInTree
} from '../src/core/pinterest/pin-formatter.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { resolveCanonicalPinTitle } from '../src/domain/pin-intelligence.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-board-matcher.mjs';
import { inspectTestFileAstHygiene, inspectRuntimeRawJsonbHygiene } from '../scripts/lib/dag-ast-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid = 2, extra = {}) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json',
  ...extra
});

const DBL = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
const ONCE = 'AT&amp;T &lt;script&gt; &#x27;';
const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};

describe('15. Phase 4A.11 Suite 1 — Global Non-Plain-Object JSON Body Guard', () => {
  it('rejects non-plain-object JSON bodies ([201], null, "", "{}", "str", 123, true) across Creator, Folder & Newborn routes with 400 and 0 writes/dispatches', async () => {
    let writes = 0;
    let dispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        return Number(vals[0]) === 20 && Number(vals[1]) === 2 ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
      }
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
      if (/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
        writes++;
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        dispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        const hostileBodies = ['[201]', '[]', 'null', '""', '"{}"', '"ws1_secret"', '123', 'true', 'false'];
        const routes = [
          { method: 'DELETE', url: '/api/newborn/runs' },
          { method: 'POST', url: '/api/newborn/auto-run' },
          { method: 'POST', url: '/api/newborn/discover' },
          { method: 'POST', url: '/api/newborn/snowball' },
          { method: 'PUT', url: '/api/newborn/settings' },
          { method: 'POST', url: '/api/newborn/runs/clear-empty' },
          { method: 'POST', url: '/api/newborn/fleet-dispatch' },
          { method: 'POST', url: '/api/creators/status?competitor_id=201' },
          { method: 'DELETE', url: '/api/creators?competitor_id=201' },
          { method: 'POST', url: '/api/folders/20/creators/bulk-pulse-track' },
          { method: 'DELETE', url: '/api/folders/20/creators/201' }
        ];
        for (const rt of routes) {
          for (const rawPayload of hostileBodies) {
            const rJson = await app.inject({ ...rt, headers: WS_HEADERS(2), payload: rawPayload });
            assert.equal(rJson.statusCode, 400, `Expected 400 (application/json) for ${rt.method} ${rt.url} payload=${rawPayload}, got ${rJson.statusCode}: ${rJson.body}`);
          }
          const rPlain = await app.inject({
            ...rt,
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'text/plain' },
            payload: '[201]'
          });
          assert.equal(rPlain.statusCode, 400, `Expected 400 (text/plain [201]) for ${rt.method} ${rt.url}, got ${rPlain.statusCode}: ${rPlain.body}`);
        }
        assert.equal(writes, 0, 'Zero DB mutations allowed on rejected non-object payloads');
        assert.equal(dispatches, 0, 'Zero workflow dispatches allowed on rejected non-object payloads');
      });
    } finally {
      await app.close();
    }
  });
});

describe('15. Phase 4A.11 Suite 2 — Creator & Folder Target/Alias Closure (REM-P1-1, REM-P2-2)', () => {
  it('closes query-param forwarding, WS1 unowned creator symmetry, batch+single mixing, empty/null usernames, handle aliases, folder_id: null, and seed/pin-snapshot checks', async () => {
    let mutations = 0;
    let dispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
        if (fid === 10 && wid === 1) return [{ id: 10, workspace_id: 1, name: 'WS1', metadata: {} }];
        return [];
      }
      if (/WITH creator_workspaces/i.test(q)) {
        const cid = Number(vals[0]);
        const wid = Number(vals[vals.length - 1]);
        if (cid === 201 && wid === 2) return [{ owned: true, other_workspace_count: 0 }];
        if (cid === 202 && wid === 2) return [{ owned: true, other_workspace_count: 0 }];
        if (cid === 101 && wid === 1) return [{ owned: true, other_workspace_count: 0 }];
        if (cid === 101 && wid === 2) return [{ owned: false, other_workspace_count: 1 }];
        if (cid === 102 && wid === 1) return [{ owned: false, other_workspace_count: 0 }]; // unowned WS1 creator
        if (cid === 102 && wid === 2) return [{ owned: false, other_workspace_count: 0 }];
        return [{ owned: false, other_workspace_count: 0 }];
      }
      if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles\s+WHERE\s+id\s*=/i.test(q)) {
        const id = Number(vals[0]);
        if (id === 201) return [{ id: 201, username: 'ws2_chef' }];
        if (id === 202) return [{ id: 202, username: 'ws2_baker' }];
        if (id === 101) return [{ id: 101, username: 'ws1_secret' }];
        if (id === 102) return [{ id: 102, username: 'ws1_unowned' }];
        return [];
      }
      if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles\s+WHERE\s+LOWER\(username\)/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        if (u === 'ws2_chef') return [{ id: 201, username: 'ws2_chef' }];
        if (u === 'ws2_baker') return [{ id: 202, username: 'ws2_baker' }];
        if (u === 'ws1_secret') return [{ id: 101, username: 'ws1_secret' }];
        if (u === 'ws1_unowned') return [{ id: 102, username: 'ws1_unowned' }];
        return [];
      }
      if (/SELECT competitor_id, pin_id\s+FROM competitor_seed_pins/i.test(q)) {
        return Number(vals[0]) === 21 && Number(vals[1]) === 2 ? [{ competitor_id: 201, pin_id: '2010000000001' }] : [];
      }
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
        return [{ pin_id: '1020000000001' }];
      }
      if (/INSERT INTO competitor_seed_pins/i.test(q)) {
        return [{ pin_id: '1020000000001' }];
      }
      if (/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
        mutations++;
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        dispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        // P1-A: searchParams forwarding on tracked-pins/bulk, related-pins/seeds, folders/:id/creators
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ username: '@WS1_SECRET' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ mode: 'filter', username: '@WS1_SECRET' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['2010000000001'], username: '@WS1_SECRET' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ mode: 'filter', username: 'ws2_chef' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['2010000000001'], username: 'ws2_chef' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?folder_id=10', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, mode: 'filter' }) })).statusCode, 404);

        // P1-C & P2-F: batch+single mixing & usernames validation
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/fast-refresh?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201] }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/audit-sweep', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], username: 'ws1_secret' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: ['ws2_chef'] }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], competitor_id: 202 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: [], username: 'ws2_chef' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: ['ws2_chef', '   '] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators/bulk-remove', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], creator_ids: [101] }) })).statusCode, 400);

        // P1-D & P2-A & P2-C: empty/null username, handle/target_account conflicts, folder_id: null
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: WS_HEADERS(2), payload: JSON.stringify({ username: '', pin_ids: ['2010000000001'] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: WS_HEADERS(2), payload: JSON.stringify({ username: null, pin_ids: ['2010000000001'] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: '/api/creators/tracked-pins?username=', headers: WS_HEADERS(2) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: '/api/creators/pins?username=', headers: WS_HEADERS(2) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, username: '' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', handle: 'ws1_secret' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', target_account: 'ws1_secret' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', handle: 'ws1_secret' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?handle=ws1_secret', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', folder_id: null }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', folder_id: null, folderId: 20 }) })).statusCode, 400);

        // P2-D & P2-E: pin-snapshot strictness & related-pins/seeds ownership-first ordering
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot?id=2026-01-01', headers: WS_HEADERS(2), payload: JSON.stringify({ snapshot_id: '2026-01-02', pin_id: '2010000000001' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ id: '', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_id: 21, competitor_id: 101, username: 'ws2_chef' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_id: 21, username: 'ws2_baker' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/harvest-live', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 101 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'GET', url: '/api/creators/board-detail?competitor_id=101', headers: WS_HEADERS(2) })).statusCode, 404);

        assert.equal(mutations, 0, 'Zero unauthorized mutations across all rejected creator/folder probes');
        assert.equal(dispatches, 0, 'Zero unauthorized dispatches across all rejected creator probes');

        // P1-B: WS1 unowned creator 102 succeeds on POST tracked-pins/bulk and POST related-pins/seeds (while WS2 gets 404)
        const ws1Bulk = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 102, mode: 'filter' }) });
        assert.equal(ws1Bulk.statusCode, 200, `WS1 must enroll unowned WS1 creator 102, got ${ws1Bulk.statusCode}: ${ws1Bulk.body}`);
        const ws2Bulk = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 102, mode: 'filter' }) });
        assert.equal(ws2Bulk.statusCode, 404, 'WS2 must be blocked (404) from unowned WS1 creator 102');
        const ws1Seed = await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 102, pin_ids: ['1020000000001'] }) });
        assert.equal(ws1Seed.statusCode, 200, `WS1 must add seeds for unowned WS1 creator 102, got ${ws1Seed.statusCode}: ${ws1Seed.body}`);
      });
    } finally {
      await app.close();
    }
  });
});

describe('15. Phase 4A.11 Suite 3 — Newborn Target/Alias & Rule Profile Closure (REM-P2-1, REM-P3-1)', () => {
  it('rejects conflicting run aliases, empty/foreign folder aliases on sibling routes, non-object settings, and bad/conflicting rule profile aliases inside body.settings across all 5 execution routes', async () => {
    let deletes = 0;
    let dispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
        return [];
      }
      if (/FROM newborn_rule_profiles/i.test(q)) {
        const key = String(vals[0] ?? '').toLowerCase();
        const wid = Number(vals[vals.length - 1] ?? 1);
        if (wid === 2 && (key === '201' || key === 'ws2-alpha')) return [{ id: 201, workspace_id: 2, slug: 'ws2-alpha', name: 'Alpha', is_default: false, is_active: true }];
        if (wid === 2 && (key === '202' || key === 'ws2-beta')) return [{ id: 202, workspace_id: 2, slug: 'ws2-beta', name: 'Beta', is_default: false, is_active: true }];
        return [];
      }
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        const cid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (cid === 301 && wid === 2) return [{ id: 301, workspace_id: 2, folder_id: 20, seed_keyword: 'pasta', keywords: [] }];
        return [];
      }
      if (/FROM newborn_runs/i.test(q)) {
        const rid = Number(vals[0]);
        const wid = Number(vals[vals.length - 1]);
        if (rid === 201 && wid === 2) return [{ id: 201, workspace_id: 2, folder_id: 20, status: 'completed' }];
        return [];
      }
      if (/\bDELETE\b/i.test(q)) {
        deletes++;
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        dispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        // Conflicting run aliases on DELETE /api/newborn/runs -> 400
        for (const payload of [
          { run_id: 201, runIds: [202] },
          { run_id: 201, run_ids: [202] },
          { run_ids: [201], ids: [202] },
          { run_id: 201, run_ids: [201, 202] }
        ]) {
          const r = await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
          assert.equal(r.statusCode, 400, `Expected 400 on conflicting DELETE /api/newborn/runs ${JSON.stringify(payload)}, got ${r.statusCode}`);
        }
        // Empty/conflicting folder & cluster aliases + non-object settings across sibling newborn routes
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/auto-run', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: '', folderId: 10 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ query: 'pasta', folder_id: '', folderId: 10 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: WS_HEADERS(2), payload: JSON.stringify({ keywords: ['pasta'], cluster_id: '', clusterId: 105 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: WS_HEADERS(2), payload: JSON.stringify({ cluster_id: 301, id: 302 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/runs/clear-empty', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: null }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: [1] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: null }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/runs?folder_id=', headers: WS_HEADERS(2) })).statusCode, 400);

        // REM-P3-1: Rule profile aliases inside body.settings and mixed body + body.settings across all 5 execution routes
        const execRoutes = [
          { url: '/api/newborn/auto-run', base: {} },
          { url: '/api/newborn/discover', base: { query: 'pasta' } },
          { url: '/api/newborn/snowball', base: { seed_pin_ids: ['900000000001'] } },
          { url: '/api/newborn/cluster/hunt', base: { keywords: ['pasta'] } },
          { url: '/api/newborn/fleet-dispatch', base: { mode: 'auto_cycle' } }
        ];
        for (const rt of execRoutes) {
          assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: { profile_id: '' } }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: { profile_id: 101 } }) })).statusCode, 404);
          assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, profile_id: 201, settings: { profileId: 202 } }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, profile_id: 201, settings: { ruleProfile: 'ws2-beta' } }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: [1] }) })).statusCode, 400);
        }

        assert.equal(deletes, 0, 'Zero deletes allowed on rejected newborn requests');
        assert.equal(dispatches, 0, 'Zero dispatches allowed on rejected newborn requests');
      });
    } finally {
      await app.close();
    }
  });
});

describe('15. Phase 4A.11 Suite 4 — Scalar Immunity, __proto__ Rebuilders & Store-Raw / Decode-1x', () => {
  it('survives hostile JSONB objects in creator detail/boards/board-detail & pin intraday_snapshots, drops arrays on scalar keys, and blocks __proto__ in annotation maps', async () => {
    const badObj = { toString: 1, valueOf: 1 };
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'alice' }];
      if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
        return [{ id: 10, username: 'alice', display_name: 'Alice', metadata: { account_created_at: badObj } }];
      }
      if (/FROM competitor_boards/i.test(q)) {
        return [{ id: 1, competitor_id: 10, board_id: 'b1', name: 'Board', url: '/alice/board/', pin_count: 5, metadata: { image_cover_url: badObj, description: badObj } }];
      }
      if (/FROM universal_master_pins/i.test(q)) {
        return [{
          pin_id: '123456789012345',
          title: 'Safe Pin',
          domain: { a: 1 },
          image_signature: { a: 1 },
          metadata: {
            intraday_snapshots: [{ snapshot_date: '2026-12-01', recorded_at: badObj, save_count: 99 }],
            creator_username: ['array_val'],
            canonical_pin_id: ['array_val'],
            utm_link: ['https://attacker.example/x']
          }
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const rDetail = await app.inject({ method: 'GET', url: '/api/creators/detail?competitor_id=10&refresh=true', headers: WS_HEADERS(1) });
      assert.equal(rDetail.statusCode, 200, `Creator detail must survive hostile metadata: ${rDetail.body}`);
      const rBoards = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=10', headers: WS_HEADERS(1) });
      assert.equal(rBoards.statusCode, 200, `Creator boards must survive hostile metadata: ${rBoards.body}`);
      const rBoardDetail = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=alice&board=Board', headers: WS_HEADERS(1) });
      assert.equal(rBoardDetail.statusCode, 200, `Board detail must survive hostile metadata: ${rBoardDetail.body}`);

      const rPin = await app.inject({ method: 'GET', url: '/api/pins/123456789012345', headers: WS_HEADERS(1) });
      assert.equal(rPin.statusCode, 200, `Pin dossier must survive hostile intraday_snapshots: ${rPin.body}`);
      assert.equal(rPin.body.includes('[object Object]'), false, 'Pin dossier must never emit [object Object]');
      const pinJson = rPin.json();
      assert.equal(pinJson.creative.metadata.creator_username, undefined, 'Array on strict scalar ID key must be dropped');
      assert.equal(pinJson.creative.metadata.canonical_pin_id, undefined, 'Array on canonical_pin_id must be dropped');
      assert.equal(pinJson.creative.metadata.utm_link, undefined, 'Array on singular URL key must be dropped');
    } finally {
      await app.close();
    }

    // Direct wire-sanitizer, pin-formatter & annotation-map __proto__ verification
    const cleanMeta = sanitizeWireMetadata({
      creator_username: ['arr'],
      pin_id: ['arr'],
      utm_link: ['https://example.com'],
      recorded_at: badObj,
      account_created_at: badObj
    }, { parseJson: false });
    assert.equal(cleanMeta.creator_username, undefined);
    assert.equal(cleanMeta.pin_id, undefined);
    assert.equal(cleanMeta.utm_link, undefined);
    assert.equal(cleanMeta.recorded_at, undefined);
    assert.equal(cleanMeta.account_created_at, undefined);

    const formatted = formatPin({ id: '900000000123', link: badObj, board: { id: { a: 1 } }, canonical_pin_id: { a: 1 } });
    assert.equal(formatted.link, '');
    assert.equal(formatted.board_id, null);
    assert.equal(formatted.canonical_pin_id, null);

    const protoAnns = JSON.parse('{"__proto__":{"name":"protoTag","url":"/ideas/x/12345/"},"constructor":"/ideas/c/12345/","prototype":"/ideas/p/12345/","Real Tag":"/ideas/real/99999/"}');
    const det = extractPinAnnotationsDetailed({ pin_join: { annotations_with_links: protoAnns } });
    assert.deepEqual(det.map((a) => a.name), ['Real Tag']);
    const flat = extractAnnotations({ annotations_with_links: protoAnns });
    assert.deepEqual(flat.annotations.map((a) => a.name), ['Real Tag']);
  });

  it('enforces Store-Raw / Decode-1x across sync-boards, harvest-live -> intersections, Visual Search HTML fallback, Clusters, Trends popular_pins filter & Keyword tags', async () => {
    const persistedBoards = [];
    const persistedEdges = [];
    const findJsonArrayParam = (vals) => vals.find((v) =>
      (v && typeof v === 'object' && 'value' in v) ||
      (typeof v === 'string' && v.trim().startsWith('['))
    );
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 10, username: 'alice' }];
      if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) return [{ id: 10, username: 'alice', display_name: DBL, bio: DBL, metadata: {} }];
      if (/INSERT INTO competitor_boards/i.test(q)) {
        const chunk = unwrapJsonb(findJsonArrayParam(vals));
        persistedBoards.length = 0;
        for (const r of (Array.isArray(chunk) ? chunk : [])) persistedBoards.push({ id: 1, competitor_id: 10, ...r });
        return [{ id: 1 }];
      }
      if (/FROM competitor_boards/i.test(q)) return persistedBoards;
      if (/INSERT INTO candidate_graph_nodes/i.test(q)) {
        const chunk = unwrapJsonb(findJsonArrayParam(vals));
        persistedEdges.length = 0;
        for (const e of (Array.isArray(chunk) ? chunk : [])) persistedEdges.push(e);
        return [];
      }
      if (/FROM competitor_seed_pins csp[\s\S]*INNER JOIN candidate_graph_nodes/i.test(q)) {
        if (/SELECT\s+COUNT\(\*\)/i.test(q)) return [{ total: persistedEdges.length }];
        if (/total_nodes/i.test(q)) return [{ total_seeds: 1, total_nodes: persistedEdges.length, unique_candidates: persistedEdges.length, self_nodes: 0, rival_nodes: persistedEdges.length }];
        return persistedEdges.map((e) => ({ ...e, seed_overlap_count: 2 }));
      }
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{
          id: 5, workspace_id: 1, seed_keyword: DBL, l1_interest: DBL,
          include_terms: [DBL], exclude_terms: [DBL],
          idea_page: { key: DBL, related_interests: [{ name: DBL, key: DBL }] },
          keywords: [], discovered_accounts: []
        }];
      }
      if (/FROM tracked_keywords/i.test(q)) {
        return [{
          id: 77, keyword: DBL, slug: 'test-kw', category: DBL, tags: [DBL],
          popular_pins: [
            { pin_id: '960000000777', title: DBL, image_url: 'https://i.pinimg.com/736x/b.jpg', link: '/pin/foo' },
            { foo: 'bar' },
            {}
          ]
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('BoardsResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: [{ id: 'b99', type: 'board', name: DBL, description: DBL, url: '/alice/test-board/', board_vase: [{ text: DBL, link: '/ideas/test/123/' }] }]
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('RelatedModulesResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: [{ id: '950000000999', type: 'pin', title: DBL, pinner: { username: 'rival', full_name: DBL }, images: { '736x': { url: 'https://i.pinimg.com/736x/a.jpg' } } }]
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/pin/970000000099/')) {
          return new Response(`<html><head><meta property="og:title" content="${DBL}"></head><body></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        if (u.includes('BaseSearchResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: { results: [{ id: '970000000100', type: 'pin', title: DBL, images: { '736x': { url: 'https://i.pinimg.com/736x/c.jpg' } } }] }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify([{ term: 'test', counts: [10] }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        // 1. sync-boards -> DB raw (0x) -> GET boards / board-detail / detail exact 1x
        const syncRes = await app.inject({ method: 'POST', url: '/api/creators/sync-boards', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 10, execution_mode: 'direct' }) });
        assert.equal(syncRes.statusCode, 200);
        assert.equal(syncRes.json().boards[0].name, ONCE, 'POST /sync-boards must return 1x decoded board name');
        assert.equal(persistedBoards[0].name, DBL, 'competitor_boards DB must store RAW 0x board name');
        const gBoards = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=10', headers: WS_HEADERS(1) });
        assert.equal(gBoards.json().boards[0].name, ONCE);
        assert.equal(gBoards.json().boards[0].description, ONCE);
        assert.equal(gBoards.json().boards[0].board_vase[0].text, ONCE);

        // 2. harvest-live -> DB raw (0x) -> GET intersections exact 1x
        const harvRes = await app.inject({ method: 'POST', url: '/api/creators/related-pins/harvest-live', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 10, pin_id: '950000000001', execution_mode: 'direct' }) });
        assert.equal(harvRes.statusCode, 200);
        assert.equal(persistedEdges[0].title, DBL, 'candidate_graph_nodes must persist RAW 0x title');
        assert.equal(persistedEdges[0].creator_name, DBL, 'candidate_graph_nodes must persist RAW 0x creator_name');
        const gInter = await app.inject({ method: 'GET', url: '/api/creators/related-pins/intersections?competitor_id=10&min_overlap=1', headers: WS_HEADERS(1) });
        assert.equal(gInter.json().intersections[0].title, ONCE);
        assert.equal(gInter.json().intersections[0].creator_name, ONCE);

        // 3. Visual Search HTML fallback seed_pin.title exact 1x (never 2x)
        const vRes = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=970000000099', headers: WS_HEADERS(1) });
        assert.equal(vRes.statusCode, 200);
        assert.equal(vRes.json().seed_pin.title, ONCE);
        assert.equal(vRes.json().matches[0].title, ONCE);

        // 4. Newborn cluster key / l1_interest / include_terms / exclude_terms exact 1x
        const cRes = await app.inject({ method: 'GET', url: '/api/newborn/clusters/5', headers: WS_HEADERS(1) });
        assert.equal(cRes.statusCode, 200);
        const cl = cRes.json().cluster;
        assert.equal(cl.l1_interest, ONCE);
        assert.equal(cl.include_terms[0], ONCE);
        assert.equal(cl.exclude_terms[0], ONCE);
        assert.equal(cl.idea_page.key, ONCE);
        assert.equal(cl.idea_page.related_interests[0].key, ONCE);

        // 5. Trends GET popular_pins filters non-pin objects & Keywords tags[] exact 1x
        const tRes = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=test-kw', headers: WS_HEADERS(1) });
        assert.equal(tRes.statusCode, 200);
        assert.equal(tRes.json().popular_pins.length, 1, 'Non-pin garbage objects { foo: "bar" } and {} must be filtered out');
        assert.equal(tRes.json().popular_pins[0].title, ONCE);
        assert.equal(tRes.json().popular_pins[0].link, 'https://www.pinterest.com/pin/960000000777/');

        const kwRes = await app.inject({ method: 'GET', url: '/api/keywords', headers: WS_HEADERS(1) });
        assert.equal(kwRes.statusCode, 200);
        assert.equal(kwRes.json().keywords[0].tags[0], ONCE);
      });
    } finally {
      await app.close();
    }
  });
});

describe('15. Phase 4A.11 Suite 5 — Two-Zone UndiciHeaders & Double-Slash, WHATWG Board Matcher & AST Gate', () => {
  it('strips Cookie/X-CSRFToken from UndiciHeaders and plain __proto__ objects, and catches /resource// & partial %XX/\\uXXXX scope=boards', () => {
    const uh = new UndiciHeaders({ Cookie: '_auth=1; _pinterest_sess=secret_undici', 'X-CSRFToken': 'undici_tok', 'X-Custom': 'keep_me' });
    const stripped = enforceCookieZoneHeaders(uh, { zone: 'ZERO_COOKIE' });
    assert.equal(stripped.Cookie, undefined);
    assert.equal(stripped.cookie, undefined);
    assert.equal(stripped['X-CSRFToken'], undefined);
    assert.equal(stripped['x-csrftoken'], undefined);
    assert.equal(stripped['x-custom'] ?? stripped['X-Custom'], 'keep_me');

    const protoObj = JSON.parse('{"__proto__":{"x":1},"constructor":{"y":1},"prototype":{"z":1},"Cookie":"a=b","X-Ok":"1"}');
    const cleanHeaders = enforceCookieZoneHeaders(protoObj, { zone: 'ZERO_COOKIE' });
    assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, 'prototype'), false);
    const cleanTuple = normalizeHeadersToPlainObject([['__proto__', 'bad'], ['constructor', 'bad'], ['X-Safe', 'ok']]);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanTuple, '__proto__'), false);
    assert.equal(cleanTuple['X-Safe'], 'ok');

    for (const boardUrl of [
      'https://www.pinterest.com/resource//BaseSearchResource/get/?scope=boards',
      'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%ZZ&scope=%62oards',
      'https://www.pinterest.com/resource/BaseSearchResource/get/?data={"options":{"scope":"\\u0062oards"}}'
    ]) {
      assert.equal(isBaseSearchBoardsUrl(boardUrl), true, `Must classify as BaseSearch boards: ${boardUrl}`);
      assert.equal(resolveEffectiveZoneForUrl(boardUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
      assert.equal(resolveUrlCookieZone(boardUrl, 'search_pins').zone, 'zero_cookie');
    }
    assert.equal(resolveEffectiveZoneForUrl('https://www.pinterest.com/resource//PinResource/get/?data={}', 'AUTH_COOKIE'), 'ZERO_COOKIE');
    assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource//PinResource/get/?data={}', 'related_modules').zone, 'zero_cookie');
  });

  it('blocks WHATWG [\\t\\n\\r] dot-segment/scheme differentials, ?/#-delimited hosts, and non-primitive tokens in matchesTargetBoard', () => {
    const chefBoard = { url: '/chef/recipes/', username: 'chef', name: 'Recipes' };
    assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\t./chef/recipes/']), false);
    assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\n./chef/recipes/']), false);
    assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\r./chef/recipes/']), false);
    assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/%2\te./chef/recipes/']), false);
    assert.equal(matchesTargetBoard({ url: '/chef/test/', username: 'chef', name: 'javas\tcript:alert(1)' }, ['javas\tcript:alert(1)']), false);
    assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.example.com' }, ['evil.example.com?recipes']), false);
    assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.example.com' }, ['evil.example.com#recipes']), false);
    assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.xn--p1ai' }, ['evil.xn--p1ai']), false);
    assert.equal(matchesTargetBoard(chefBoard, [{ toString: 1, valueOf: 1 }]), false);
    assert.equal(matchesTargetBoard({ url: null, username: '', name: 'Holiday Baking', slug: 'xmas-treats' }, ['xmas-treats']), true);
  });

  it('catches CASE/chained raw ::jsonb casts, template-literal/indirect fs bypasses, .js test files, and unreferenced pure export * barrels', async () => {
    const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const badSql = [
      "export const a = (sql, x) => sql`SELECT (CASE WHEN true THEN ${x} ELSE '{}' END)::jsonb`;",
      "export const b = (sql, x) => sql`SELECT CAST((CASE WHEN true THEN ${x} ELSE '{}' END) AS jsonb)`;",
      'export const c = (sql, x) => sql`SELECT (${x}::text)::jsonb`;'
    ].join('\n');
    assert.equal(inspectRuntimeRawJsonbHygiene(parse(badSql), badSql, 'src/probe.mjs').length, 3);

    const goodSql = [
      "export const ok1 = (tx, val, f) => tx`SELECT CASE WHEN ${f} THEN ${val} ELSE '{}'::jsonb END`;",
      'export const ok2 = (sql, ids) => sql`SELECT * FROM t WHERE id = ANY(${ids}::bigint[])`;'
    ].join('\n');
    assert.equal(inspectRuntimeRawJsonbHygiene(parse(goodSql), goodSql, 'src/ok.mjs').length, 0);

    for (const bypass of [
      'const fs = await import(`node:fs`);',
      "const m = await import('node:module'); m._load('fs');",
      "(0, process.getBuiltinModule)('fs');",
      "process.getBuiltinModule.call(process, 'fs');",
      "Reflect.apply(process.getBuiltinModule, process, ['fs']);",
      "const [p] = [process]; p.getBuiltinModule('fs');"
    ]) {
      assert.equal(inspectTestFileAstHygiene(parse(bypass), bypass).hasFsReadViolation, true, `Must catch test fs bypass: ${bypass}`);
    }

    await withTempSyntheticRepo('pae-4a11-dag-', {
      'package.json': '{"type":"module"}\n',
      'src/leaf.mjs': 'export const a = 1;\n',
      'src/dead-barrel.mjs': "export * from './leaf.mjs';\n",
      'src/app.mjs': "import { a } from './leaf.mjs'; console.log(a);\n",
      'tests/sneaky.js': 'export const run = async () => await import(`node:fs`);\n'
    }, async (tmpRoot) => {
      const rep = verifyAcyclicModuleDag(tmpRoot);
      assert.equal(rep.ok, false);
      assert.ok(rep.deadExports.some((d) => d.file === 'src/dead-barrel.mjs'), 'Unreferenced pure export * barrel must be flagged');
      assert.ok(rep.testReadFileSyncViolations.includes('tests/sneaky.js'), '.js test file template-literal fs import must be flagged');
    });
  });
});

describe('15. Phase 4A.11 Suite 6 — Stage 2B Closure (HTML-Entity __proto__, Parser/Route Scalar Immunity & P3-1..4)', () => {
  it('P2-1: blocks HTML-entity-encoded __proto__/constructor/prototype keys in sanitizeAnnotationLinkMap and rich_metadata', () => {
    const out = sanitizeWireMetadata({
      annotations_with_links: {
        '&#95;&#95;proto&#95;&#95;': { url: '/ideas/x/123/', polluted: true },
        '&#99;onstructor': '/ideas/c/456/',
        '&#112;rototype': '/ideas/p/789/',
        'Valid Tag': '/ideas/ok/999/'
      }
    }, { parseJson: false });
    assert.equal(Object.getPrototypeOf(out.annotations_with_links), Object.prototype);
    assert.equal(out.annotations_with_links.polluted, undefined);
    assert.deepEqual(Object.keys(out.annotations_with_links), ['Valid Tag']);

    const pinProtoRich = formatPin({
      id: '900000000123',
      rich_metadata: JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","title":"Safe Title","url":"https://example.com/a"}')
    });
    assert.equal(Object.prototype.hasOwnProperty.call(pinProtoRich.rich_metadata, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(pinProtoRich.rich_metadata, 'constructor'), false);
    assert.equal(pinProtoRich.rich_metadata.title, 'Safe Title');
  });

  it('P2-2: survives hostile non-primitive objects across Pidgets, SERP enrich, pin-intelligence, pin-formatter, and creator POST routes (400 not 500)', async () => {
    const badObj = { toString: 1, valueOf: 1 };
    const throwObj = { [Symbol.toPrimitive]() { throw new TypeError('boom'); } };

    // 1. Pidgets batch must NOT abort chunk when one pin has hostile pinner/saves/domain
    await withMockedGlobalFetch(async () => new Response(JSON.stringify({
      data: [
        { id: '900000000111', save_count: badObj, domain: { a: 1 }, pinner: { username: badObj, follower_count: badObj } },
        { id: '900000000222', save_count: 42, title: 'Clean Neighbor' }
      ]
    }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      const batch = await fetchPinsBatchFromPidgets(['900000000111', '900000000222']);
      assert.equal(batch.ok, true);
      assert.equal(batch.failedChunks, 0);
      assert.equal(batch.get('900000000111').domain, '');
      assert.equal(batch.get('900000000222').saves, 42);
    });

    // 2. pin-intelligence & serp-crawler-enrich must survive hostile objects without throwing
    assert.equal(resolveCanonicalPinTitle({ id: '900000000555', title: 'T', domain: badObj, creator_username: throwObj }), 'Pin #9000000005');
    const serp = buildPreparedSerpPins({
      rawResults: [{ type: 'pin', id: '900000000555', title: 'T', link: throwObj, domain: badObj, save_count: badObj, description: { a: 1 } }],
      keywordText: 'pasta',
      targetCount: 10,
      excludeBoardsAndSuggestions: true,
      excludePromoted: true,
      excludeIgnoredPins: false,
      ignoredPinSet: new Set(),
      existingDisplacedMap: new Map(),
      immediateMap: new Map(),
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      globalSavesMap: new Map(),
      globalRepinsMap: new Map()
    });
    assert.equal(serp.preparedPins.length, 1);

    // 3. pin-formatter & pin-formatter-annotations
    assert.equal(extractCanonicalNumericPinId({ pin_id: badObj, id: '900000000123' }), '900000000123');
    const found = findPinInTree({ items: [{ id: badObj }, { id: '900000000123', title: 'ok' }] }, '900000000123');
    assert.equal(found?.title, 'ok');
    const anns = extractAnnotations({ annotations_with_links: [{ name: 'Pasta', idea_id: badObj }, { name: 'Soup', idea_id: { a: 1 } }] });
    assert.equal(anns.annotations[0].idea_id, null);
    assert.equal(anns.annotations[1].idea_id, null);

    // 4. Live HTTP 400 (never 500) on POST harvest-live & board-detail(/sync) with hostile JSON object fields
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) return Number(vals[0]) === 201 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
      if (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
      return [];
    });
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const rHarv = await app.inject({ method: 'POST', url: '/api/creators/related-pins/harvest-live', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, pin_id: badObj }) });
      assert.equal(rHarv.statusCode, 400);
      const rBd1 = await app.inject({ method: 'POST', url: '/api/creators/board-detail', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, board: badObj }) });
      assert.equal(rBd1.statusCode, 400);
      const rBd2 = await app.inject({ method: 'POST', url: '/api/creators/board-detail/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, board: badObj }) });
      assert.equal(rBd2.statusCode, 400);
      const rCookie = await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, cookie: badObj }) });
      assert.equal(rCookie.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it('P3-1..4: enforces rule-profile conflict 400 before 404, cookie-router-ssr proto strip & /pin//, non-primitive board matcher, and multi-interpolation CASE/COALESCE ::jsonb', async () => {
    // P3-1: conflicting same-category rule profile aliases return 400 BEFORE DB 404 across all 5 execution routes
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM newborn_rule_profiles/i.test(q)) {
        return Number(vals[0]) === 201 && Number(vals[1]) === 2 ? [{ id: 201, slug: 'ws2-alpha' }] : [];
      }
      return [];
    });
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      for (const ep of ['/api/newborn/auto-run', '/api/newborn/discover', '/api/newborn/snowball', '/api/newborn/cluster/hunt', '/api/newborn/fleet-dispatch']) {
        const extra = ep === '/api/newborn/cluster/hunt' ? { keywords: ['pasta'] } : {};
        const rNum = await app.inject({ method: 'POST', url: ep, headers: WS_HEADERS(2), payload: JSON.stringify({ ...extra, profile_id: 101, profileId: 201 }) });
        assert.equal(rNum.statusCode, 400, `${ep} numeric alias conflict must return 400 before 404`);
        const rSlug = await app.inject({ method: 'POST', url: ep, headers: WS_HEADERS(2), payload: JSON.stringify({ ...extra, profile: 'ws1-secret', rule_profile: 'ws2-alpha' }) });
        assert.equal(rSlug.statusCode, 400, `${ep} slug alias conflict must return 400 before 404`);
      }
    } finally {
      await app.close();
    }

    // P3-2: cookie-router-ssr forbidden keys & /pin//<id>/ double-slash parity
    const cleanSsr = normalizeRouterHeaders(JSON.parse('{"__proto__":"bad","constructor":"bad","prototype":"bad","safe":"ok"}'));
    assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, 'prototype'), false);
    assert.equal(cleanSsr.safe, 'ok');
    assert.equal(resolveUrlCookieZone('https://www.pinterest.com/pin//1234567890/', 'related_modules').zone, 'zero_cookie');

    // P3-3: bare non-array & mixed non-primitive board tokens never act as wildcard true
    const board = { url: '/chef/recipes/', username: 'chef', name: 'Recipes' };
    assert.equal(matchesTargetBoard(board, { toString: 1, valueOf: 1 }), false);
    assert.equal(matchesTargetBoard(board, [{ toString: 1, valueOf: 1 }, '']), false);
    assert.equal(matchesTargetBoard(board, [{ toString: 1, valueOf: 1 }, null]), false);
    assert.equal(matchesTargetBoard(board, []), true);

    // P3-4: multi-interpolation CASE ... END::jsonb & COALESCE(${x}, ${y})::jsonb caught with 0 false positives
    const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const multiBad = [
      'export const m1 = (sql, x, y) => sql`SELECT (CASE WHEN true THEN ${x} ELSE ${y} END)::jsonb`;',
      'export const m2 = (sql, x, y) => sql`SELECT COALESCE(${x}, ${y})::jsonb`;'
    ].join('\n');
    assert.ok(inspectRuntimeRawJsonbHygiene(parse(multiBad), multiBad, 'src/multi.mjs').length >= 2);
    const multiGood = "export const g1 = (tx, f, val) => tx`SELECT CASE WHEN ${f} THEN ${val} ELSE '{}'::jsonb END, COALESCE(${val}, '{}'::jsonb)`;";
    assert.equal(inspectRuntimeRawJsonbHygiene(parse(multiGood), multiGood, 'src/good.mjs').length, 0);
  });
});

describe('15. Phase 4A.11 Suite 7 — Stage 2C Closure (Tuple Headers Zero-Cookie, NUL/Entity Proto, Route 500s & CAST Expr)', () => {
  it('P2-A & P2-B & P3-A..B: strips tuple Cookie/CSRF on ZONE_ZERO_COOKIE, blocks NUL/&#0; proto keys, strips seo_related_interests proto, and catches CAST(x || y AS jsonb)', async () => {
    const strippedTuple = stripAllCookiesFromHeaders([
      ['__proto__', 'bad'], ['constructor', 'bad'], ['prototype', 'bad'],
      ['Cookie', 'sec'], ['X-CSRFToken', 'tok'], ['X-Keep', 'ok']
    ]);
    assert.deepEqual(strippedTuple, { 'X-Keep': 'ok' });

    let capturedHeaders = null;
    const router = new NewbornCookieRouter({
      fetchImpl: async (_url, opts) => {
        capturedHeaders = opts?.headers || {};
        return new Response(JSON.stringify({ resource_response: { data: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    await router.requestJson('https://www.pinterest.com/resource/PinResource/get/?data={}', {
      extraHeaders: [['Cookie', '_auth=1; _pinterest_sess=LEAK'], ['X-CSRFToken', 'TOK'], ['X-Custom', 'keep-me']]
    });
    const wireStr = JSON.stringify(capturedHeaders);
    assert.equal(wireStr.includes('LEAK'), false, 'Tuple Cookie must never leak in ZONE_ZERO_COOKIE wire headers');
    assert.equal(wireStr.includes('TOK'), false, 'Tuple X-CSRFToken must never leak in ZONE_ZERO_COOKIE wire headers');
    assert.equal(capturedHeaders['X-Custom'], 'keep-me');

    const cleanedAnn = sanitizeWireMetadata({
      annotations_with_links: {
        '\u0000__proto__': '/ideas/null/6/',
        '&#0;__proto__': '/ideas/nullent/7/',
        '&#95;&#95;proto&#95;&#95;\u0000': '/ideas/nulltrail/8/',
        'Valid Tag': '/ideas/ok/9/'
      }
    }, { parseJson: false });
    assert.deepEqual(Object.keys(cleanedAnn.annotations_with_links), ['Valid Tag']);

    const pinSeo = formatPin({
      id: '900000000123',
      seo_related_interests: [JSON.parse('{"__proto__":{"polluted":true},"name":"Baking","url":"/ideas/baking/1/"}')]
    });
    assert.equal(Object.prototype.hasOwnProperty.call(pinSeo.seo_related_interests[0], '__proto__'), false);
    assert.equal(pinSeo.seo_related_interests[0].name, 'Baking');

    const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const castConcat = 'export const q = (sql, x, y) => sql`SELECT CAST(${x} || ${y} AS jsonb)`;';
    assert.ok(inspectRuntimeRawJsonbHygiene(parse(castConcat), castConcat, 'src/cast-concat.mjs').length >= 1);
  });

  it('P2-C: rejects hostile { toString: 1, valueOf: 1 } objects across Creator, Folder & Newborn routes with 400 (0 HTTP 500s, 0 choice bypasses)', async () => {
    const badObj = { toString: 1, valueOf: 1 };
    let dispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return Number(vals[0]) === 20 && Number(vals[1]) === 2 ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
      return [];
    });
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        dispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        const cases = [
          { method: 'POST', url: '/api/creators/dispatch-crawl', payload: { competitor_id: 201, crawl_mode: badObj }, expect: 400 },
          { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: badObj }, expect: 400 },
          { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: 'ids', pin_ids: [badObj] }, expect: 400 },
          { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: 'filter', filters: { q: badObj, link_state: badObj, board_id: badObj, min_saves: badObj } }, expect: 200 },
          { method: 'POST', url: '/api/folders/20/creators/bulk-pulse-track', payload: { cookie: badObj }, expect: 400 },
          { method: 'POST', url: '/api/folders/20/tracked-pins', payload: { pin_ids: ['2010000000001'], source_type: badObj }, expect: 400 },
          { method: 'POST', url: '/api/folders/20/tracked-pins', payload: { pin_ids: [badObj] }, expect: 400 },
          { method: 'POST', url: '/api/folders/20/creators', payload: { username: 'ws2_chef', action: badObj }, expect: 400 },
          { method: 'DELETE', url: '/api/newborn/runs', payload: { run_id: badObj }, expect: 400 },
          { method: 'POST', url: '/api/newborn/runs/bulk-delete', payload: { run_id: badObj }, expect: 400 },
          { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: { mode: badObj }, expect: 400 },
          { method: 'POST', url: '/api/newborn/cluster/build', payload: { seed_keyword: badObj }, expect: 400 },
          { method: 'POST', url: '/api/newborn/snowball', payload: { pin_id: badObj }, expect: 400 },
          { method: 'POST', url: '/api/newborn/cluster/hunt', payload: { keywords: [{ keyword: badObj }] }, expect: 400 },
          { method: 'POST', url: '/api/keywords/dispatch-workflow', payload: { crawl_scope: badObj }, expect: 400 },
          { method: 'POST', url: '/api/workspaces/cookie', payload: { cookie: badObj }, expect: 400 }
        ];
        for (const c of cases) {
          const r = await app.inject({ method: c.method, url: c.url, headers: WS_HEADERS(2), payload: JSON.stringify(c.payload) });
          assert.equal(r.statusCode, c.expect, `${c.method} ${c.url} expected ${c.expect}, got ${r.statusCode}: ${r.body}`);
        }
        assert.equal(dispatches, 0, 'Zero workflow dispatches on rejected hostile payloads');
      });
    } finally {
      await app.close();
    }
  });
});

describe('15. Phase 4A.11 Suite 8 — Stage 2D Class-Wide Body Sanitizer, All 24 NEW-P2-1 Routes, NEW-P3-1 & NEW-P3-2', () => {
  it('sanitizeParsedJsonBody strips own proto and non-function coercion keys while preserving plain-object shape', () => {
    const raw = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":1},"prototype":1,"name":{"toString":1,"valueOf":1,"toLocaleString":2},"list":[{"toString":1,"ok":"yes"}]}');
    const clean = sanitizeParsedJsonBody(raw);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(clean, 'prototype'), false);
    assert.equal(typeof clean.name, 'object');
    assert.deepEqual(Object.keys(clean.name), []);
    assert.equal(String(clean.name), '[object Object]');
    assert.deepEqual(clean.list, [{ ok: 'yes' }]);
  });

  it('NEW-P2-1: enforces 0 HTTP 500s and 0 [object Object] across all 24 mutating route/field pairs', async () => {
    const coerceObj = { toString: 1, valueOf: 1 };
    const plainObj = { a: 1 };
    let dispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) {
        if (/WHERE id =/i.test(q)) return WORKSPACES_FIXTURE.filter((w) => w.id === Number(vals[0]));
        return WORKSPACES_FIXTURE;
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, default_serp_top_n: 20, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {}, rule_profiles: [], cookie_health: 'missing' }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return Number(vals[0]) === 20 && Number(vals[1]) === 2
          ? [{ id: 20, workspace_id: 2, name: 'WS2', serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }]
          : [];
      }
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 55, workspace_id: 2, folder_id: 20, seed_keyword: 'pasta', country: 'US', keywords: [{ keyword: 'pasta', volume_enriched: true, volume: 100 }], exclude_terms: [], idea_page: {}, metadata: {} }];
      }
      if (/FROM newborn_rule_profiles/i.test(q)) {
        return [{ id: 201, workspace_id: 2, slug: 'ws2-rule', name: 'WS2 Rule', description: '', is_default: false, is_active: true, folder_id: 20, surfaces_config: {}, qualification_config: {}, automation_config: {} }];
      }
      return [];
    });
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        dispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        const cases = [
          ['POST', '/api/folders/20/newborn-inbox/promote', { mode: 'filter', filters: { q: coerceObj, min_saves: coerceObj, stage: coerceObj } }, 200],
          ['POST', '/api/folders/20/newborn-inbox/discard', { mode: 'filter', filters: { q: coerceObj, min_saves: coerceObj, stage: coerceObj } }, 200],
          ['POST', '/api/folders', { name: coerceObj }, 400],
          ['POST', '/api/folders', { name: plainObj }, 400],
          ['PATCH', '/api/folders/20', { status: coerceObj }, 400],
          ['PATCH', '/api/folders/20', { name: coerceObj }, 400],
          ['PATCH', '/api/folders/20', { name: plainObj }, 400],
          ['POST', '/api/newborn/discover', { query: coerceObj }, 400],
          ['POST', '/api/newborn/discover', { seed_queries: [coerceObj] }, 400],
          ['POST', '/api/newborn/rules', { name: 'ValidName', slug: coerceObj }, 400],
          ['POST', '/api/newborn/rules', { name: coerceObj }, 400],
          ['PATCH', '/api/newborn/rules/201', { name: coerceObj }, 400],
          ['PATCH', '/api/newborn/rules/201', { name: plainObj }, 400],
          ['POST', '/api/newborn/launchpad', { country: coerceObj }, 400],
          ['POST', '/api/newborn/launchpad', { country: plainObj }, 400],
          ['POST', '/api/folders/items', { folder_id: 20, keyword_id: coerceObj }, 400],
          ['POST', '/api/folders/20/items', { keyword_id: coerceObj }, 400],
          ['POST', '/api/folders/20/items', { keywords: [{ keyword: coerceObj }] }, 400],
          ['POST', '/api/folders/20/domains', { domain: coerceObj }, 400],
          ['POST', '/api/folders/20/domains', { domain: 'example.com', notes: coerceObj }, 400],
          ['POST', '/api/folders/20/prune-pins', { scope: coerceObj, dry_run: true }, 400],
          ['POST', '/api/keywords', { keyword: coerceObj }, 400],
          ['DELETE', '/api/keywords', { id: coerceObj }, 400],
          ['DELETE', '/api/keywords', { keyword: coerceObj }, 400],
          ['DELETE', '/api/keywords', { keyword: plainObj }, 400],
          ['POST', '/api/keywords/trends', { term: coerceObj }, 400],
          ['POST', '/api/keywords/trends', { term: 'pasta', country: coerceObj }, 400],
          ['POST', '/api/keywords/trends/refresh', { term: plainObj, country: 'US' }, 400],
          ['POST', '/api/newborn/cluster/enrich', { cluster_id: 55, batch_limit: coerceObj }, 400],
          ['POST', '/api/newborn/promote', { pin_ids: [coerceObj] }, 400],
          ['POST', '/api/newborn/candidates/stage', { pin_ids: [coerceObj], stage: 'discovered' }, 400],
          ['POST', '/api/newborn/candidates/stage', { pin_ids: ['900000000001'], stage: coerceObj }, 400],
          ['PATCH', '/api/newborn/candidates/900000000001', { stage: coerceObj }, 400],
          ['POST', '/api/newborn/candidates/fetch-accounts', { pin_ids: [coerceObj] }, 400],
          ['POST', '/api/domains/enrich-age', { domain: coerceObj }, 400],
          ['POST', '/api/domains/enrich-ads', { domain: coerceObj }, 400],
          ['POST', '/api/workspaces', { name: coerceObj }, 400],
          ['POST', '/api/workspaces', { name: plainObj }, 400],
          ['PATCH', '/api/workspaces/2', { name: coerceObj }, 400],
          ['PUT', '/api/workspaces/settings', { execution_mode: coerceObj }, 400],
          ['PUT', '/api/workspaces/settings', { execution_mode: plainObj }, 400],
          ['POST', '/api/cache/invalidate', { folder_id: coerceObj }, 400],
          ['POST', '/api/cache/invalidate', { scope: plainObj }, 400],
          ['POST', '/api/cache/invalidate', { event: plainObj }, 400]
        ];
        for (const [method, url, payload, expected] of cases) {
          const r = await app.inject({ method, url, headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
          assert.equal(r.statusCode, expected, `${method} ${url} expected ${expected}, got ${r.statusCode}: ${r.body}`);
          assert.equal(String(r.body || '').includes('[object Object]'), false, `${method} ${url} must not leak [object Object]`);
        }
        assert.equal(dispatches, 0, 'Zero outbound fetches/dispatches across all rejected NEW-P2-1 probes');
      });
    } finally {
      await app.close();
    }
  });

  it('NEW-P3-1 & NEW-P3-2: catches parenthesized/commented ::jsonb casts and strips lone-surrogate/NUL proto keys', () => {
    const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const parenConcat = 'export const q = (sql, x) => sql`SELECT (${x} || \'{}\')::jsonb`;';
    const blockComment = 'export const q = (sql, x) => sql`SELECT ${x} /* comment */ ::jsonb`;';
    const lineComment = 'export const q = (sql, x) => sql`SELECT ${x} -- comment\n::jsonb`;';
    assert.ok(inspectRuntimeRawJsonbHygiene(parse(parenConcat), parenConcat, 'src/paren.mjs').length >= 1);
    assert.ok(inspectRuntimeRawJsonbHygiene(parse(blockComment), blockComment, 'src/comment.mjs').length >= 1);
    assert.ok(inspectRuntimeRawJsonbHygiene(parse(lineComment), lineComment, 'src/line-comment.mjs').length >= 1);

    const rawWire = JSON.parse('{"annotations_with_links":{"\\uD800__proto__":"/ideas/1/","Valid Tag":"/ideas/2/"},"\\uD800__proto__":{"evil":1}}');
    const cleanWire = sanitizeWireMetadata(rawWire, { parseJson: false });
    assert.deepEqual(Object.keys(cleanWire), ['annotations_with_links']);
    assert.deepEqual(Object.keys(cleanWire.annotations_with_links), ['Valid Tag']);

    const pin = formatPin({
      id: '900000000001',
      rich_metadata: JSON.parse('{"title":"Safe","\\u0000__proto__":{"evil":1},"\\uD800__proto__":{"evil":2}}'),
      seo_related_interests: [JSON.parse('{"name":"Valid","url":"/ideas/1/","\\u0000__proto__":{"evil":1},"\\uD800__proto__":{"evil":2}}')]
    });
    assert.deepEqual(Object.keys(pin.rich_metadata).sort(), ['title', 'url']);
    assert.deepEqual(Object.keys(pin.seo_related_interests[0]).sort(), ['name', 'url']);
  });
});

describe('15. Phase 4A.11 Suite 9 — Stage 2E Closure (Zero [object Object] SQL/Fetch/Response Coercion, Emoji Keys & Nested SQL Comments)', () => {
  it('NEW-3D-P2-1: rejects non-primitive objects across watchlist, cluster/build, keywords/intake, and newborn/promote with 0 [object Object] in SQL, fetch, or response', async () => {
    const OBJ_LEAK_RE = /\[object\s+object\]|%5bobject%20object%5d/i;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) {
        if (/WHERE id =/i.test(q)) return WORKSPACES_FIXTURE.filter((w) => w.id === Number(vals[0]));
        return WORKSPACES_FIXTURE;
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, default_serp_top_n: 20, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {}, rule_profiles: [], cookie_health: 'missing' }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return Number(vals[0]) === 20 && Number(vals[1]) === 2
          ? [{ id: 20, workspace_id: 2, name: 'WS2', serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }]
          : [];
      }
      if (/FROM workspace_watchlist/i.test(q)) {
        return [{ id: 401, workspace_id: 2, entity_type: 'creator', entity_key: 'ws2_chef', sweep_mode: 'metrics_only', is_paused: false, notes: '' }];
      }
      if (/FROM workspace_newborn_pins/i.test(q)) {
        return [{ workspace_id: 2, folder_id: 20, pin_id: '900000000001', stage: 'discovered', seed_query: 'pasta', metadata: {}, visual_annotations: ['pasta'] }];
      }
      if (/INSERT INTO|UPDATE |DELETE FROM/i.test(q)) {
        return [{ id: 401, workspace_id: 2, folder_id: 20, entity_type: 'creator', entity_key: 'ws2_chef', sweep_mode: 'metrics_only', pin_id: '900000000001', keyword: 'pasta', category: 'Food' }];
      }
      return [];
    });
    const fetchLogs = [];
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (url, init) => {
        fetchLogs.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' });
        return new Response(null, { status: 204 });
      }, async () => {
        const badVariants = [{ a: 1 }, { toString: 1, valueOf: 1 }];
        const cases = [];
        for (const obj of badVariants) {
          cases.push(
            ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: obj, sweep_mode: 'full_sweep' }],
            ['POST', '/api/watchlist', { entity_type: 'domain', entity_key: obj }],
            ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: 'valid_chef', notes: obj }],
            ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: 'valid_chef', sweep_mode: obj }],
            ['PATCH', '/api/watchlist/401', { notes: obj }],
            ['PATCH', '/api/watchlist/401', { sweep_mode: obj }],
            ['DELETE', '/api/watchlist', { entity_type: 'creator', entity_key: obj }],
            ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', l1_interest: obj }],
            ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', exclude_terms: obj }],
            ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', exclude_terms: [obj] }],
            ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', include_terms: obj }],
            ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', include_terms: [obj] }],
            ['POST', '/api/keywords/intake', { folder_id: 20, keyword: 'pasta', category: obj }],
            ['POST', '/api/keywords/intake', { folder_id: 20, keyword: 'pasta', crawl_scope: obj }],
            ['POST', '/api/newborn/promote', { pin_ids: ['900000000001'], folder_id: 20, source: obj }]
          );
        }
        for (const [method, url, payload] of cases) {
          const sqlStart = sql.calls.length;
          const fetchStart = fetchLogs.length;
          const res = await app.inject({ method, url, headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
          assert.equal(res.statusCode, 400, `${method} ${url} expected 400, got ${res.statusCode}: ${res.body}`);
          assert.equal(OBJ_LEAK_RE.test(String(res.body || '')), false, `${method} ${url} response leaked [object Object]: ${res.body}`);
          for (const call of sql.calls.slice(sqlStart)) {
            assert.equal(OBJ_LEAK_RE.test(JSON.stringify(call.values || [])), false, `${method} ${url} SQL params leaked [object Object]`);
          }
          assert.equal(fetchLogs.length - fetchStart, 0, `${method} ${url} must not fire outbound fetches on rejected payload`);
        }
      });
    } finally {
      await app.close();
    }
  });

  it('NEW-3D-P3-1: preserves valid UTF-16 emoji keys while stripping lone-surrogate proto keys, and catches nested PostgreSQL block-comment ::jsonb', () => {
    const rawWire = JSON.parse('{"annotations_with_links":{"\\uD800__proto__":"/ideas/1/","\\uDC00__proto__":"/ideas/2/","🍝 Pasta":"/ideas/3/","Valid":"/ideas/4/"},"\\uD800__proto__":{"evil":1},"🍝 Top":"ok"}');
    const cleanWire = sanitizeWireMetadata(rawWire, { parseJson: false });
    assert.deepEqual(Object.keys(cleanWire).sort(), ['annotations_with_links', '🍝 Top'].sort());
    assert.deepEqual(Object.keys(cleanWire.annotations_with_links).sort(), ['Valid', '🍝 Pasta'].sort());

    const pin = formatPin({
      id: '900000000001',
      rich_metadata: JSON.parse('{"title":"Safe","\\u0000__proto__":1,"\\uD800__proto__":1,"🍝 Note":"ok"}'),
      seo_related_interests: [JSON.parse('{"name":"🍝 Pasta","url":"/ideas/3/","\\u0000__proto__":1,"\\uD800__proto__":1}')]
    });
    assert.deepEqual(Object.keys(pin.rich_metadata).sort(), ['title', 'url', '🍝 Note'].sort());
    assert.deepEqual(Object.keys(pin.seo_related_interests[0]).sort(), ['name', 'url']);

    const nestedSql = 'export const q = (sql, x) => sql`SELECT ${x} /* outer /* inner */ still outer */ ::jsonb`;';
    const ast = acorn.parse(nestedSql, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    assert.ok(inspectRuntimeRawJsonbHygiene(ast, nestedSql, 'src/nested-comment.mjs').length >= 1);
  });
});

describe('15. Phase 4A.11 Suite 10 — Stage 2F Closure (POST /api/internal/ingest & Pin Batch Normalizer Immunity)', () => {
  it('NEW-3E-P2-1: eliminates [object Object] UMP persistence and batch crashes across Probes A-D and /api/internal/ingest', async () => {
    const OBJ_LEAK_RE = /\[object\s+object\]/i;
    const objA = { a: 1 };
    const coerceObj = { toString: 1, valueOf: 1 };

    // Probe C: mergeDuplicateMasterRow with { a: 1 } & { toString: 1, valueOf: 1 }
    const dupRes = prepareBatchIngestionPayload([
      { pin_id: '900000000003', title: '' },
      { pin_id: '900000000003', title: objA, description: objA, alt_text: coerceObj, image_url: objA, dominant_color: objA, creation_method: objA, rank_position: coerceObj, catalog_rank: coerceObj, vacuum_opportunity_score: coerceObj, keyword_id: 10 }
    ]);
    assert.equal(dupRes.rows.length, 1);
    assert.equal(OBJ_LEAK_RE.test(JSON.stringify(dupRes.rows)), false, `mergeDuplicateMasterRow leaked [object Object]: ${JSON.stringify(dupRes.rows)}`);

    // Probe D: numeric & timestamp fields with { toString: 1, valueOf: 1 }
    const numRes = prepareBatchIngestionPayload([
      { pin_id: '900000000004', title: 'Ok', save_count: coerceObj, repin_count: coerceObj, daily_save_velocity: coerceObj, delta_saves_24h: coerceObj, created_at_pinterest: coerceObj, rank_position: coerceObj, keyword_id: coerceObj, competitor_id: coerceObj }
    ]);
    assert.equal(numRes.rows.length, 1);
    assert.equal(numRes.rows[0].title, 'Ok');
    assert.equal(numRes.rows[0].save_count, null);
    assert.equal(numRes.rows[0].created_at_pinterest, null);
    assert.equal(OBJ_LEAK_RE.test(JSON.stringify(numRes)), false);

    // Probes A & B + auth-gate /api/internal/ingest validation over live HTTP
    const capturedBatches = [];
    const sql = createMockSql((q, vals) => {
      if (/jsonb_to_recordset/i.test(q)) {
        capturedBatches.push(vals);
        return [{ pin_id: '900000000001', inserted: true }];
      }
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      // Unauthenticated request still returns 401 first
      const unauth = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: { 'content-type': 'application/json' }, payload: JSON.stringify([1, 2]) });
      assert.equal(unauth.statusCode, 401);

      // Authenticated non-object body & non-string creator/type rejected with 400
      const badArr = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify([1, 2]) });
      assert.equal(badArr.statusCode, 400);
      const badCreator = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify({ creator: objA, pins: [] }) });
      assert.equal(badCreator.statusCode, 400);
      const badType = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify({ type: coerceObj, pins: [] }) });
      assert.equal(badType.statusCode, 400);

      // Probe A: { a: 1 } across 10 UMP fields -> 0 [object Object] in SQL jsonb_to_recordset
      const resA = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({
          pins: [{
            pin_id: '900000000001', title: objA, description: objA, alt_text: objA, domain: objA,
            board_name: objA, creator_username: objA, image_url: objA, dominant_color: objA, creation_method: objA
          }]
        })
      });
      assert.equal(resA.statusCode, 202);

      // Probe B: { toString: 1, valueOf: 1 } + valid neighbor pin -> batch succeeds & neighbor pin persists
      const resB = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({
          pins: [
            { pin_id: '900000000001', title: coerceObj, save_count: coerceObj },
            { pin_id: '900000000002', title: 'Valid Neighbor Pin', save_count: 42 }
          ]
        })
      });
      assert.equal(resB.statusCode, 202);
      await app.taskQueue.drain(3000);
      assert.ok(capturedBatches.length >= 2, `Expected both ingest batches to run SQL, got ${capturedBatches.length}`);
      const serialized = JSON.stringify(capturedBatches);
      assert.equal(OBJ_LEAK_RE.test(serialized), false, `SQL batch leaked [object Object]: ${serialized.slice(0, 300)}`);
      assert.ok(serialized.includes('Valid Neighbor Pin'), 'Valid neighbor pin 900000000002 must survive hostile sibling');
    } finally {
      await app.close();
    }
  });
});
