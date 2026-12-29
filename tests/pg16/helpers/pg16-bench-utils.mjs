/**
 * tests/pg16/helpers/pg16-bench-utils.mjs
 *
 * Shared deterministic PostgreSQL 16 benchmark & EXPLAIN SSOT helper (< 240 LOC):
 *  - Unclamped CI-identical CPU baseline calibration (`measurePg16CpuScale`)
 *  - Transaction-safe GIN pending-list flush (`flushGinPendingList`)
 *  - Cumulative plan analyzer (`analyzeExplainPlan`)
 *  - Warmed `TIMING OFF` + `BUFFERS` best-of-5 EXPLAIN runners (`runWarmedExplain`, `runWarmedCapturedExplain`)
 *  - Hardware-independent plan/buffer + jitter-proof scaled latency assertions (`assertExplainPerfLock`)
 */

import assert from 'node:assert/strict';

export const EXPECTED_V6_BASE_TABLE_COUNT = 45;

const EXPLAIN_TIMING_OFF_OPTS = 'ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON';
const VALID_REGCLASS_RE = /^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/i;

function unwrapPlanRoot(planJson) {
  if (Array.isArray(planJson)) {
    const first = planJson[0];
    return Array.isArray(first?.['QUERY PLAN']) ? (first['QUERY PLAN'][0] || null) : (first || null);
  }
  if (Array.isArray(planJson?.['QUERY PLAN'])) return planJson['QUERY PLAN'][0] || null;
  return planJson && typeof planJson === 'object' ? planJson : null;
}

export async function measurePg16CpuScale(sql) {
  await sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT COUNT(*), SUM(g::bigint) FROM generate_series(1, 10000) g;`;
  const samplesMs = [];
  for (let i = 0; i < 5; i += 1) {
    const rows = await sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT COUNT(*), SUM(g::bigint) FROM generate_series(1, 10000) g;`;
    const root = unwrapPlanRoot(rows);
    assert.ok(root?.Plan, 'measurePg16CpuScale: expected valid PG16 EXPLAIN JSON plan');
    const ms = Number(root['Execution Time']);
    assert.ok(Number.isFinite(ms) && ms >= 0, `measurePg16CpuScale: invalid Execution Time ${root['Execution Time']}`);
    samplesMs.push(ms);
  }
  const baselineMs = Math.min(...samplesMs);
  const cpuScale = Math.min(4.0, Math.max(1.0, baselineMs / 1.5));
  return { cpuScale, baselineMs, samplesMs };
}

export async function flushGinPendingList(sql, indexRegclass) {
  assert.equal(typeof indexRegclass, 'string', 'flushGinPendingList: indexRegclass must be a string');
  const trimmed = indexRegclass.trim();
  assert.match(trimmed, VALID_REGCLASS_RE, `flushGinPendingList: invalid index identifier "${indexRegclass}"`);
  const [row] = await sql`SELECT pg_catalog.gin_clean_pending_list(${trimmed}::regclass) AS flushed_pages;`;
  return Number(row?.flushed_pages ?? 0);
}

export function analyzeExplainPlan(planJson) {
  const root = unwrapPlanRoot(planJson);
  assert.ok(root?.Plan && typeof root.Plan === 'object', 'analyzeExplainPlan: missing root Plan object');
  const plan = root.Plan;
  const nodeTypesSet = new Set();
  const indexNamesSet = new Set();
  const seqScanSet = new Set();
  let hasOneTimeFilter = false;
  let subPlanCount = 0;
  let cteScanCount = 0;

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const nt = node['Node Type'];
    if (typeof nt === 'string') {
      nodeTypesSet.add(nt);
      if (nt === 'Seq Scan' && typeof node['Relation Name'] === 'string') seqScanSet.add(node['Relation Name']);
      if (nt === 'CTE Scan') cteScanCount += 1;
    }
    if (typeof node['Index Name'] === 'string' && node['Index Name'].length > 0) indexNamesSet.add(node['Index Name']);
    if (typeof node['One-Time Filter'] === 'string' && node['One-Time Filter'].length > 0) hasOneTimeFilter = true;
    if (node['Parent Relationship'] === 'SubPlan' || (typeof node['Subplan Name'] === 'string' && /^(?:SubPlan|InitPlan)\b/.test(node['Subplan Name']))) subPlanCount += 1;
    if (Array.isArray(node.Plans)) for (const child of node.Plans) visit(child);
  };
  visit(plan);

  const sharedHitBlocks = Number(plan['Shared Hit Blocks'] ?? 0);
  const sharedReadBlocks = Number(plan['Shared Read Blocks'] ?? 0);
  return {
    executionTimeMs: Number(root['Execution Time'] ?? NaN),
    planningTimeMs: Number(root['Planning Time'] ?? 0),
    jitPresent: root.JIT !== undefined && root.JIT !== null,
    sharedHitBlocks,
    sharedReadBlocks,
    totalSharedBlocks: sharedHitBlocks + sharedReadBlocks,
    tempWrittenBlocks: Number(plan['Temp Written Blocks'] ?? 0),
    nodeTypes: [...nodeTypesSet],
    indexNames: [...indexNamesSet],
    seqScanRelations: [...seqScanSet],
    hasOneTimeFilter,
    subPlanCount,
    cteScanCount
  };
}

export async function runWarmedExplain(runExplainWithOptsFn, { warmup = 1, samples = 5 } = {}) {
  assert.equal(typeof runExplainWithOptsFn, 'function', 'runWarmedExplain: callback must be a function');
  assert.ok(Number.isInteger(warmup) && warmup >= 0, `runWarmedExplain: invalid warmup=${warmup}`);
  assert.ok(Number.isInteger(samples) && samples >= 1, `runWarmedExplain: invalid samples=${samples}`);
  for (let w = 0; w < warmup; w += 1) await runExplainWithOptsFn(EXPLAIN_TIMING_OFF_OPTS);
  const runsMs = [];
  let minMs = Infinity;
  let maxMs = -Infinity;
  let bestPlan = null;
  let bestAnalysis = null;
  for (let s = 0; s < samples; s += 1) {
    const planRoot = unwrapPlanRoot(await runExplainWithOptsFn(EXPLAIN_TIMING_OFF_OPTS));
    assert.ok(planRoot?.Plan, `runWarmedExplain: sample ${s} missing EXPLAIN JSON Plan`);
    assert.equal(planRoot.Plan['Actual Total Time'], undefined, 'runWarmedExplain: EXPLAIN must use TIMING OFF');
    assert.equal(typeof planRoot.Plan['Shared Hit Blocks'], 'number', 'runWarmedExplain: EXPLAIN must enable BUFFERS');
    const analysis = analyzeExplainPlan(planRoot);
    assert.ok(Number.isFinite(analysis.executionTimeMs), `runWarmedExplain: invalid Execution Time on sample ${s}`);
    runsMs.push(analysis.executionTimeMs);
    if (analysis.executionTimeMs > maxMs) maxMs = analysis.executionTimeMs;
    if (analysis.executionTimeMs < minMs) {
      minMs = analysis.executionTimeMs;
      bestPlan = planRoot;
      bestAnalysis = analysis;
    }
  }
  return { minMs, maxMs, runsMs, bestPlan, analysis: bestAnalysis };
}

export function assertExplainPerfLock(result, opts = {}) {
  const {
    label = 'EXPLAIN',
    cpuScale = 1.0,
    maxBaseMs = null,
    maxSharedBlocks = null,
    maxTempWrittenBlocks = 0,
    requiredIndex = null,
    requiredNodeTypes = null,
    requireOneTimeFilter = false,
    forbidSeqScanTables = null,
    forbidSubPlans = false,
    forbidCteScans = false
  } = opts;
  assert.ok(result?.bestPlan?.Plan && result?.analysis, `${label}: missing warmed EXPLAIN result`);
  const a = result.analysis;
  assert.equal(a.jitPresent, false, `${label}: must contain 0 JIT blocks`);
  if (Number.isFinite(maxSharedBlocks)) {
    assert.ok(
      a.totalSharedBlocks <= maxSharedBlocks,
      `${label}: shared blocks ${a.totalSharedBlocks} (hit=${a.sharedHitBlocks}, read=${a.sharedReadBlocks}) exceeded cap ${maxSharedBlocks}`
    );
  }
  if (Number.isFinite(maxTempWrittenBlocks)) {
    assert.ok(a.tempWrittenBlocks <= maxTempWrittenBlocks, `${label}: temp written blocks ${a.tempWrittenBlocks} exceeded cap ${maxTempWrittenBlocks}`);
  }
  if (requiredIndex) {
    for (const idx of (Array.isArray(requiredIndex) ? requiredIndex : [requiredIndex])) {
      assert.ok(a.indexNames.includes(idx), `${label}: expected index "${idx}", saw [${a.indexNames.join(', ')}]`);
    }
  }
  if (Array.isArray(requiredNodeTypes) && requiredNodeTypes.length > 0) {
    for (const nt of requiredNodeTypes) {
      assert.ok(a.nodeTypes.includes(nt), `${label}: expected node type "${nt}", saw [${a.nodeTypes.join(', ')}]`);
    }
  }
  if (requireOneTimeFilter) assert.equal(a.hasOneTimeFilter, true, `${label}: expected PG16 One-Time Filter gate in plan`);
  if (Array.isArray(forbidSeqScanTables) && forbidSeqScanTables.length > 0) {
    for (const tbl of forbidSeqScanTables) {
      assert.equal(a.seqScanRelations.includes(tbl), false, `${label}: forbidden Seq Scan on "${tbl}" (seqScans=[${a.seqScanRelations.join(', ')}])`);
    }
  }
  if (forbidSubPlans) assert.equal(a.subPlanCount, 0, `${label}: expected 0 SubPlan/InitPlan nodes, saw ${a.subPlanCount}`);
  if (forbidCteScans) assert.equal(a.cteScanCount, 0, `${label}: expected 0 CTE Scan nodes, saw ${a.cteScanCount}`);
  if (Number.isFinite(maxBaseMs)) {
    assert.ok(Number.isFinite(cpuScale) && cpuScale >= 1.0, `${label}: invalid cpuScale=${cpuScale}`);
    const ceilingMs = maxBaseMs * cpuScale;
    assert.ok(
      result.minMs < ceilingMs,
      `${label}: minMs=${result.minMs.toFixed(3)}ms (runs=[${result.runsMs.map((x) => x.toFixed(2)).join(',')}]) >= ${ceilingMs.toFixed(2)}ms (base=${maxBaseMs}ms * scale=${cpuScale.toFixed(2)}, bufs=${a.totalSharedBlocks})`
    );
  }
  return a;
}

export function createExplainRecorder(sqlOrTx, captured) {
  return new Proxy(sqlOrTx, {
    apply(target, thisArg, args) {
      const pending = Reflect.apply(target, thisArg, args);
      if (!Array.isArray(args[0]) || !Object.hasOwn(args[0], 'raw') || !pending || typeof pending.then !== 'function') return pending;
      const origThen = pending.then.bind(pending);
      let recorded = false;
      Object.defineProperty(pending, 'then', {
        value(onFulfilled, onRejected) {
          if (!recorded) { recorded = true; captured.push({ strings: args[0], values: args.slice(1) }); }
          return origThen(onFulfilled, onRejected);
        },
        configurable: true, enumerable: false, writable: true
      });
      return pending;
    }
  });
}

export async function runWarmedCapturedExplain(sqlOrTx, entry, { warmup = 1, samples = 5 } = {}) {
  assert.ok(entry && Array.isArray(entry.strings), 'runWarmedCapturedExplain: missing captured query entry');
  return runWarmedExplain((explainOpts) => {
    const head = `EXPLAIN (${explainOpts})\n${entry.strings[0]}`;
    const expTpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
    return sqlOrTx(expTpl, ...entry.values);
  }, { warmup, samples });
}
