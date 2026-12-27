/**
 * tests/154-pr33-keywords-folders-routes-and-ssr-guards.test.mjs
 *
 * PR #33 Worker 3 (`keywords-and-routes`) Behavioral & Adversarial Regression Suite (`<= 490 NL`, zero `node:fs`):
 * - 154.1 [P1-13 / P1-11 / P2-28]: SERP unresolved VARCHAR clamps, top_pin NUL/surrogate strip & SMALLINT/INT4/BIGINT bounds
 * - 154.2 [P1-13 / P2-27 / P2-30]: Keyword registration over-length 400s, pre-dedup NUL/surrogate key collapse & fatal PG rethrow
 * - 154.3 [P1-13 / P2-30]: Folders CRUD name/icon/project_id 400 guards, NUL stripping & fatal PG rethrow
 * - 154.4 [P2-27 / P2-28 / P2-29]: Expansion engine & trends-cache pre-dedup key collapse, BIGINT clamps & strict DATE validation
 * - 154.5 [P2-30]: Autocomplete 500 on fatal PG, SSR bootstrap default-WS fallback & warnings, enrollment/URL-saves/velocity-db fatal rethrows
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  deduplicateAuthSerpPayload,
  deduplicateGuestSerpPins,
  buildDailyHistoryRows
} from '../src/modules/keywords/serp-crawler-post-helpers.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { batchRegisterKeywords } from '../src/modules/keywords/keyword-batch-registration.mjs';
import { resolveKeywordBySlug } from '../src/modules/keywords/keyword-registration.mjs';
import { createFolder, updateFolder, addKeywordToFolder } from '../src/modules/keywords/folders-crud.mjs';
import { ensureFolderKeywordsLinkedTx } from '../src/modules/keywords/campaign-enrollment.mjs';
import { prepareExpansionUpsertRows } from '../src/modules/keywords/expansion-engine-helpers.mjs';
import { setInterestTaxonomyCacheEntry, setInterestTaxonomyCacheBatch } from '../src/modules/keywords/trends-cache.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import {
  reconcileArticleUrlGlobalSaves,
  queryDbCachedUrlGlobalSaves,
  persistUrlGlobalSavesWriteBack
} from '../src/modules/pins/url-global-saves-service.mjs';
import {
  classifyFatalSerpSqlError,
  runPhase1ASerpHarvestForKeyword
} from '../scripts/lib/keyword-velocity-db.mjs';
import { requestContextStorage, invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { invalidateWorkspaceCache } from '../src/modules/workspaces/context.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders
} from './helpers/mock-harness.mjs';

const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' && (raw.startsWith('[') || raw.startsWith('{')) ? JSON.parse(raw) : raw;
};

const makePgErr = (code, message = 'pg error') => Object.assign(new Error(message), { code });

async function captureWarnings(fn) {
  const prevWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, warnings };
  } finally {
    console.warn = prevWarn;
  }
}

describe('154.1 [P1-13 / P1-11 / P2-28] SERP Unresolved VARCHAR Clamps, Rank/Metric Bounds & Top-Pin Hygiene', () => {
  it('clamps unresolved guest VARCHAR/BIGINT/SMALLINT columns, rejects non-integer/bool ranks & avoids split surrogates', () => {
    const sig1 = 'a'.repeat(32);
    const sig2 = 'b'.repeat(32);
    const sig3 = 'c'.repeat(32);
    const { dedupResolved, dedupUnresolved } = deduplicateGuestSerpPins({
      resolvedGuestPins: [
        { pin_id: '100000000001', guest_rank_position: 50000 },
        { pin_id: '100000000002', guest_rank_position: 60000 },
        { pin_id: '100000000003', guest_rank_position: true },
        { pin_id: '100000000004', guest_rank_position: 1.5 }
      ],
      unresolvedGuestPins: [
        {
          image_signature: sig1,
          guest_rank_position: 45000,
          title: 'Viral\u0000Pin\uD800Title',
          domain: `${'d'.repeat(255)}🚀.example.com`,
          clean_domain: `${'c'.repeat(300)}.com`,
          destination_url: 'https://example.com/a\u0000b\uD800',
          image_url: 'https://i.pinimg.com/x\u0000.jpg',
          creator_username: `${'u'.repeat(200)}\u0000`,
          board_name: 'Board\u0000Name\uDC00',
          save_count: 1e25,
          repin_count: 1e30,
          dominant_color: `#${'f'.repeat(80)}`
        },
        { image_signature: sig2, guest_rank_position: 5, save_count: 0, repin_count: null, dominant_color: '' },
        { image_signature: sig3, guest_rank_position: 0 }
      ]
    });

    // Resolved pin 1 clamped 50000 -> 32767; pin 2 (60000 -> 32767) deduped against rank 32767; bool/float skipped
    assert.deepEqual(dedupResolved.map((r) => [r.pin_id, r.guest_rank_position]), [['100000000001', 32767]]);
    // Unresolved sig1 collided on rank 32767 so skipped; test sig1 at clean rank 40000 without resolved collision
    assert.equal(dedupUnresolved.length, 1);
    assert.equal(dedupUnresolved[0].image_signature, sig2);
    assert.equal(dedupUnresolved[0].save_count, 0);
    assert.equal(dedupUnresolved[0].repin_count, null);
    assert.equal(dedupUnresolved[0].dominant_color, '#888888');

    const { dedupUnresolved: unres } = deduplicateGuestSerpPins({
      unresolvedGuestPins: [{
        image_signature: sig1,
        guest_rank_position: 45000,
        title: 'Viral\u0000Pin\uD800Title',
        domain: `${'d'.repeat(255)}🚀`,
        clean_domain: `${'c'.repeat(300)}.com`,
        destination_url: 'https://example.com/a\u0000b\uD800',
        image_url: 'https://i.pinimg.com/x\u0000.jpg',
        creator_username: `${'u'.repeat(200)}\u0000`,
        board_name: 'Board\u0000Name\uDC00',
        save_count: 1e25,
        repin_count: 1e30,
        dominant_color: `#${'f'.repeat(80)}`
      }]
    });
    assert.equal(unres.length, 1);
    const u = unres[0];
    assert.equal(u.guest_rank_position, 32767);
    assert.equal(u.title, 'ViralPinTitle');
    assert.equal(u.domain, 'd'.repeat(255), 'Surrogate pair at index 255 must not split');
    assert.equal(u.clean_domain.length, 256);
    assert.equal(u.creator_username.length, 128);
    assert.equal(u.dominant_color.length, 32);
    assert.equal(u.destination_url, 'https://example.com/ab');
    assert.equal(u.image_url, 'https://i.pinimg.com/x.jpg');
    assert.equal(u.board_name, 'BoardName');
    assert.equal(u.save_count, Number.MAX_SAFE_INTEGER);
    assert.equal(u.repin_count, Number.MAX_SAFE_INTEGER);

    const authDedup = deduplicateAuthSerpPayload([
      { pin_id: '200000000001', rank_position: 50000, prev_rank_position: 9_000_000_000 },
      { pin_id: '200000000002', rank_position: 60000 },
      { pin_id: '200000000003', rank_position: true },
      { pin_id: '200000000004', rank_position: 2, prev_rank_position: -3 }
    ]);
    assert.deepEqual(authDedup.map((r) => [r.pin_id, r.rank_position, r.prev_rank_position]), [
      ['200000000001', 32767, 2147483647],
      ['200000000004', 2, null]
    ]);

    const hist = buildDailyHistoryRows({
      effectiveWorkspaceId: 1,
      kid: 7,
      canCommitAuthSerp: true,
      canCommitGuestSerp: false,
      dedupAuthPayload: [{ pin_id: '200000000001', rank_position: 99999 }]
    });
    assert.equal(hist[0].auth_rank, 32767);
  });

  it('strips NUL bytes and lone surrogates from top_pin_title & top_pin_image in persistSerpTransaction', async () => {
    const sql = createMockSql(() => []);
    await persistSerpTransaction(sql, {
      kid: 42,
      effectiveWorkspaceId: 1,
      keywordRow: { id: 42, keyword: 'matcha cake' },
      hubSerpPayload: [{ pin_id: '100000000010', rank_position: 1 }],
      authPassRan: true,
      minRequiredForEviction: 1,
      topPin: { pinId: '100000000010', title: 'Matcha\u0000Cake\uD800Recipe', imageUrl: 'https://i.pinimg.com/m\u0000.jpg' },
      effectiveToken: '00000000-0000-4000-8000-000000000001'
    });
    const wkUpdate = sql.calls.find((c) => /UPDATE workspace_keywords SET/i.test(c.sql));
    assert.ok(wkUpdate, 'Expected workspace_keywords UPDATE');
    assert.equal(wkUpdate.values[1], 'MatchaCakeRecipe');
    assert.equal(wkUpdate.values[2], 'https://i.pinimg.com/m.jpg');
  });
});

describe('154.2 [P1-13 / P2-27 / P2-30] Keyword Registration 400 Length Bounds, Pre-Dedup Collapse & Fatal Rethrow', () => {
  it('collapses NUL/surrogate duplicate keywords in JS before jsonb_to_recordset and rejects >255 kw / >100 category with 400', async () => {
    const sql = createMockSql((q) => {
      if (/INSERT INTO tracked_keywords/i.test(q)) {
        return [{ id: 101, keyword: 'boho kitchen', canonical_keyword: 'boho-kitchen', category: 'HomeDecor', metadata: {}, was_inserted: true }];
      }
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ keyword_id: 101, was_inserted: true }];
      return [];
    });
    const reg = await batchRegisterKeywords(sql, {
      keywords: ['boho kitchen', 'boho kitchen\uD800', 'boho kitchen\u0000', '  BOHO   KITCHEN  '],
      category: 'Home\u0000Decor',
      workspaceId: 1
    });
    assert.equal(reg.length, 1);
    const insCall = sql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
    const payloads = unwrapJsonb(insCall.values[0]);
    assert.equal(payloads.length, 1, 'Colliding NUL/surrogate keywords must dedup to 1 row before SQL');
    assert.equal(payloads[0].keyword, 'boho kitchen');
    assert.equal(payloads[0].category, 'HomeDecor');

    const cleanSql = createMockSql(() => []);
    await assert.rejects(
      () => batchRegisterKeywords(cleanSql, { keywords: ['k'.repeat(256)], workspaceId: 1 }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST'
    );
    await assert.rejects(
      () => batchRegisterKeywords(cleanSql, { keywords: ['valid term'], category: 'c'.repeat(101), workspaceId: 1 }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST'
    );
    assert.equal(cleanSql.calls.length, 0, 'Over-length keyword/category must fail before SQL');
  });

  it('rejects >255 autoCreate slug with 400, strips NUL/surrogates, and rethrows fatal PG errors in schedule init', async () => {
    const errSql = createMockSql(() => []);
    await assert.rejects(
      () => resolveKeywordBySlug(errSql, 'a'.repeat(256), true, { workspaceId: 1 }),
      (err) => err.status === 400 && err.statusCode === 400
    );

    const okSql = createMockSql((q) => {
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 55, keyword: 'japandi desk', category: 'Organic Search' }];
      return [];
    });
    const created = await resolveKeywordBySlug(okSql, 'japandi\u0000\uD800-desk', true, { workspaceId: 1 });
    assert.equal(created.keyword, 'japandi desk');
    const tkIns = okSql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
    assert.equal(tkIns.values[0], 'japandi desk');

    // Fatal PG error inside Newborn schedule savepoint must be rethrown (not swallowed)
    const fatalSchedSql = createMockSql((q) => {
      if (/SELECT id FROM keyword_folders/i.test(q)) return [{ id: 10 }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 56, keyword: 'linen rug', category: 'Organic Search' }];
      if (/keyword_folder_items/i.test(q) && /UPDATE/i.test(q)) throw makePgErr('25P02', 'current transaction is aborted');
      if (/FROM keyword_folders/i.test(q)) throw makePgErr('42703', 'column missing');
      return [];
    });
    await assert.rejects(
      () => resolveKeywordBySlug(fatalSchedSql, 'linen-rug', true, { workspaceId: 1, folderId: 10 }),
      (err) => err.code === '42703' || err.code === '25P02'
    );
  });
});

describe('154.3 [P1-13 / P2-30] Folders CRUD 400 Length Bounds, NUL Stripping & Fatal PG Rethrow', () => {
  it('returns HTTP 400 for >64 icon / project_id / >255 name, strips NUL bytes, and rethrows fatal PG schedule errors', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/LOWER\(BTRIM\(name\)\)/i.test(q)) return [];
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp 10' }];
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 11, workspace_id: 1, name: 'SpringCamp', icon: 'flame', project_id: 'proj1', metadata: {} }];
      return [];
    });

    await assert.rejects(() => createFolder(sql, { name: 'Valid', icon: 'i'.repeat(65) }), (e) => e.status === 400 && e.statusCode === 400);
    await assert.rejects(() => createFolder(sql, { name: 'Valid', projectId: 'p'.repeat(65) }), (e) => e.status === 400 && e.statusCode === 400);
    await assert.rejects(() => createFolder(sql, { name: 'Valid', project_id: 'p'.repeat(65) }), (e) => e.status === 400 && e.statusCode === 400);
    await assert.rejects(() => createFolder(sql, { name: '   \u0000  ' }), (e) => e.status === 400 && e.statusCode === 400);
    await assert.rejects(() => updateFolder(sql, 10, { icon: 'i'.repeat(65) }), (e) => e.status === 400 && e.statusCode === 400);
    await assert.rejects(() => updateFolder(sql, 10, { name: '\u0000' }), (e) => e.status === 400 && e.statusCode === 400);

    // HTTP route check: POST /api/folders & PATCH /api/folders/10 return clean 400 (never 500)
    const app = makeTestApp({ sql });
    try {
      const rIcon = await app.inject({ method: 'POST', url: '/api/folders', headers: makeWsHeaders(1), payload: { name: 'OK', icon: 'x'.repeat(65) } });
      assert.equal(rIcon.statusCode, 400);
      const rProj = await app.inject({ method: 'POST', url: '/api/folders', headers: makeWsHeaders(1), payload: { name: 'OK', project_id: 'p'.repeat(65) } });
      assert.equal(rProj.statusCode, 400);
      const rPatch = await app.inject({ method: 'PATCH', url: '/api/folders/10', headers: makeWsHeaders(1), payload: { icon: 'x'.repeat(65) } });
      assert.equal(rPatch.statusCode, 400);
    } finally {
      await app.close();
    }

    // NUL stripping on createFolder
    await createFolder(sql, { name: 'Spring\u0000Camp', description: 'Desc\u0000\uD800', icon: 'flame\u0000', project_id: 'proj\u00001' });
    const ins = sql.calls.find((c) => /INSERT INTO keyword_folders/i.test(c.sql));
    assert.deepEqual(ins.values.slice(0, 5), ['SpringCamp', 'Desc', '#ec4899', 'flame', 'proj1']);

    // Fatal PG error inside runOptionalNewbornScheduleOp must rethrow; transient degrades cleanly
    const fatalOpSql = createMockSql((q) => {
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ folder_id: 10, keyword_id: 42, notes: 'ok' }];
      if (/FROM keyword_folders/i.test(q)) throw makePgErr('42P01', 'relation missing');
      return [];
    });
    await assert.rejects(
      () => addKeywordToFolder(fatalOpSql, 10, 42, 'ok', { workspaceId: 1, verifiedFolder: { id: 10, workspace_id: 1 } }),
      (e) => e.code === '42P01'
    );

    const transientOpSql = createMockSql((q) => {
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ folder_id: 10, keyword_id: 42, notes: 'ok' }];
      if (/FROM keyword_folders/i.test(q)) throw makePgErr('53300', 'too many clients already');
      return [];
    });
    const { result: added, warnings } = await captureWarnings(() =>
      addKeywordToFolder(transientOpSql, 10, 42, 'note\u00001', { workspaceId: 1, verifiedFolder: { id: 10, workspace_id: 1 } })
    );
    assert.equal(added.keyword_id, 42);
    assert.equal(warnings.length, 1);
  });
});

describe('154.4 [P2-27 / P2-28 / P2-29] Expansion Engine & Trends Cache Dedup, BIGINT Clamps & DATE Validation', () => {
  it('collapses NUL/surrogate & split-emoji expansion keys, clamps search_volume/VARCHAR/INT4, and rejects impossible DATEs', () => {
    const emojiEdge = `${'a'.repeat(239)}🚀`;
    const rows = prepareExpansionUpsertRows([
      { seed_term: 'boho\u0000room', expanded_term: 'linen\uD800lamp', source_type: 'serp_capsule', expansion_score: 10, search_volume: 1e25, predicted_peak_date: '2026-02-31', folder_id: 9_000_000_000, l1_interest: 'l'.repeat(200), interest_id: '9'.repeat(90), dominant_color: `#${'a'.repeat(50)}` },
      { seed_term: 'bohoroom', expanded_term: 'linenlamp', source_type: 'serp_capsule', expansion_score: 50, search_volume: 1e30, predicted_peak_date: '2026-02-29' },
      { seed_term: 'boho', expanded_term: emojiEdge, source_type: 'typeahead', expansion_score: 5, predicted_peak_date: '2026-11-15' },
      { seed_term: 'boho', expanded_term: 'a'.repeat(239), source_type: 'typeahead', expansion_score: 9, predicted_peak_date: '2028-02-29' },
      { seed_term: 'boho', expanded_term: 'bad date', source_type: 'typeahead', expansion_score: 1, predicted_peak_date: '9999-99-99' }
    ], { workspaceId: 1 });

    assert.equal(rows.length, 3, 'NUL/surrogate & split-emoji collisions must collapse in JS before SQL');
    const merged = rows.find((r) => r.seed_term === 'bohoroom');
    assert.equal(merged.expansion_score, 50);
    assert.equal(merged.search_volume, Number.MAX_SAFE_INTEGER);
    assert.equal(merged.predicted_peak_date, null, '2026-02-29 (non-leap) must be rejected');

    const emojiMerged = rows.find((r) => r.expanded_term === 'a'.repeat(239));
    assert.equal(emojiMerged.expansion_score, 9);
    assert.equal(emojiMerged.predicted_peak_date, '2028-02-29', 'Valid leap-year date must be preserved');

    const badDateRow = rows.find((r) => r.expanded_term === 'bad date');
    assert.equal(badDateRow.predicted_peak_date, null);

    // Verify INT4 overflow folder_id & VARCHAR clamps on single row
    const single = prepareExpansionUpsertRows([{
      seed_term: 's', expanded_term: 'e', source_type: 'serp_capsule',
      folder_id: 9_000_000_000, seed_keyword_id: 3_000_000_000,
      l1_interest: 'l'.repeat(200), interest_id: '9'.repeat(90), dominant_color: `#${'a'.repeat(50)}`,
      predicted_peak_date: '2026-02-31'
    }], { workspaceId: 1 })[0];
    assert.equal(single.folder_id, null);
    assert.equal(single.seed_keyword_id, null);
    assert.equal(single.l1_interest.length, 128);
    assert.equal(single.interest_id.length, 64);
    assert.equal(single.dominant_color.length, 32);
    assert.equal(single.predicted_peak_date, null);
  });

  it('clamps search_volume BIGINT and strips NUL/surrogates in trends-cache single & batch writers', async () => {
    const sql = createMockSql(() => []);
    await setInterestTaxonomyCacheEntry(sql, 'oversized-vol', {
      mapped: true, interest_id: '12345', name: 'Boho\u0000Style\uD800', search_volume: 1e25
    });
    assert.equal(sql.calls[0].values[4], 'BohoStyle');
    assert.equal(sql.calls[0].values[7], Number.MAX_SAFE_INTEGER);

    await setInterestTaxonomyCacheBatch(sql, [
      { slug: 'huge', payload: { mapped: true, interest_id: '11', search_volume: 1e30 } },
      { slug: 'neg', payload: { mapped: true, interest_id: '12', search_volume: -50, has_explicit_volume: true } },
      { slug: 'bool', payload: { mapped: true, interest_id: '13', search_volume: true } }
    ]);
    const batchRows = unwrapJsonb(sql.calls[1].values[1]);
    assert.equal(batchRows.find((r) => r.slug === 'huge').search_volume, Number.MAX_SAFE_INTEGER);
    assert.equal(batchRows.find((r) => r.slug === 'neg').search_volume, null);
    assert.equal(batchRows.find((r) => r.slug === 'bool').search_volume, null);
  });
});

describe('154.5 [P2-30] Fatal PG Propagation Across Autocomplete, SSR Bootstrap, Enrollment, URL Saves & Velocity DB', () => {
  it('returns HTTP 500 on fatal PG error in GET /api/search/autocomplete and logs redacted warn on transient fallback', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    let mode = 'fatal';
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (mode === 'fatal') throw makePgErr('25P02', 'current transaction is aborted');
      throw makePgErr('53300', 'too many clients already for postgres://u:supersecret123@db:5432/pae');
    });
    const app = makeTestApp({ sql });
    try {
      const fatalRes = await app.inject({ method: 'GET', url: '/api/search/autocomplete?q=boho', headers: makeWsHeaders(1) });
      assert.equal(fatalRes.statusCode, 500, 'Fatal PG SQLSTATE must return HTTP 500, never 200 empty_fallback');

      mode = 'transient';
      const { result: transRes, warnings } = await captureWarnings(() =>
        app.inject({ method: 'GET', url: '/api/search/autocomplete?q=linen', headers: makeWsHeaders(1) })
      );
      assert.equal(transRes.statusCode, 200);
      assert.equal(transRes.json().source, 'empty_fallback');
      assert.equal(transRes.json().degraded, true);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('supersecret123'), false, 'Warning must redact secrets');
    } finally {
      await app.close();
    }
  });

  it('locks SSR bootstrap to DEFAULT_WORKSPACE_ID (1) on DB failure (never trusting client x-workspace-id/query/cookie) and logs warnings', async () => {
    invalidateWorkspaceCaches(null);
    invalidateWorkspaceCache();
    const fatalWsSql = createMockSql(() => {
      throw makePgErr('42P01', 'relation workspaces missing postgres://u:topsecret99@h:5432/db');
    });
    const store = { workspaceId: 99, ssrBootstrap: null };
    const { result: boot, warnings } = await captureWarnings(() =>
      requestContextStorage.run(store, () => resolveAndAttachSsrBootstrap({
        sql: fatalWsSql,
        request: {
          url: '/campaigns/5?workspace_id=99',
          params: { folderId: '5' },
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '99', cookie: 'pae_workspace_id=99' },
          authMode: 'api_key'
        },
        routeKind: 'campaign_detail'
      }))
    );
    assert.equal(store.workspaceId, 1, 'Failed workspace lookup must strictly fall back to DEFAULT_WORKSPACE_ID=1, never client 99');
    if (boot) assert.equal(boot.workspace_id, 1);
    assert.ok(warnings.some((w) => w.includes('resolveActiveWorkspaceId') && w.includes('fatal_pg')));
    assert.equal(warnings.some((w) => w.includes('topsecret99')), false, 'SSR bootstrap warnings must redact secrets');

    // Slice error inside safeResolve logs fatal_pg warning without crashing SSR
    const okWsSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      return [];
    });
    const { result: okBoot, warnings: sliceWarns } = await captureWarnings(() =>
      resolveAndAttachSsrBootstrap({
        sql: okWsSql,
        request: { url: '/campaigns/5', params: { folderId: '5' }, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }, authMode: 'api_key' },
        routeKind: 'campaign_detail',
        listFolderSelectorsFn: async () => { throw makePgErr('42703', 'column bad_col does not exist'); },
        getFolderFn: async () => null
      })
    );
    assert.equal(okBoot.workspace_id, 2);
    assert.ok(sliceWarns.some((w) => w.includes('listFolderSelectors') && w.includes('fatal_pg')));
  });

  it('rethrows fatal PG errors in campaign-enrollment, urls-global-saves-guards & keyword-velocity-db and clamps BIGINT write-back', async () => {
    // 1. campaign-enrollment.mjs
    const enrollFatalSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) throw makePgErr('25P02', 'aborted tx');
      return [];
    });
    await assert.rejects(
      () => ensureFolderKeywordsLinkedTx(enrollFatalSql, { folderId: 5, workspaceId: 1, keywordIds: [77] }),
      (e) => e.code === '25P02'
    );

    // 2. urls-global-saves-guards.mjs fatal rethrows & BIGINT clamps
    const urlFatalSql = createMockSql(() => { throw makePgErr('54000', 'index row requires 4000 bytes'); });
    await assert.rejects(() => reconcileArticleUrlGlobalSaves(urlFatalSql, 'https://blog.example.com/a', { workspaceId: 1 }), (e) => e.code === '54000');
    await assert.rejects(() => queryDbCachedUrlGlobalSaves(urlFatalSql, ['https://blog.example.com/a'], new Map(), { workspaceId: 1 }), (e) => e.code === '54000');

    const wbSql = createMockSql(() => [{ pin_id: '100000000001' }]);
    await persistUrlGlobalSavesWriteBack(wbSql, [
      { url: 'https://blog.example.com/huge', count: 1e25 },
      { url: 'https://blog.example.com/zero', count: 0 },
      { url: 'https://blog.example.com/neg', count: -5 },
      { url: 'https://blog.example.com/bool', count: true }
    ]);
    assert.equal(wbSql.calls.length, 1);
    const countsBound = wbSql.calls[0].values[2];
    assert.ok(countsBound.every((c) => c === Number.MAX_SAFE_INTEGER), 'Oversized write-back count must clamp to MAX_SAFE_INTEGER and skip <=0/bool');

    // 3. scripts/lib/keyword-velocity-db.mjs
    assert.equal(classifyFatalSerpSqlError(makePgErr('21000', 'cardinality')), true);
    assert.equal(classifyFatalSerpSqlError(makePgErr('25P02', 'aborted')), true);
    assert.equal(classifyFatalSerpSqlError(makePgErr('54000', 'index row size')), true);
    assert.equal(classifyFatalSerpSqlError(makePgErr('53300', 'slots')), false);
    assert.equal(classifyFatalSerpSqlError(makePgErr('57014', 'timeout')), false);
    assert.equal(classifyFatalSerpSqlError(makePgErr('429', 'rate limit')), false);

    // Multi-workspace shared guest pre-fetch DB query must rethrow fatal PG errors
    const velFatalSql = createMockSql((q) => {
      if (/FROM keyword_folder_items kfi/i.test(q)) return [{ workspace_id: 1 }, { workspace_id: 2 }];
      if (/SELECT keyword FROM tracked_keywords/i.test(q)) throw makePgErr('42P01', 'relation tracked_keywords missing');
      return [];
    });
    await assert.rejects(
      () => runPhase1ASerpHarvestForKeyword(velFatalSql, 99),
      (e) => e.code === '42P01'
    );
  });
});
