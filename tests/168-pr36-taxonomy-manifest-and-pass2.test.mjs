/**
 * tests/168-pr36-taxonomy-manifest-and-pass2.test.mjs
 *
 * PR #36 Track A Behavioral & Static Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. `COMPACT_MATRIX_BYTE_THRESHOLD = 96 KiB` (< Linux 128 KiB `MAX_ARG_STRLEN`) and unified
 *     DB `MANIFEST_KEY` SSOT in `taxonomy-manifest-planner.mjs` (0 `MANIFEST_GZ_B64` exports,
 *     0 third-party imports, atomic shard signal updates, fail-closed `required: true`).
 *  2. Real CLI subprocess fail-closed lock on `scripts/taxonomy-harvester.mjs --from-manifest`
 *     when `MANIFEST_KEY` is absent (even if legacy `MANIFEST_GZ_B64` env is supplied).
 *  3. Stage 3 Pass 2 `evaluateTaxonomyAutoResume` + `finalizeTaxonomyHarvest`:
 *     - `trigger_source === 'overnight'` signals `needs_resume: true` for wall-clock, rate-limit,
 *       abort, or unfinished work WITHOUT burning external `workflow_dispatch` daily quota.
 *     - Monotonic `no_progress` guard across both overnight and external modes + clean latch reset.
 *     - Full isolation between overnight in-DAG Pass 2 and daytime external `workflow_dispatch` quota.
 *  4. Workflow & hygiene locks for `taxonomy-harvester.yml` and `overnight-orchestrator.yml`
 *     (live verification + 6 negative synthetic regressions via `verifyWorkflowVaultAndDualModeHygiene`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  COMPACT_MATRIX_BYTE_THRESHOLD,
  shouldUseCompactMatrix
} from '../scripts/lib/fleet-matrix.mjs';
import * as manifestPlanner from '../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  buildHarvestManifestSnapshotKey,
  saveHarvestManifestSnapshot,
  recordHarvestManifestShardSignal,
  loadHarvestManifestSnapshot,
  deleteHarvestManifestSnapshot
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  evaluateTaxonomyAutoResume,
  DEFAULT_MAX_TAXONOMY_AUTO_RESUMES
} from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import {
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest
} from '../src/modules/keywords/taxonomy-harvester-core.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  createMockSql,
  loadWorkflowText,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

function createAutoResumeStatefulSql({ remainingDueFn }) {
  const store = new Map();
  const sql = createMockSql((q, vals) => {
    if (/AS remaining_due/i.test(q)) {
      const rem = typeof remainingDueFn === 'function' ? remainingDueFn(q, vals) : Number(remainingDueFn || 0);
      return [{ remaining_due: rem }];
    }
    if (/SELECT payload FROM trends_cache/i.test(q)) {
      const key = `${vals[0]}:${vals[1]}:${vals[2]}`;
      return store.has(key) ? [{ payload: structuredClone(store.get(key)) }] : [];
    }
    if (/INSERT INTO trends_cache/i.test(q)) {
      const key = `${vals[0]}:${vals[1]}:${vals[2]}`;
      const raw = vals[3]?.value ?? vals[3];
      store.set(key, typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw));
      return [];
    }
    if (/UPDATE trends_cache SET payload =/i.test(q)) {
      const raw = vals[0]?.value ?? vals[0];
      const key = `${vals[1]}:${vals[2]}:${vals[3]}`;
      store.set(key, typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw));
      return [];
    }
    return [];
  });
  return { sql, store };
}

async function buildLiveBaselineRepoMap() {
  const wfEntries = await Promise.all(
    EXPECTED_WORKFLOWS.map(async (name) => [`.github/workflows/${name}`, await loadWorkflowText(name)])
  );
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': [
      'inputs:', '  machine-id:', "    default: ''", '  db-hostname:', "    default: ''",
      '  shard-index:', "    default: ''",
      'runs:', "  using: 'node24'", "  main: 'main.mjs'", "  post: 'post.mjs'", "  post-if: 'always()'"
    ].join('\n') + '\n',
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
    '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': [
      'runs:', "  using: 'composite'", '  steps:',
      '    - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0',
      '    - uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0',
      '      with:', '        path: node_modules',
      "        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}",
      '    - shell: bash', '      run: npm ci --omit=dev'
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/action.yml': [
      'inputs:', '  app-public-url:', '    required: true', '  api-secret-key:', '    required: true',
      '  scopes:', '    required: true', 'runs:', "  using: 'node24'", "  main: 'main.mjs'"
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

describe('168.1 COMPACT_MATRIX_BYTE_THRESHOLD (96 KiB) & Unified DB MANIFEST_KEY SSOT', () => {
  it('enforces 96 KiB matrix threshold, removes gzip+b64 manifest exports, and keeps 0 third-party imports', () => {
    assert.equal(COMPACT_MATRIX_BYTE_THRESHOLD, 96 * 1024);
    assert.ok(COMPACT_MATRIX_BYTE_THRESHOLD < 128 * 1024, 'Must stay strictly below Linux 128 KiB MAX_ARG_STRLEN');
    assert.equal(shouldUseCompactMatrix({ itemCount: 10, matrixTasks: [{ blob: 'a'.repeat(90 * 1024) }] }), false);
    assert.equal(shouldUseCompactMatrix({ itemCount: 10, matrixTasks: [{ blob: 'a'.repeat(96 * 1024) }] }), true);

    assert.equal('encodeHarvestManifestBounded' in manifestPlanner, false, 'encodeHarvestManifestBounded must be deleted');
    assert.equal('decodeHarvestManifest' in manifestPlanner, false, 'decodeHarvestManifest must be deleted');

    const closure = inspectStaticImportClosure('scripts/lib/taxonomy-manifest-planner.mjs', process.cwd());
    assert.equal(closure.ok, true, `taxonomy-manifest-planner closure failed: ${JSON.stringify(closure)}`);
    assert.deepEqual(closure.bareThirdPartySpecifiers, []);
    assert.deepEqual(closure.dynamicThirdPartySpecifiers, []);
  });

  it('persists 14.1k slugs in trends_cache, upserts per-shard harvest_manifest_sig rows, aggregates :s0..:s19, cleans up base+signals, and fails closed when missing', async () => {
    const rowsMap = new Map();
    const parsePay = (val) => {
      const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
      return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
    };
    const sql = createMockSql((q, vals, allCalls) => {
      const curCall = allCalls[allCalls.length - 1];
      if (/INSERT INTO trends_cache/i.test(q)) {
        const cacheKind = vals[0] === 'harvest_manifest' || vals[0] === 'harvest_manifest_sig'
          ? vals[0]
          : (/harvest_manifest_sig/i.test(q) ? 'harvest_manifest_sig' : 'harvest_manifest');
        const cc = vals.find((v) => typeof v === 'string' && /^[A-Z]{2}$/.test(v)) || 'US';
        const fk = vals.find((v) => typeof v === 'string' && v.startsWith('manifest:')) || String(vals[2] || '');
        const oidIdx = curCall.paramOids.indexOf(3802);
        const rawPay = oidIdx !== -1 ? vals[oidIdx] : vals[3];
        rowsMap.set(`${cacheKind}|${cc}|${fk}`, parsePay(rawPay));
        return [];
      }
      if (/UPDATE trends_cache/i.test(q)) {
        throw new Error('Contract #5 forbids TOAST-rewriting UPDATE trends_cache on harvest_manifest');
      }
      if (/SELECT[\s\S]*FROM trends_cache/i.test(q)) {
        const arrKeys = vals.find(Array.isArray) || null;
        const wantBase = /harvest_manifest(?!_sig)/i.test(q) || vals.includes('harvest_manifest');
        const wantSig = /harvest_manifest_sig/i.test(q) || vals.includes('harvest_manifest_sig');
        const out = [];
        for (const [k, payload] of rowsMap.entries()) {
          const [kind, , fk] = k.split('|');
          const kindMatch = (wantBase && kind === 'harvest_manifest') || (wantSig && kind === 'harvest_manifest_sig') || (!wantBase && !wantSig);
          const keyMatch = (arrKeys && arrKeys.includes(fk)) || vals.includes(fk);
          if (kindMatch && keyMatch) out.push({ cache_kind: kind, filter_key: fk, payload: structuredClone(payload) });
        }
        return out;
      }
      if (/DELETE FROM trends_cache/i.test(q)) {
        const arrKeys = vals.find(Array.isArray) || null;
        const wantBase = /harvest_manifest(?!_sig)/i.test(q) || vals.includes('harvest_manifest');
        const wantSig = /harvest_manifest_sig/i.test(q) || vals.includes('harvest_manifest_sig');
        const deleted = [];
        for (const k of [...rowsMap.keys()]) {
          const [kind, , fk] = k.split('|');
          const kindMatch = (wantBase && kind === 'harvest_manifest') || (wantSig && kind === 'harvest_manifest_sig') || (!wantBase && !wantSig);
          const keyMatch = (arrKeys && arrKeys.includes(fk)) || vals.includes(fk);
          if (kindMatch && keyMatch) {
            rowsMap.delete(k);
            deleted.push({ filter_key: fk });
          }
        }
        return deleted;
      }
      return [];
    });

    const key = buildHarvestManifestSnapshotKey({ mode: 'scheduled_due', country: 'US' });
    const sigKeyPrefix = key.slice(0, 245);
    const bigDue = Array.from({ length: 14_100 }, (_, i) => ({
      slug: `autumn-idea-${i}`,
      term: `Autumn Idea ${i}`
    }));
    const saved = await saveHarvestManifestSnapshot(sql, { key, items: bigDue, country: 'US', mode: 'scheduled_due' });
    assert.deepEqual([saved.saved, saved.count], [true, 14_100]);
    assert.equal(sql.calls[0].paramOids.includes(3802), true, 'Snapshot must bind payload via OID 3802 jsonbParam');

    // Shard 0 hits soft wall-clock; Shard 7 hits rate_limited + transient errors -> per-shard harvest_manifest_sig rows (0 UPDATEs!)
    await recordHarvestManifestShardSignal(sql, {
      key, country: 'US', workerIndex: 0, softWallClockHit: true, remainingUnprocessed: 120, transientErrors: 2
    });
    await recordHarvestManifestShardSignal(sql, {
      key, country: 'US', workerIndex: 7, rateLimited: true, remainingUnprocessed: 85, transientErrors: 5
    });
    assert.equal(sql.calls.some((c) => /UPDATE trends_cache/i.test(c.sql)), false, 'Per-shard signals must use INSERT upsert, never UPDATE');
    assert.equal(rowsMap.has(`harvest_manifest_sig|US|${sigKeyPrefix}:s0`), true);
    assert.equal(rowsMap.has(`harvest_manifest_sig|US|${sigKeyPrefix}:s7`), true);
    const sigInserts = sql.calls.filter((c) => /INSERT INTO trends_cache/i.test(c.sql) && (c.values.includes('harvest_manifest_sig') || /harvest_manifest_sig/i.test(c.sql)));
    assert.equal(sigInserts.length, 2);
    assert.ok(sigInserts.every((c) => c.values.includes(7200) || /7200|2\s*hours/i.test(c.sql)), 'Per-shard signal rows must use ttlSeconds=7200');

    const withMeta = await loadHarvestManifestSnapshot(sql, { key, country: 'US', required: true, includeMeta: true });
    assert.equal(withMeta.items.length, 14_100);
    assert.deepEqual(withMeta.signals, {
      softWallClockHit: true,
      rateLimited: true,
      aborted: false,
      transientErrors: 7,
      remainingUnprocessed: 205
    });
    const sigSelect = sql.calls.find((c) => /SELECT[\s\S]*FROM trends_cache/i.test(c.sql) && /filter_key\s*=\s*ANY\(/i.test(c.sql));
    assert.ok(sigSelect, 'loadHarvestManifestSnapshot(includeMeta: true) must aggregate :s0..:s19 via filter_key = ANY(...)');
    const queriedKeys = sigSelect.values.find(Array.isArray) || [];
    assert.equal(queriedKeys.includes(`${sigKeyPrefix}:s0`) && queriedKeys.includes(`${sigKeyPrefix}:s19`), true);

    // deleteHarvestManifestSnapshot cleans up base harvest_manifest row AND :s0..:s19 signal rows
    await deleteHarvestManifestSnapshot(sql, { key, country: 'US' });
    assert.equal(rowsMap.size, 0, 'deleteHarvestManifestSnapshot must delete base row + :s0..:s19 signal rows');

    // Int32 overflow / negative delta clamp (<= 100_000_000 and >= 0) & invalid nowMs fallback
    const clampSql = createMockSql(() => []);
    await recordHarvestManifestShardSignal(clampSql, {
      key, country: 'US', workerIndex: 3, transientErrors: 9_999_999_999, remainingUnprocessed: -42, nowMs: Number.NaN
    });
    const clampOidIdx = clampSql.calls[0].paramOids.indexOf(3802);
    const clampPayload = parsePay(clampOidIdx !== -1 ? clampSql.calls[0].values[clampOidIdx] : clampSql.calls[0].values[3]);
    assert.deepEqual(
      [clampPayload.soft_wall_clock_hit, clampPayload.rate_limited, clampPayload.aborted, clampPayload.transient_errors, clampPayload.remaining_unprocessed],
      [false, false, false, 100_000_000, 0]
    );
    assert.match(String(clampPayload.last_signal_at || ''), /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(clampSql.calls[0].values.includes(`${sigKeyPrefix}:s3`), true);

    // Fail-closed required: true checks (missing key, missing SQL, expired/missing row, empty items, fatal PG error)
    await assert.rejects(() => loadHarvestManifestSnapshot(sql, { key: '', required: true }), /MANIFEST_KEY is required/i);
    await assert.rejects(() => loadHarvestManifestSnapshot(null, { key, required: true }), /SQL client is required/i);
    await assert.rejects(() => loadHarvestManifestSnapshot(createMockSql(() => []), { key, required: true }), /missing, expired, or empty/i);
    await assert.rejects(() => loadHarvestManifestSnapshot(createMockSql(() => [{ payload: { items: [] } }]), { key, required: true }), /missing, expired, or empty/i);

    const fatalErr = Object.assign(new Error('relation "trends_cache" does not exist'), { code: '42P01' });
    const fatalSql = createMockSql(() => { throw fatalErr; });
    await assert.rejects(() => loadHarvestManifestSnapshot(fatalSql, { key, required: true }), (e) => e === fatalErr);
    await assert.rejects(() => recordHarvestManifestShardSignal(fatalSql, { key, workerIndex: 0, softWallClockHit: true }), (e) => e === fatalErr);
  });
});

describe('168.2 CLI --from-manifest Fail-Closed Lock & Strict Array Contract', () => {
  it('exits non-zero when --from-manifest lacks MANIFEST_KEY even if legacy MANIFEST_GZ_B64 is set', async () => {
    const cliPath = path.resolve(process.cwd(), 'scripts', 'taxonomy-harvester.mjs');
    const env = { ...process.env, MANIFEST_GZ_B64: 'H4sIAAAAAAAAA4uOBQApu0wNAgAAAA==', DATABASE_URL: '' };
    delete env.MANIFEST_KEY;

    const proc = spawnSync(process.execPath, [cliPath, '--from-manifest', '--worker-index=0', '--worker-total=1'], {
      env,
      encoding: 'utf8',
      timeout: 15_000
    });
    assert.notEqual(proc.status, 0, 'Missing MANIFEST_KEY in --from-manifest must fail closed with non-zero exit');
    assert.match(`${proc.stdout}\n${proc.stderr}`, /MANIFEST_KEY.*required/i);

    await assert.rejects(
      () => harvestTermsFromManifest('H4sIAAAAAAAAA4uOBQApu0wNAgAAAA=='),
      TypeError,
      'harvestTermsFromManifest must reject string manifests'
    );
  });
});

describe('168.3 Stage 3 Pass 2 evaluateTaxonomyAutoResume & Overnight Quota Preservation', () => {
  it('signals in-DAG Pass 2 on overnight interruptions without burning external quota and enforces monotonic no_progress', async () => {
    const slugs = ['slug-a', 'slug-b', 'slug-c', 'slug-d'];
    const fixedNow = Date.parse('2026-12-22T03:00:00.000Z');

    // 1. Overnight Pass 1: soft wall-clock, rate-limit, abort, or stage1 failure -> needs_resume: true, resume_count stays 0
    for (const [label, opts, expInt] of [
      ['soft_wall_clock', { softWallClockHit: true }, 'soft_wall_clock'],
      ['rate_limited', { rateLimited: true }, 'rate_limited'],
      ['aborted', { aborted: true }, 'aborted'],
      ['stage1_failure', { stage1Result: 'failure' }, 'stage1_failure'],
      ['remaining_due', {}, 'remaining_due']
    ]) {
      const { sql, store } = createAutoResumeStatefulSql({ remainingDueFn: 2 });
      const res = await evaluateTaxonomyAutoResume(sql, {
        slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'overnight', nowMs: fixedNow, ...opts
      });
      assert.deepEqual(
        [res.needs_resume, res.in_dag_resume, res.resume_count, res.remaining_due, res.reason, res.interruption],
        [true, true, 0, 2, 'in_dag_resume_requested', expInt],
        `Overnight ${label} must request in-DAG Pass 2 with 0 external quota burned`
      );
      const savedRow = [...store.values()][0];
      assert.equal(savedRow.resume_count, 0, 'Overnight Pass 2 must NEVER increment external resume_count');
      assert.equal(savedRow.in_dag_last_remaining_due, 2);
      assert.equal(savedRow.last_remaining_due, undefined, 'Overnight must not pollute daytime external progress latch');
    }

    // 2. Overnight Pass 1 -> Pass 2 no_progress halt -> Pass 2 complete clears latch -> Daytime manual keeps full 0/3 quota
    let rem = 1500;
    const { sql, store } = createAutoResumeStatefulSql({ remainingDueFn: () => rem });

    const ovPass1 = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'overnight', rateLimited: true, nowMs: fixedNow
    });
    assert.deepEqual([ovPass1.needs_resume, ovPass1.resume_count, ovPass1.in_dag_resume], [true, 0, true]);

    // Stalled Pass 2 (remaining unchanged at 1500) -> monotonic no_progress halts cleanly
    const ovPass2Stalled = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'overnight', nowMs: fixedNow + 60_000
    });
    assert.deepEqual(
      [ovPass2Stalled.needs_resume, ovPass2Stalled.reason, ovPass2Stalled.prev_remaining_due, ovPass2Stalled.resume_count],
      [false, 'no_progress', 1500, 0]
    );

    // Completed Pass 2 (remaining drops to 0) -> clears in_dag_last_remaining_due latch
    rem = 0;
    const ovPass2Done = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'overnight', nowMs: fixedNow + 120_000
    });
    assert.deepEqual([ovPass2Done.needs_resume, ovPass2Done.reason, ovPass2Done.resume_count], [false, 'complete', 0]);
    assert.equal([...store.values()][0].in_dag_last_remaining_due, undefined);

    // Later same UTC day: manual run still has full 3/3 external quota & independent monotonic guard
    rem = 800;
    const man1 = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', nowMs: fixedNow + 3_600_000
    });
    assert.deepEqual([man1.needs_resume, man1.in_dag_resume, man1.resume_count, man1.max_resumes], [true, false, 1, DEFAULT_MAX_TAXONOMY_AUTO_RESUMES]);

    // Manual run with 0 progress (still 800) -> no_progress without burning slot #2
    const manNoProg = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', nowMs: fixedNow + 3_900_000
    });
    assert.deepEqual([manNoProg.needs_resume, manNoProg.reason, manNoProg.resume_count], [false, 'no_progress', 1]);

    // Manual rate-limit still suppresses external dispatch storm
    rem = 400;
    const manRl = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', rateLimited: true, nowMs: fixedNow + 4_000_000
    });
    assert.deepEqual([manRl.needs_resume, manRl.reason, manRl.resume_count], [false, 'rate_limited', 1]);

    // Manual progress burns slots #2 and #3, then caps at max_resumes_reached
    const man2 = await evaluateTaxonomyAutoResume(sql, { slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', nowMs: fixedNow + 4_100_000 });
    rem = 150;
    const man3 = await evaluateTaxonomyAutoResume(sql, { slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', nowMs: fixedNow + 4_200_000 });
    rem = 50;
    const man4 = await evaluateTaxonomyAutoResume(sql, { slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'manual', nowMs: fixedNow + 4_300_000 });
    assert.deepEqual([man2.needs_resume, man2.resume_count, man3.needs_resume, man3.resume_count], [true, 2, true, 3]);
    assert.deepEqual([man4.needs_resume, man4.capped, man4.reason, man4.resume_count], [false, true, 'max_resumes_reached', 3]);

    // Cancelled Stage 1 never requests resume
    const cancelled = await evaluateTaxonomyAutoResume(sql, {
      slugs, mode: 'scheduled_due', country: 'US', triggerSource: 'overnight', stage1Result: 'cancelled', nowMs: fixedNow
    });
    assert.deepEqual([cancelled.needs_resume, cancelled.reason], [false, 'stage1_cancelled']);

    // finalizeTaxonomyHarvest wires triggerSource & signals through to evaluateTaxonomyAutoResume
    const { sql: finSql } = createAutoResumeStatefulSql({ remainingDueFn: 3 });
    const fin = await finalizeTaxonomyHarvest(finSql, {
      slugs: ['slug-a', 'slug-b', 'slug-c'],
      mode: 'scheduled_due',
      country: 'US',
      triggerSource: 'overnight',
      rateLimited: true,
      autoResume: true
    });
    assert.deepEqual(
      [fin.auto_resume?.needs_resume, fin.auto_resume?.in_dag_resume, fin.auto_resume?.resume_count, fin.auto_resume?.interruption],
      [true, true, 0, 'rate_limited']
    );
  });
});

describe('168.4 Live & Synthetic Workflow Hygiene Locks (Zero MANIFEST_GZ_B64 & Stage 3 Pass 2 DAG)', () => {
  it('verifies live workflows and rejects every MANIFEST_GZ_B64 or taxonomy-harvester-pass2 regression', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);

    const taxYml = await loadWorkflowText('taxonomy-harvester.yml');
    const ovYml = await loadWorkflowText('overnight-orchestrator.yml');

    assert.equal(/MANIFEST_GZ_B64|manifest_gz_b64|manifest-gz-b64/.test(taxYml), false, 'taxonomy-harvester.yml must have 0 MANIFEST_GZ_B64 refs');
    assert.match(taxYml, /needs_resume:[\s\S]*value:\s*\$\{\{\s*jobs\.finalize-and-notify\.outputs\.needs_resume\s*\}\}/);
    assert.match(taxYml, /needs_resume:\s*\$\{\{\s*steps\.finalize\.outputs\.needs_resume\s*\}\}/);
    assert.match(taxYml, /STAGE1_RESULT:\s*\$\{\{\s*needs\.harvest-shard\.result\s*\}\}/);
    assert.match(taxYml, /inputs\.trigger_source != 'overnight'/);

    assert.match(ovYml, /^\s{2}taxonomy-harvester-pass2:\s*$/m);
    assert.match(ovYml, /if:\s*always\(\) && !cancelled\(\) && needs\.taxonomy-harvester\.outputs\.needs_resume == 'true'/);
    assert.match(ovYml, /creator-profile-metrics:[\s\S]*?needs:\s*\[preflight-guard,\s*creator-sync,\s*taxonomy-harvester,\s*taxonomy-harvester-pass2\]/);

    const base = await buildLiveBaselineRepoMap();
    const regressions = [
      [
        're-introducing MANIFEST_GZ_B64 in taxonomy-harvester.yml',
        { '.github/workflows/taxonomy-harvester.yml': taxYml.replace('MANIFEST_KEY:', 'MANIFEST_GZ_B64: ""\n          MANIFEST_KEY:') },
        /forbidden MANIFEST_GZ_B64/i
      ],
      [
        'dropping workflow_call.outputs.needs_resume in taxonomy-harvester.yml',
        { '.github/workflows/taxonomy-harvester.yml': taxYml.replace('value: ${{ jobs.finalize-and-notify.outputs.needs_resume }}', 'value: ""') },
        /workflow_call and finalize-and-notify job must expose needs_resume/i
      ],
      [
        'dropping taxonomy-harvester-pass2 job from overnight-orchestrator.yml',
        { '.github/workflows/overnight-orchestrator.yml': ovYml.replace(/\n  taxonomy-harvester-pass2:[\s\S]*?(?=\n  # =+\n  # STAGE 4:)/, '\n') },
        /missing required stage job "taxonomy-harvester-pass2"/i
      ],
      [
        'removing needs_resume gate from taxonomy-harvester-pass2',
        { '.github/workflows/overnight-orchestrator.yml': ovYml.replace("needs.taxonomy-harvester.outputs.needs_resume == 'true'", 'true') },
        /taxonomy-harvester-pass2.*needs\.taxonomy-harvester\.outputs\.needs_resume == 'true'/i
      ],
      [
        'dropping taxonomy-harvester-pass2 from creator-profile-metrics.needs',
        { '.github/workflows/overnight-orchestrator.yml': ovYml.replace('[preflight-guard, creator-sync, taxonomy-harvester, taxonomy-harvester-pass2]', '[preflight-guard, taxonomy-harvester]') },
        /creator-profile-metrics.*taxonomy-harvester-pass2/i
      ],
      [
        'leaking COOKIE_ENCRYPTION_KEY into taxonomy-harvester-pass2',
        { '.github/workflows/overnight-orchestrator.yml': ovYml.replace('  taxonomy-harvester-pass2:\n', '  taxonomy-harvester-pass2:\n    # COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}\n') },
        /taxonomy-harvester-pass2.*COOKIE_ENCRYPTION_KEY/i
      ]
    ];

    for (const [label, overrides, pattern] of regressions) {
      await withTempSyntheticRepo('pae-168-neg-', { ...base, ...overrides }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          pattern,
          `Expected failure matching ${pattern} for: ${label}`
        );
      });
    }
  });
});
