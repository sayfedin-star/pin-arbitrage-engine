/**
 * tests/187-pr40-workflow-finalize-gates-and-fanout-split.test.mjs
 *
 * PR #40 Pillar 2 Behavioral & Static CI Hygiene Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  1. Live 9-workflow `verifyWorkflowVaultAndDualModeHygiene(process.cwd())` asserting `[ok, 9, 25, 25, 0]`,
 *     zero-checkout `ubuntu-slim` `finalize-gate` across Stages 1-5, Stage 1 `outputs.needs_resume` preservation
 *     (0 inline `exit 1`), Stage 2 `id: consolidate`, and Stage 1-2 Cache-vs-Fan-Out split.
 *  2. Behavioral truth-table evaluation of the LIVE GitHub Actions `if:` expressions extracted from all 5
 *     `finalize-gate` jobs and Stage 1 & 2 `post-crawl-fanout` vs `invalidate` steps.
 *  3. Comprehensive negative synthetic regression locks via `withTempSyntheticRepo` (0 `node:fs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  EXPECTED_WORKFLOWS,
  NOTIFY_FANOUT_ACTION_RE,
  splitWorkflowJobs,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  collectMultilineKeyEntries
} from '../scripts/lib/workflow-hygiene-rules.mjs';
import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';
import { loadWorkflowText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const CHECKOUT_SHA = 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09';
const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

const STAGE_GATE_EXPECTED = Object.freeze([
  ['keyword-intelligence-velocity.yml', ['dispatch', 'phase1a-serp', 'phase1b-velocity', 'consolidate']],
  ['crawler-pipeline.yml', ['dispatch', 'crawl-fleet', 'consolidate']],
  ['taxonomy-harvester.yml', ['plan-fleet', 'harvest-shard', 'finalize-and-notify']],
  ['creator-profile-metrics.yml', ['plan-metrics', 'sync-metrics', 'finalize-and-notify']],
  ['domain-intelligence.yml', ['plan-domains', 'enrich-domains', 'notify-cache']],
  ['newborn-hunter.yml', ['dispatch', 'hunter-fleet', 'consolidate']],
  ['related-pins-crawler.yml', ['check-seeds', 'crawl-seeds', 'plan-enrich', 'enrich-candidates', 'consolidate']]
]);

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
      `    - uses: ${SETUP_NODE_SHA} # v5.0.0`,
      `    - uses: ${CACHE_SHA} # v5.1.0`,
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

/**
 * Pure zero-eval recursive-descent evaluator for GitHub Actions `if:` boolean expressions
 * (supports `&&`, `||`, `!`, `(...)`, `==`, `!=`, string literals, `always()`, `success()`,
 * `cancelled()`, and dotted property lookups like `needs.dispatch.result`).
 */
function evalGhaIf(expr, ctx) {
  const tokens = [];
  let i = 0;
  const s = String(expr || '').trim();
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
    if (s.startsWith('&&', i) || s.startsWith('||', i) || s.startsWith('==', i) || s.startsWith('!=', i)) {
      tokens.push({ t: s.slice(i, i + 2) }); i += 2; continue;
    }
    if ('()!'.includes(s[i])) { tokens.push({ t: s[i] }); i++; continue; }
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i++]; let v = '';
      while (i < s.length && s[i] !== q) v += s[i++];
      if (s[i] !== q) throw new Error(`Unterminated string in: ${expr}`);
      i++; tokens.push({ t: 'STR', v }); continue;
    }
    const m = s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_.-]*(?:\(\))?/);
    if (!m) throw new Error(`Unexpected token at ${i} in: ${expr}`);
    tokens.push({ t: 'IDENT', v: m[0] }); i += m[0].length;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (expected) => {
    const tok = tokens[pos++];
    if (expected && (!tok || tok.t !== expected)) throw new Error(`Expected ${expected}, got ${tok?.t || 'EOF'}`);
    return tok;
  };
  const lookup = (ident) => {
    if (ident === 'always()') return true;
    if (ident === 'cancelled()') return Boolean(ctx.cancelled);
    if (ident === 'success()') return ctx.stepSuccess !== false && !ctx.cancelled;
    if (ident === 'true') return true;
    if (ident === 'false') return false;
    return ident.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : ''), ctx) ?? '';
  };
  let parseOr;
  const parsePrimary = () => {
    const tok = peek();
    if (!tok) throw new Error(`Unexpected EOF in: ${expr}`);
    if (tok.t === '(') { take('('); const v = parseOr(); take(')'); return v; }
    if (tok.t === 'STR') return take('STR').v;
    if (tok.t === 'IDENT') return lookup(take('IDENT').v);
    throw new Error(`Unexpected token ${tok.t} in: ${expr}`);
  };
  const parseCmp = () => {
    const left = parsePrimary();
    if (peek()?.t === '==' || peek()?.t === '!=') {
      const op = take().t;
      const right = parsePrimary();
      return op === '==' ? String(left) === String(right) : String(left) !== String(right);
    }
    return left;
  };
  const parseUnary = () => (peek()?.t === '!' ? (take('!'), !parseUnary()) : parseCmp());
  const parseAnd = () => { let v = parseUnary(); while (peek()?.t === '&&') { take('&&'); const r = parseUnary(); v = Boolean(v) && Boolean(r); } return v; };
  parseOr = () => { let v = parseAnd(); while (peek()?.t === '||') { take('||'); const r = parseAnd(); v = Boolean(v) || Boolean(r); } return v; };
  const result = Boolean(parseOr());
  assert.equal(pos, tokens.length, `Unparsed trailing tokens in: ${expr}`);
  return result;
}

function extractStepIfByEndpoint(wfText, jobName, endpointSubstr) {
  const { steps } = splitJobSteps(splitWorkflowJobs(wfText).get(jobName) || []);
  const matched = steps.find((st) => {
    if (!NOTIFY_FANOUT_ACTION_RE.test(st.join('\n'))) return false;
    const norm = normalizeStepLines(st);
    const secIndent = (st[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    const ep = scanYamlSectionEntries(norm, secIndent, 'with').find(([k]) => k === 'endpoint')?.[1] || '';
    return ep.includes(endpointSubstr);
  });
  assert.ok(matched, `Expected notify-fanout step with endpoint ${endpointSubstr} in job ${jobName}`);
  return collectMultilineKeyEntries(normalizeStepLines(matched), new Set(['if']))[0]?.value || '';
}

describe('187.1 Live 10-Workflow Hygiene, 27-Job DB Parity & Pillar 2 Contracts', () => {
  it('passes live 10-workflow hygiene [ok, 10, 27, 27, 0] and locks all 7 workflow finalize-gate jobs & Stages 1-2 fanout split', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);
    assert.equal(live.dbJobs.some((j) => j.endsWith(':finalize-gate')), false, 'finalize-gate must NEVER register as a DB job');

    const closure = inspectStaticImportClosure('scripts/lib/workflow-hygiene-gates.mjs', process.cwd());
    assert.deepEqual([closure.ok, closure.bareThirdPartySpecifiers.length, closure.dynamicThirdPartySpecifiers.length], [true, 0, 0]);

    for (const [wfName, expectedNeeds] of STAGE_GATE_EXPECTED) {
      const wfText = await loadWorkflowText(wfName);
      const jobs = splitWorkflowJobs(wfText);
      const gateLines = jobs.get('finalize-gate');
      assert.ok(gateLines, `${wfName}: missing finalize-gate`);
      const gateTxt = gateLines.join('\n');
      assert.match(gateTxt, /^\s*runs-on:\s*ubuntu-slim\s*$/m, `${wfName}: finalize-gate must use ubuntu-slim`);
      assert.match(gateTxt, /^\s*timeout-minutes:\s*5\s*$/m, `${wfName}: finalize-gate must set timeout-minutes: 5`);
      assert.equal(gateTxt.includes('actions/checkout'), false, `${wfName}: finalize-gate must have 0 checkout`);
      assert.equal(gateTxt.includes('setup-db-bridge'), false, `${wfName}: finalize-gate must have 0 DB bridge`);
      assert.equal(gateTxt.includes('setup-pae-node'), false, `${wfName}: finalize-gate must have 0 setup-pae-node`);
      assert.equal(/\bsecrets\s*(?:\.|\[)/.test(gateTxt), false, `${wfName}: finalize-gate must have 0 secrets`);
      for (const dep of expectedNeeds) assert.ok(gateTxt.includes(dep), `${wfName}: finalize-gate missing dep ${dep}`);
    }

    const kwi = await loadWorkflowText('keyword-intelligence-velocity.yml');
    const kwiCons = splitWorkflowJobs(kwi).get('consolidate').join('\n');
    assert.equal(/\bexit\s+1\b/.test(kwiCons), false, 'Stage 1 consolidate must have 0 inline exit 1');
    assert.match(kwi, /outputs:\s*\n\s*needs_resume:[\s\S]*?value:\s*\$\{\{\s*jobs\.consolidate\.outputs\.needs_resume\s*\}\}/);
    assert.ok(kwiCons.includes("needs.dispatch.outputs.task_count != '0' || inputs.intake_batch_id != ''"));

    const cr = await loadWorkflowText('crawler-pipeline.yml');
    const crCons = splitWorkflowJobs(cr).get('consolidate').join('\n');
    assert.match(crCons, /^\s*id:\s*consolidate\s*$/m, 'Stage 2 consolidate Step 4 must declare id: consolidate');

    const tax = await loadWorkflowText('taxonomy-harvester.yml');
    assert.match(tax, /value:\s*\$\{\{\s*jobs\.finalize-and-notify\.outputs\.needs_resume\s*\}\}/);
    const cpm = await loadWorkflowText('creator-profile-metrics.yml');
    const cpmFin = splitWorkflowJobs(cpm).get('finalize-and-notify').join('\n');
    assert.match(cpmFin, /runs-on:\s*ubuntu-latest/);
    assert.match(cpmFin, /node scripts\/creator-profile-metrics\.mjs --finalize/);
    const dom = await loadWorkflowText('domain-intelligence.yml');
    const domNotify = splitWorkflowJobs(dom).get('notify-cache').join('\n');
    assert.match(domNotify, /runs-on:\s*ubuntu-slim/);
    assert.ok(domNotify.includes('2. Invalidate VPS Domains Cache'));
  });
});

describe('187.2 Behavioral Expression Truth Tables for Live finalize-gate & Cache-vs-Fan-Out Split', () => {
  it('evaluates all 7 live finalize-gate if: expressions fail-closed on failure/cancelled while allowing success/skipped', async () => {
    for (const [wfName, deps] of STAGE_GATE_EXPECTED) {
      const wfText = await loadWorkflowText(wfName);
      const { headerLines } = splitJobSteps(splitWorkflowJobs(wfText).get('finalize-gate'));
      const ifExpr = collectMultilineKeyEntries(headerLines, new Set(['if']))[0]?.value || '';
      const mkNeeds = (overrides = {}) => Object.fromEntries(deps.map((d) => [d, { result: overrides[d] || 'success' }]));

      assert.equal(evalGhaIf(ifExpr, { cancelled: false, needs: mkNeeds() }), false, `${wfName}: all success -> skip gate`);
      assert.equal(evalGhaIf(ifExpr, { cancelled: false, needs: mkNeeds({ [deps[1]]: 'skipped', [deps[deps.length - 1]]: 'skipped' }) }), false, `${wfName}: success+skipped -> skip gate`);
      for (const dep of deps) {
        assert.equal(evalGhaIf(ifExpr, { cancelled: false, needs: mkNeeds({ [dep]: 'failure' }) }), true, `${wfName}: ${dep}=failure -> must trigger gate`);
        assert.equal(evalGhaIf(ifExpr, { cancelled: false, needs: mkNeeds({ [dep]: 'cancelled' }) }), true, `${wfName}: ${dep}=cancelled (non-cancelled wf) -> must trigger gate`);
      }
      assert.equal(evalGhaIf(ifExpr, { cancelled: true, needs: mkNeeds({ [deps[0]]: 'failure' }) }), false, `${wfName}: workflow cancelled -> skip gate`);
    }
  });

  it('evaluates live Stage 1 & Stage 2 fan-out vs cheap invalidate if: expressions as mutually exclusive & fail-safe', async () => {
    const kwi = await loadWorkflowText('keyword-intelligence-velocity.yml');
    const s1FanoutIf = extractStepIfByEndpoint(kwi, 'consolidate', '/api/cache/post-crawl-fanout');
    const s1InvIf = extractStepIfByEndpoint(kwi, 'consolidate', '/api/cache/invalidate');

    const s1Ctx = (ov = {}) => ({
      cancelled: ov.cancelled ?? false,
      stepSuccess: ov.stepSuccess ?? (ov.consOutcome !== 'failure'),
      inputs: { trigger_source: ov.trigger ?? 'manual', intake_batch_id: ov.batch ?? '' },
      needs: {
        dispatch: { outputs: { task_count: ov.taskCount ?? '4' } },
        'phase1a-serp': { result: ov.p1a ?? 'success' },
        'phase1b-velocity': { result: ov.p1b ?? 'success' }
      },
      steps: { consolidate: { outcome: ov.consOutcome ?? 'success', outputs: { resume_dispatched: ov.resume ?? 'false', phase1b_incomplete_terminal: ov.incomplete ?? 'false' } } }
    });
    const s1Cases = [
      ['daytime healthy full run', {}, [true, false]],
      ['daytime healthy phase1a skipped', { p1a: 'skipped' }, [true, false]],
      ['daytime healthy phase1b skipped', { p1b: 'skipped' }, [true, false]],
      ['overnight healthy -> cheap invalidate only', { trigger: 'overnight' }, [false, true]],
      ['daytime Pass 1 self-resume -> cheap invalidate only', { resume: 'true' }, [false, true]],
      ['daytime terminal Phase 1B incomplete -> cheap invalidate only', { incomplete: 'true' }, [false, true]],
      ['daytime phase1a failure -> cheap invalidate only', { p1a: 'failure' }, [false, true]],
      ['daytime phase1b failure -> cheap invalidate only', { p1b: 'failure' }, [false, true]],
      ['daytime Step 4 consolidate failure -> cheap invalidate only', { consOutcome: 'failure' }, [false, true]],
      ['daytime zero-task chained intake handoff -> fanout runs', { taskCount: '0', batch: 'intake_ws_1_b1', p1a: 'skipped', p1b: 'skipped', consOutcome: 'skipped' }, [true, false]],
      ['daytime zero-task non-intake -> cheap invalidate only', { taskCount: '0', batch: '', p1a: 'skipped', p1b: 'skipped', consOutcome: 'skipped' }, [false, true]],
      ['cancelled workflow -> neither runs', { cancelled: true }, [false, false]]
    ];
    for (const [label, ov, expected] of s1Cases) {
      const ctx = s1Ctx(ov);
      assert.deepEqual([evalGhaIf(s1FanoutIf, ctx), evalGhaIf(s1InvIf, ctx)], expected, `Stage 1: ${label}`);
    }

    const cr = await loadWorkflowText('crawler-pipeline.yml');
    const s2FanoutIf = extractStepIfByEndpoint(cr, 'consolidate', '/api/cache/post-crawl-fanout');
    const s2InvIf = extractStepIfByEndpoint(cr, 'consolidate', '/api/cache/invalidate');

    const s2Ctx = (ov = {}) => ({
      cancelled: ov.cancelled ?? false,
      stepSuccess: ov.stepSuccess ?? (ov.consOutcome !== 'failure'),
      inputs: { trigger_source: ov.trigger ?? 'manual' },
      needs: { 'crawl-fleet': { result: ov.fleet ?? 'success' } },
      steps: { consolidate: { outcome: ov.consOutcome ?? 'success' } }
    });
    const s2Cases = [
      ['daytime healthy full run', {}, [true, false]],
      ['daytime crawl-fleet skipped', { fleet: 'skipped' }, [true, false]],
      ['overnight -> cheap invalidate only', { trigger: 'overnight' }, [false, true]],
      ['daytime partial shard failure -> cheap invalidate only', { fleet: 'failure' }, [false, true]],
      ['daytime Step 4 failure -> cheap invalidate only', { consOutcome: 'failure' }, [false, true]],
      ['cancelled workflow -> neither runs', { cancelled: true }, [false, false]]
    ];
    for (const [label, ov, expected] of s2Cases) {
      const ctx = s2Ctx(ov);
      assert.deepEqual([evalGhaIf(s2FanoutIf, ctx), evalGhaIf(s2InvIf, ctx)], expected, `Stage 2: ${label}`);
    }
  });
});

describe('187.3 Negative Synthetic Regression Locks (withTempSyntheticRepo, 0 node:fs)', () => {
  it('passes baseline synthetic repo and rejects every Pillar 2 finalize-gate and fan-out split regression', async () => {
    const base = await buildLiveBaselineRepoMap();
    await withTempSyntheticRepo('pae-187-base-', base, (rootDir) => {
      const res = verifyWorkflowVaultAndDualModeHygiene(rootDir);
      assert.deepEqual([res.ok, res.workflowCount, res.dbJobCount, res.setupActionCount, res.errors.length], [true, 10, 27, 27, 0]);
    });

    const stripFinalizeGate = (yaml) => yaml.replace(/\n  # =+\n  # STAGE \d+: Fail-Closed Terminal Gate[\s\S]*$/, '\n');
    const kwi = base['.github/workflows/keyword-intelligence-velocity.yml'];
    const cr = base['.github/workflows/crawler-pipeline.yml'];
    const tax = base['.github/workflows/taxonomy-harvester.yml'];
    const cpm = base['.github/workflows/creator-profile-metrics.yml'];
    const dom = base['.github/workflows/domain-intelligence.yml'];
    const nb = base['.github/workflows/newborn-hunter.yml'];
    const rp = base['.github/workflows/related-pins-crawler.yml'];

    const cases = [
      // Missing finalize-gate on every single Stage 1..5 + Newborn + Related Pins
      ['missing finalize-gate Stage 1', '.github/workflows/keyword-intelligence-velocity.yml', stripFinalizeGate(kwi), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Stage 2', '.github/workflows/crawler-pipeline.yml', stripFinalizeGate(cr), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Stage 3', '.github/workflows/taxonomy-harvester.yml', stripFinalizeGate(tax), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Stage 4', '.github/workflows/creator-profile-metrics.yml', stripFinalizeGate(cpm), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Stage 5', '.github/workflows/domain-intelligence.yml', stripFinalizeGate(dom), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Newborn', '.github/workflows/newborn-hunter.yml', stripFinalizeGate(nb), /missing fail-closed terminal job "finalize-gate"/],
      ['missing finalize-gate Related Pins', '.github/workflows/related-pins-crawler.yml', stripFinalizeGate(rp), /missing fail-closed terminal job "finalize-gate"/],
      // finalize-gate hardening violations
      ['finalize-gate ubuntu-latest', '.github/workflows/domain-intelligence.yml', dom.replace(/(finalize-gate:[\s\S]*?)runs-on: ubuntu-slim/, '$1runs-on: ubuntu-latest'), /\[job:finalize-gate\]: must use runs-on: ubuntu-slim/],
      ['finalize-gate timeout > 5', '.github/workflows/domain-intelligence.yml', dom.replace(/(finalize-gate:[\s\S]*?)timeout-minutes: 5/, '$1timeout-minutes: 10'), /\[job:finalize-gate\]: timeout-minutes must be 1\.\.5/],
      ['finalize-gate actions/checkout', '.github/workflows/taxonomy-harvester.yml', tax.replace(/(finalize-gate:[\s\S]*?steps:\n)/, `$1      - uses: ${CHECKOUT_SHA}\n        with:\n          persist-credentials: false\n`), /zero-checkout gate must not invoke actions\/checkout/],
      ['finalize-gate setup-db-bridge', '.github/workflows/creator-profile-metrics.yml', cpm.replace(/(finalize-gate:[\s\S]*?steps:\n)/, '$1      - uses: ./.github/actions/setup-db-bridge\n'), /zero-DB gate must not invoke setup-db-bridge/],
      ['finalize-gate setup-pae-node', '.github/workflows/creator-profile-metrics.yml', cpm.replace(/(finalize-gate:[\s\S]*?steps:\n)/, '$1      - uses: ./.github/actions/setup-pae-node\n'), /ubuntu-slim gate must not invoke setup-pae-node/],
      ['finalize-gate secret reference', '.github/workflows/taxonomy-harvester.yml', tax.replace('PLAN_FLEET_RESULT:', 'LEAK: ${{ secrets.API_SECRET_KEY }}\n          PLAN_FLEET_RESULT:'), /zero-secret gate must not reference secrets/],
      ['finalize-gate ${{ ... }} inside run:', '.github/workflows/crawler-pipeline.yml', cr.replace('dispatch=${DISPATCH_RESULT}', 'dispatch=${{ needs.dispatch.result }}'), /forbidden \$\{\{ \.\.\. \}\} interpolation inside run: block/],
      ['finalize-gate drops skipped allowance', '.github/workflows/domain-intelligence.yml', dom.replace(" && needs.enrich-domains.result != 'skipped'", ''), /fail-closed on "enrich-domains" while allowing 'success' and 'skipped'/],
      ['finalize-gate drops upstream from needs', '.github/workflows/taxonomy-harvester.yml', tax.replace('needs: [plan-fleet, harvest-shard, finalize-and-notify]', 'needs: [plan-fleet, finalize-and-notify]'), /needs must include "harvest-shard"/],
      ['finalize-gate drops exit 1', '.github/workflows/creator-profile-metrics.yml', cpm.replace(/(\s+)exit 1\s*$/, '$1echo ok\n'), /must execute exit 1/],
      // Stage 1 consolidate inline exit 1 regression
      ['Stage 1 inline exit 1 inside consolidate', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace('node scripts/keyword-fleet.mjs --stage=consolidate', 'node scripts/keyword-fleet.mjs --stage=consolidate\n          exit 1'), /consolidate\]: inline exit 1 is forbidden/],
      // Stage 1 fan-out split regressions
      ['Stage 1 fanout missing resume_dispatched != true', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(" && steps.consolidate.outputs.resume_dispatched != 'true'", ''), /resume_dispatched != 'true'/],
      ['Stage 1 fanout missing steps.consolidate.outcome == success', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(" && (steps.consolidate.outcome == 'success' || (steps.consolidate.outcome == 'skipped' && needs.dispatch.outputs.task_count == '0' && inputs.intake_batch_id != ''))", ''), /steps\.consolidate\.outcome == 'success'/],
      ['Stage 1 fanout unguarded skipped outcome', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace("(steps.consolidate.outcome == 'skipped' && needs.dispatch.outputs.task_count == '0' && inputs.intake_batch_id != '')", "steps.consolidate.outcome == 'skipped'"), /steps\.consolidate\.outcome == 'success'/],
      ['Stage 1 fanout missing phase1b-velocity check', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(" && (needs.phase1b-velocity.result == 'success' || needs.phase1b-velocity.result == 'skipped')", ''), /gate on phase1b-velocity success\/skipped/],
      ['Stage 1 fanout missing non-overnight check', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace("inputs.trigger_source != 'overnight' && ", ''), /inputs\.trigger_source != 'overnight'/],
      ['Stage 1 merged ternary endpoint', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace("endpoint: '/api/cache/post-crawl-fanout'", "endpoint: ${{ inputs.trigger_source == 'overnight' && '/api/cache/invalidate' || '/api/cache/post-crawl-fanout' }}"), /must split \/api\/cache\/post-crawl-fanout and \/api\/cache\/invalidate/],
      ['Stage 1 missing cheap invalidate fallback', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(/\n      - name: 6b\. Invalidate VPS Cache[\s\S]*?(?=\n  # =+\n  # STAGE 3:)/, '\n'), /missing cheap \/api\/cache\/invalidate fallback/],
      ['Stage 1 duplicate ungated fanout step', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace("      - name: 6b.", "      - name: 6c. Sneaky Ungated Fanout\n        uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: ${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n          api-secret-key: ${{ secrets.API_SECRET_KEY }}\n          endpoint: '/api/cache/post-crawl-fanout'\n\n      - name: 6b."), /inputs\.trigger_source != 'overnight'/],
      // Stage 2 fan-out split regressions
      ['Stage 2 missing id: consolidate', '.github/workflows/crawler-pipeline.yml', cr.replace('        id: consolidate\n', ''), /consolidation run step must declare id: consolidate/],
      ['Stage 2 fanout missing steps.consolidate.outcome == success', '.github/workflows/crawler-pipeline.yml', cr.replace(" && steps.consolidate.outcome == 'success'", ''), /steps\.consolidate\.outcome == 'success'/],
      ['Stage 2 fanout missing crawl-fleet success/skipped', '.github/workflows/crawler-pipeline.yml', cr.replace(" && (needs.crawl-fleet.result == 'success' || needs.crawl-fleet.result == 'skipped')", ''), /gate on crawl-fleet success\/skipped/],
      ['Stage 2 invalidate gated on success() instead of always() && !cancelled()', '.github/workflows/crawler-pipeline.yml', cr.replace("if: always() && !cancelled() && !(inputs.trigger_source != 'overnight'", "if: success() && !(inputs.trigger_source != 'overnight'"), /missing cheap \/api\/cache\/invalidate fallback/]
    ];

    for (const [label, relPath, mutatedYaml, expectedErr] of cases) {
      await withTempSyntheticRepo('pae-187-neg-', { ...base, [relPath]: mutatedYaml }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          expectedErr,
          `Expected failure matching ${expectedErr} for regression: ${label}`
        );
      });
    }
  });
});
