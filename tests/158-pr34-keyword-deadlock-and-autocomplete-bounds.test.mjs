/**
 * tests/158-pr34-keyword-deadlock-and-autocomplete-bounds.test.mjs
 *
 * Offline Behavioral Regression Locks for PR #34 (P1-05 & P2-21):
 *  1. `toCanonicalKeywordLockSlug` 1:1 parity with PG16 `pae_sync_canonical_keyword()`.
 *  2. Deterministic canonical lock ordering + SQL `ORDER BY hashtext(...)` in
 *     `batchRegisterKeywords` and `ensureFolderKeywordsLinkedTx`.
 *  3. `runInRetryableTx` `40P01` deadlock retry & clean accumulator reset across
 *     `batchRegisterKeywords`, `promoteNewbornCandidates`, and `runModularKeywordIntake`.
 *  4. P2-21 Cmd+K autocomplete: `MIN_NUMERIC_PREFIX_DIGITS = 6`, zero range scan on
 *     2..5-digit numeric queries, bounded prefix scan on >=6-digit queries, and bounded
 *     `candidate_pins` `LIMIT` cap for both numeric and trigram searches.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toCanonicalKeywordLockSlug } from '../src/domain/keyword-slug.mjs';
import { batchRegisterKeywords } from '../src/modules/keywords/keyword-batch-registration.mjs';
import { ensureFolderKeywordsLinkedTx } from '../src/modules/keywords/campaign-enrollment.mjs';
import { runModularKeywordIntake } from '../src/modules/keywords/intake-orchestrator.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import {
  MIN_NUMERIC_PREFIX_DIGITS,
  AUTOCOMPLETE_CANDIDATE_PIN_LIMIT,
  queryAutocompletePins
} from '../src/modules/search/autocomplete-queries.mjs';
import {
  normalizeAutocompleteQuery,
  searchMultiEntityAutocomplete
} from '../src/modules/search/autocomplete-service.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function makePgErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function unwrapJsonb(val) {
  if (typeof val === 'string') return JSON.parse(val);
  return val;
}

function wrapWithBeginCounter(sql) {
  let beginCount = 0;
  const origBegin = sql.begin.bind(sql);
  sql.begin = async (...args) => {
    beginCount += 1;
    return await origBegin(...args);
  };
  return { getBeginCount: () => beginCount };
}

describe('158.1 [P1-05] Canonical Keyword Advisory-Lock Slug 1:1 PG16 Parity', () => {
  it('matches pae_sync_canonical_keyword across punctuation, whitespace, ordering traps, empty fallback, and 255-char truncation', () => {
    // Colliding separator forms resolve to the exact same canonical advisory-lock slug
    assert.equal(toCanonicalKeywordLockSlug('cat food'), 'cat-food');
    assert.equal(toCanonicalKeywordLockSlug('cat-food'), 'cat-food');
    assert.equal(toCanonicalKeywordLockSlug('cat_food'), 'cat-food');
    assert.equal(toCanonicalKeywordLockSlug('  Cat   Food!  '), 'cat-food');
    assert.equal(toCanonicalKeywordLockSlug('CAT/FOOD---'), 'cat-food');

    // ASCII ordering trap ('!z' < 'a' in ASCII, but canonical slugs are 'a' < 'z')
    assert.equal(toCanonicalKeywordLockSlug('!z'), 'z');
    assert.equal(toCanonicalKeywordLockSlug('a'), 'a');
    assert.ok(toCanonicalKeywordLockSlug('a') < toCanonicalKeywordLockSlug('!z'));

    // Empty, whitespace-only, punctuation-only, or non-ASCII-only fallback strictly to 'kw'
    for (const emptyLike of ['', '   ', '\t\n', '---', '!!!', '日本語', null, undefined]) {
      assert.equal(toCanonicalKeywordLockSlug(emptyLike), 'kw', `Expected 'kw' fallback for ${JSON.stringify(emptyLike)}`);
    }

    // Matches PG16 [^a-zA-Z0-9]+ regex (no NFKD accent folding or URI percent-decoding)
    assert.equal(toCanonicalKeywordLockSlug('café latte'), 'caf-latte');
    assert.equal(toCanonicalKeywordLockSlug('foo%20bar'), 'foo-20bar');

    // Matches PG16 LEFT(base_slug, 255) truncation without post-slice hyphen re-trim
    assert.equal(toCanonicalKeywordLockSlug('a'.repeat(300)), 'a'.repeat(255));
    const boundary = `${'a'.repeat(254)} b`;
    assert.equal(toCanonicalKeywordLockSlug(boundary), `${'a'.repeat(254)}-`);
    assert.equal(toCanonicalKeywordLockSlug(boundary).length, 255);
  });
});

describe('158.2 [P1-05] Deterministic Canonical Lock Ordering & SQL hashtext ORDER BY', () => {
  it('sorts colliding permutations identically in batchRegisterKeywords and emits PG16 hashtext ORDER BY', async () => {
    const captureOrder = async (terms) => {
      let nextId = 100;
      const sql = createMockSql((q, vals) => {
        if (/INSERT INTO tracked_keywords/i.test(q)) {
          const rows = unwrapJsonb(vals[0]);
          return rows.map((r) => ({
            id: nextId++,
            keyword: r.keyword,
            canonical_keyword: toCanonicalKeywordLockSlug(r.keyword),
            category: r.category,
            metadata: {},
            was_inserted: true
          }));
        }
        if (/INSERT INTO workspace_keywords/i.test(q)) {
          return (vals[1] || []).map((id) => ({ keyword_id: id, was_inserted: true }));
        }
        return [];
      });
      await batchRegisterKeywords(sql, { keywords: terms, workspaceId: 1 });
      const ins = sql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
      assert.ok(ins, 'Expected INSERT INTO tracked_keywords');
      return { sql: ins.sql, insertedKeywords: unwrapJsonb(ins.values[0]).map((r) => r.keyword) };
    };

    const batchA = await captureOrder(['cat food', 'cat-bed', '!zebra', 'alpha']);
    const batchB = await captureOrder(['cat bed', 'cat-food', 'alpha', '!zebra']);
    assert.deepEqual(batchA.insertedKeywords.map(toCanonicalKeywordLockSlug), ['alpha', 'cat-bed', 'cat-food', 'zebra']);
    assert.deepEqual(batchB.insertedKeywords.map(toCanonicalKeywordLockSlug), ['alpha', 'cat-bed', 'cat-food', 'zebra']);

    // Same-slug tie-breaking is deterministic by raw codepoint order
    const ties = await captureOrder(['cat_food', 'cat-food', 'cat food']);
    assert.deepEqual(ties.insertedKeywords, ['cat food', 'cat-food', 'cat_food']);

    // Exact SQL ORDER BY hashtext('kw_canon:' || LEFT(...)) parity with pae_sync_canonical_keyword
    const hashOrderRe = /ORDER BY hashtext\('kw_canon:' \|\| LEFT\(COALESCE\(NULLIF\(LOWER\(REGEXP_REPLACE\(REGEXP_REPLACE\(TRIM\(COALESCE\(x\.keyword, ''\)\), '\[\^a-zA-Z0-9\]\+', '-', 'g'\), '\^-\+\|-\+\$', '', 'g'\)\), ''\), 'kw'\), 255\)\) ASC, x\.keyword ASC/i;
    assert.match(batchA.sql, hashOrderRe);
  });

  it('sorts colliding permutations identically in ensureFolderKeywordsLinkedTx and emits PG16 hashtext ORDER BY', async () => {
    const captureEnrollOrder = async (terms) => {
      let nextId = 200;
      const sql = createMockSql((q, vals) => {
        if (/INSERT INTO tracked_keywords/i.test(q)) {
          const list = Array.isArray(vals[1]) ? vals[1] : [];
          return list.map((kw) => ({ id: nextId++, keyword: kw }));
        }
        return [];
      });
      await ensureFolderKeywordsLinkedTx(sql, { folderId: 7, workspaceId: 1, keywords: terms });
      const ins = sql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
      assert.ok(ins, 'Expected INSERT INTO tracked_keywords in ensureFolderKeywordsLinkedTx');
      return { sql: ins.sql, missingTerms: ins.values[1] };
    };

    const batchA = await captureEnrollOrder(['cat food', 'cat-bed', '!zebra', 'alpha']);
    const batchB = await captureEnrollOrder(['cat bed', 'cat-food', 'alpha', '!zebra']);
    assert.deepEqual(batchA.missingTerms.map(toCanonicalKeywordLockSlug), ['alpha', 'cat-bed', 'cat-food', 'zebra']);
    assert.deepEqual(batchB.missingTerms.map(toCanonicalKeywordLockSlug), ['alpha', 'cat-bed', 'cat-food', 'zebra']);

    const hashOrderRe = /ORDER BY hashtext\('kw_canon:' \|\| LEFT\(COALESCE\(NULLIF\(LOWER\(REGEXP_REPLACE\(REGEXP_REPLACE\(TRIM\(COALESCE\(u\.keyword, ''\)\), '\[\^a-zA-Z0-9\]\+', '-', 'g'\), '\^-\+\|-\+\$', '', 'g'\)\), ''\), 'kw'\), 255\)\) ASC, u\.keyword ASC/i;
    assert.match(batchA.sql, hashOrderRe);
  });
});

describe('158.3 [P1-05] runInRetryableTx 40P01 Deadlock Recovery & Clean Accumulator Reset', () => {
  it('retries 40P01 in batchRegisterKeywords (both insert & schedule savepoint) without duplicating results, and fails fast on 42703', async () => {
    let tkInsertAttempts = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Camp 12', metadata: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) {
        tkInsertAttempts += 1;
        if (tkInsertAttempts === 1) throw makePgErr('40P01', 'deadlock detected on kw_canon');
        return unwrapJsonb(vals[0]).map((r, i) => ({
          id: 500 + i, keyword: r.keyword, canonical_keyword: toCanonicalKeywordLockSlug(r.keyword),
          category: r.category, metadata: {}, was_inserted: true
        }));
      }
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ keyword_id: 500, was_inserted: true }, { keyword_id: 501, was_inserted: true }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 500, was_inserted: true }, { keyword_id: 501, was_inserted: true }];
      return [];
    });
    const counter = wrapWithBeginCounter(sql);
    const res = await batchRegisterKeywords(sql, {
      keywords: ['cat food', 'cat-bed'],
      workspaceId: 1,
      folderId: 12,
      intakeBatchId: 'batch_deadlock_retry'
    });
    assert.equal(counter.getBeginCount(), 2, 'batchRegisterKeywords must retry 40P01 deadlock once');
    assert.equal(res.length, 2, 'Retried registration must not duplicate returned keywords');
    assert.deepEqual(res.batchDelta.newlyInsertedTrackedKeywordIds, [500, 501]);
    assert.deepEqual(res.batchDelta.newlyInsertedWorkspaceKeywordIds, [500, 501]);
    assert.deepEqual(res.batchDelta.newlyInsertedFolderItemKeywordIds, [500, 501]);

    // 40P01 inside schedule init savepoint must also propagate out and trigger clean retry
    let schedAttempts = 0;
    const spSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Camp 12', metadata: {} }];
      if (/SELECT id, keyword, canonical_keyword/i.test(q)) return [{ id: 601, keyword: 'matcha bowl', canonical_keyword: 'matcha-bowl', category: 'General', metadata: {} }];
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ keyword_id: 601, was_inserted: true }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 601, was_inserted: true }];
      if (/newborn_cadence_days|workspace_settings/i.test(q)) {
        schedAttempts += 1;
        if (schedAttempts === 1) throw makePgErr('40P01', 'deadlock inside savepoint');
      }
      return [];
    });
    const spCounter = wrapWithBeginCounter(spSql);
    const spRes = await batchRegisterKeywords(spSql, { keywords: ['matcha bowl'], workspaceId: 1, folderId: 12 });
    assert.equal(spCounter.getBeginCount(), 2, '40P01 inside schedule savepoint must propagate to runInRetryableTx');
    assert.equal(spRes.length, 1);

    // Fatal 42703 must fail fast without retrying
    const fatalSql = createMockSql((q) => {
      if (/FROM tracked_keywords/i.test(q)) throw makePgErr('42703', 'column missing');
      return [];
    });
    const fatalCounter = wrapWithBeginCounter(fatalSql);
    await assert.rejects(() => batchRegisterKeywords(fatalSql, { keywords: ['valid term'], workspaceId: 1 }), (e) => e.code === '42703');
    assert.equal(fatalCounter.getBeginCount(), 1, 'Fatal PG error must never retry');
  });

  it('retries 40P01 in promoteNewbornCandidates and cleanly resets folderId, destinations, and keyword accumulators', async () => {
    let folderCreateAttempt = 0;
    let kwInsertAttempt = 0;
    let stageUpdateAttempt = 0;
    let committedPromotedDestinations = null;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{
          pin_id: '91000000000001', workspace_id: 2, stage: 'discovered',
          title: 'Matcha Whisk', seed_query: 'matcha bowl', clean_domain: 'tea.example',
          save_count: 500, repin_count: 25, visual_annotations: ['matcha bowl'],
          effective_creator_username: 'tea_studio', creator_username: 'tea_studio',
          metadata: { root_seed_query: 'matcha bowl' }
        }];
      }
      if (/INSERT INTO keyword_folders/i.test(q)) {
        folderCreateAttempt += 1;
        return [{ id: 700 + folderCreateAttempt, workspace_id: 2, name: 'Spring Matcha' }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) {
        kwInsertAttempt += 1;
        return [{ id: 900 + kwInsertAttempt, keyword: 'matcha bowl' }];
      }
      if (/FROM public\.competitor_profiles cp/i.test(q)) {
        return [{ id: 55, username_lower: 'tea_studio' }];
      }
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: '91000000000001' }];
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) return [{ pin_id: '91000000000001' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '91000000000001', label: 'Matcha Whisk', is_competitor: true }];
      if (/UPDATE workspace_newborn_pins/i.test(q)) {
        stageUpdateAttempt += 1;
        if (stageUpdateAttempt === 1) throw makePgErr('40P01', 'deadlock on workspace_newborn_pins');
        committedPromotedDestinations = unwrapJsonb(vals[1]);
        return [];
      }
      return [];
    });
    const counter = wrapWithBeginCounter(sql);

    const out = await promoteNewbornCandidates(sql, {
      pinIds: ['91000000000001'],
      workspaceId: 2,
      destinations: {
        promote_to_daily_ssot: true,
        new_folder_name: 'Spring Matcha',
        promote_top_annotation_as_keyword: true,
        promote_to_cluster_seeds: true
      }
    });

    assert.equal(counter.getBeginCount(), 2, 'promoteNewbornCandidates must retry 40P01 deadlock');
    assert.equal(folderCreateAttempt, 2, 'txFolderId must reset to null on retry so folder is re-created after rollback');
    assert.equal(out.folder_id, 702, 'Returned folder_id must reflect committed attempt #2, not rolled-back 701');
    assert.deepEqual(
      out.destinations_applied,
      ['daily_ssot', 'tracked_keywords', 'campaign_folder:702', 'cluster_seeds'],
      'destinations_applied must have zero duplicates from aborted attempt #1'
    );
    assert.deepEqual(committedPromotedDestinations, out.destinations_applied);
    assert.deepEqual(out.keywords_created, [{ id: 902, keyword: 'matcha bowl' }], 'keywords_created must reset cleanly per attempt');
    assert.equal(out.campaign_tracked_count, 1);
    assert.equal(out.cluster_seeds_created, 1);
    assert.equal(out.creator_tracked_count, 1);
  });

  it('retries 40P01 in runModularKeywordIntake outer transaction and resets folderId/folderRow cleanly', async () => {
    let folderAttempts = 0;
    let kwAttempts = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_settings\b/i.test(q)) {
        return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'direct', pin_graph_rules: {}, extraction_targets: {} }];
      }
      if (/FROM newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
      if (/INSERT INTO keyword_folders/i.test(q)) {
        folderAttempts += 1;
        return [{
          id: 800 + folderAttempts, workspace_id: 1, name: 'Retry Camp',
          serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true,
          serp_top_n: 25, pin_graph_rules: {}, metadata: {}
        }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) {
        kwAttempts += 1;
        if (kwAttempts === 1) throw makePgErr('40P01', 'deadlock on tracked_keywords trigger');
        return unwrapJsonb(vals[0]).map((r, i) => ({
          id: 950 + i, keyword: r.keyword, canonical_keyword: toCanonicalKeywordLockSlug(r.keyword),
          category: r.category, metadata: {}, was_inserted: true
        }));
      }
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ keyword_id: 950, was_inserted: true }, { keyword_id: 951, was_inserted: true }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 950, was_inserted: true }, { keyword_id: 951, was_inserted: true }];
      return [];
    });
    const counter = wrapWithBeginCounter(sql);

    const out = await runModularKeywordIntake(sql, {
      keywords: ['cat food', 'cat-bed'],
      workspaceId: 1,
      new_folder_name: 'Retry Camp',
      execution_mode: 'direct',
      run_serp: false,
      run_expansion: false,
      extract_newborn_pins: false,
      env: { NODE_ENV: 'test' }
    });

    assert.equal(counter.getBeginCount(), 2, 'runModularKeywordIntake outer tx must retry 40P01');
    assert.equal(folderAttempts, 2, 'Folder creation must replay cleanly after attempt #1 rollback');
    assert.equal(out.folder_id, 802);
    assert.equal(out.folder_created, true);
    assert.equal(out.keywords.length, 2);
  });
});

describe('158.4 [P2-21] Cmd+K Autocomplete Numeric Prefix Floor (>= 6 Digits) & Bounded candidate_pins', () => {
  it('enforces MIN_NUMERIC_PREFIX_DIGITS = 6 and AUTOCOMPLETE_CANDIDATE_PIN_LIMIT = 500', () => {
    assert.equal(MIN_NUMERIC_PREFIX_DIGITS, 6);
    assert.equal(AUTOCOMPLETE_CANDIDATE_PIN_LIMIT, 500);

    for (const shortNum of ['20', '10', '999', '1299', '12345']) {
      const n = normalizeAutocompleteQuery(shortNum);
      assert.equal(n.isNumericQuery, true);
      assert.equal(n.isNumericPrefixEligible, false, `${shortNum} (<6 digits) must NOT be numeric prefix eligible`);
    }
    for (const longNum of ['123456', '999999', '1098245059167667976']) {
      const n = normalizeAutocompleteQuery(longNum);
      assert.equal(n.isNumericQuery, true);
      assert.equal(n.isNumericPrefixEligible, true, `${longNum} (>=6 digits) MUST be numeric prefix eligible`);
    }
    for (const textQ of ['com', 'diy', 'velvet']) {
      const n = normalizeAutocompleteQuery(textQ);
      assert.equal(n.isNumericQuery, false);
      assert.equal(n.isNumericPrefixEligible, false);
    }
  });

  it('blocks pin_id range scans for 2..5-digit numeric queries while keeping exact pin_id & bounded title/domain search', async () => {
    for (const digits of ['20', '10', '999', '1299', '12345']) {
      const sql = createMockSql(() => []);
      const norm = normalizeAutocompleteQuery(digits);
      await queryAutocompletePins(sql, { wid: 1, norm, lim: 5 });
      const call = sql.calls[0];
      assert.equal(/ump\.pin_id\s*>=/i.test(call.sql), false, `${digits}: must NOT emit pin_id >= range scan`);
      assert.equal(/ump\.pin_id\s*</i.test(call.sql), false, `${digits}: must NOT emit pin_id < range scan`);
      assert.match(call.sql, /ump\.pin_id\s*=\s*\$\d+/i, `${digits}: must preserve O(1) exact pin_id lookup`);
      assert.match(call.sql, /WITH active_kw AS MATERIALIZED[\s\S]*candidate_pins AS MATERIALIZED[\s\S]*LIMIT \$\d+[\s\S]*UNION[\s\S]*LIMIT 1[\s\S]*UNION[\s\S]*LIMIT \$\d+/i);
      assert.ok(call.values.includes(AUTOCOMPLETE_CANDIDATE_PIN_LIMIT), `${digits}: must bind candidate_pins LIMIT cap`);
    }
  });

  it('pushes workspace ownership + Top-N ranking inside candidate_pins BEFORE LIMIT across text/trigram and >=6-digit numeric legs', async () => {
    const sql6 = createMockSql(() => []);
    await queryAutocompletePins(sql6, { wid: 2, norm: normalizeAutocompleteQuery('123456'), lim: 5 });
    const q6 = sql6.calls[0].sql;
    assert.match(q6, /ump\.pin_id >= \$\d+ AND ump\.pin_id < \$\d+/i);
    assert.equal(sql6.calls[0].values.includes('123457'), true);
    assert.match(q6, /ORDER BY ump\.pin_id ASC\s+LIMIT \$\d+/i);

    const sql9 = createMockSql(() => []);
    await queryAutocompletePins(sql9, { wid: 2, norm: normalizeAutocompleteQuery('999999'), lim: 5 });
    assert.match(sql9.calls[0].sql, /ump\.pin_id >= \$\d+/i);
    assert.equal(/ump\.pin_id < \$/i.test(sql9.calls[0].sql), false);
    assert.match(sql9.calls[0].sql, /ORDER BY ump\.pin_id ASC\s+LIMIT \$\d+/i);

    // Common 3-char trigram query ('com') must push workspace EXISTS + Top-N ranking BEFORE LIMIT and eliminate duplicate EXISTS in paged_pins
    const sqlTrgm = createMockSql(() => []);
    await queryAutocompletePins(sqlTrgm, { wid: 2, norm: normalizeAutocompleteQuery('com'), lim: 5, candidateLimit: 999999 });
    const trgmCall = sqlTrgm.calls[0];
    assert.equal(/ump\.pin_id\s*>=/i.test(trgmCall.sql), false);
    assert.equal(trgmCall.values.includes(999999), false, 'Oversized candidateLimit must be clamped');
    assert.equal(trgmCall.values.includes(AUTOCOMPLETE_CANDIDATE_PIN_LIMIT), true);

    const activeKwIdx = trgmCall.sql.indexOf('active_kw AS MATERIALIZED');
    const candIdx = trgmCall.sql.indexOf('candidate_pins AS MATERIALIZED');
    const pagedIdx = trgmCall.sql.indexOf('paged_pins AS MATERIALIZED');
    const anchorsIdx = trgmCall.sql.indexOf('ws_pin_anchors AS');
    assert.ok(activeKwIdx > -1 && activeKwIdx < candIdx && candIdx < pagedIdx && pagedIdx < anchorsIdx, 'CTE order must be active_kw -> candidate_pins -> paged_pins -> ws_pin_anchors');

    const candSection = trgmCall.sql.slice(candIdx, pagedIdx);
    const [textLeg, exactLeg, prefixLeg] = candSection.split(/\bUNION\b/i);
    assert.ok(textLeg && exactLeg && prefixLeg, 'candidate_pins must contain 3 bounded UNION legs');

    // Text/trigram leg: workspace EXISTS before ORDER BY prefix tier + save_count DESC + LIMIT
    assert.match(textLeg, /EXISTS\s*\([\s\S]*keyword_serp_positions[\s\S]*active_kw[\s\S]*competitor_board_pins/i);
    assert.match(textLeg, /ORDER BY[\s\S]*LOWER\(COALESCE\(ump\.title, ''\)\) LIKE[\s\S]*ump\.clean_domain LIKE[\s\S]*ump\.save_count DESC NULLS LAST,\s*ump\.pin_id ASC\s+LIMIT \$\d+/i);
    assert.ok(textLeg.indexOf('EXISTS') < textLeg.indexOf('ORDER BY') && textLeg.indexOf('ORDER BY') < textLeg.indexOf('LIMIT'));

    // Exact pin leg: workspace core + exact-pin (wctp/cbp/cpgs) EXISTS before LIMIT 1 (promoted ads decoupled)
    assert.match(exactLeg, /ump\.pin_id = \$\d+[\s\S]*EXISTS[\s\S]*workspace_creator_tracked_pins[\s\S]*competitor_board_pins[\s\S]*campaign_pin_graph_seeds[\s\S]*LIMIT 1/i);
    assert.equal(/keyword_serp_promoted_pins/i.test(exactLeg), false, 'Promoted ads must be decoupled from Cmd+K exact-pin ownership');

    // >=6-digit numeric prefix leg: workspace EXISTS strictly BEFORE ORDER BY ump.pin_id ASC LIMIT cap
    const q6PrefixLeg = q6.slice(q6.indexOf('candidate_pins AS MATERIALIZED'), q6.indexOf('paged_pins AS MATERIALIZED')).split(/\bUNION\b/i)[2] || '';
    assert.match(q6PrefixLeg, /ump\.pin_id >= \$\d+ AND ump\.pin_id < \$\d+[\s\S]*EXISTS[\s\S]*keyword_serp_positions[\s\S]*ORDER BY ump\.pin_id ASC\s+LIMIT \$\d+/i);
    assert.ok(q6PrefixLeg.indexOf('EXISTS') < q6PrefixLeg.indexOf('LIMIT'), 'Numeric prefix leg must filter workspace ownership before LIMIT');

    // paged_pins must NOT duplicate workspace-ownership EXISTS subqueries
    const pagedSection = trgmCall.sql.slice(pagedIdx, anchorsIdx);
    assert.equal(/\bEXISTS\s*\(/i.test(pagedSection), false, 'paged_pins must not duplicate workspace-ownership EXISTS checks');

    // End-to-end searchMultiEntityAutocomplete preserves title match on short numeric query ('20') without range scan
    const svcSql = createMockSql((q) => {
      if (/FROM paged_pins pp/i.test(q)) {
        return [{
          pin_id: '1098245059167667976', title: '20 Easy Weeknight Dinners',
          clean_domain: 'dinners.example', is_linkless: false, is_hydrated: true,
          image_url: 'https://i.pinimg.com/20.jpg', creator_username: 'chef20',
          save_count: 340, daily_save_velocity: 12.5, is_deleted: false, deleted_status: null
        }];
      }
      return [];
    });
    const out = await searchMultiEntityAutocomplete(svcSql, { query: '20', types: 'pins', workspaceId: 1, forceRefresh: true });
    assert.equal(out.success, true);
    assert.equal(out.entities.pins.length, 1);
    assert.equal(out.entities.pins[0].title, '20 Easy Weeknight Dinners');
    const pinQ = svcSql.calls.find((c) => /FROM paged_pins pp/i.test(c.sql));
    assert.ok(pinQ);
    assert.equal(/ump\.pin_id\s*>=/i.test(pinQ.sql), false);
    assert.equal(pinQ.values.includes(AUTOCOMPLETE_CANDIDATE_PIN_LIMIT), true);
  });
});
