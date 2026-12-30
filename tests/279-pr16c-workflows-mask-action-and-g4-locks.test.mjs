/**
 * tests/279-pr16c-workflows-mask-action-and-g4-locks.test.mjs
 *
 * PR-16C Lane D Behavioral & Static Workflow Hygiene Locks (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  1. Live 10-workflow / 27-DB-job / 27-setup-action parity, clean hygiene module closures,
 *     zero inline `_mask()` duplication across all 4 workflows, and real bash subprocess behavioral
 *     tests of `.github/actions/mask-inputs/mask.sh` (CR/LF sanitization, CSV, `@`-handles, JSON arrays,
 *     in-memory `DISPATCH_LEASE_TOKEN` export, and 0 `$GITHUB_ENV` writes).
 *  2. Contract #3 + Correction #4: `.github/workflows/cookie-probe.yml` positive & negative locks
 *     (`cancel-in-progress: false`, `PG_POOL_MAX: '1'`, 0 schedule triggers, 1 job `probe-cookies`,
 *     timeout 1..5, `notify-fanout` `/api/cache/invalidate` `cookie_probe` scopes `["workspaces","settings"]`).
 *  3. Contract #4: Stage 2 `crawler-pipeline.yml` `ran_inline` 1-VM fast-path behavioral `if:` truth
 *     tables + `domain-intelligence.yml` & `creator-profile-metrics.yml` scoped `workspace-id`/`folder-id`
 *     invalidation (`positive-int` omits `'all'`, forbids `workspace-id-mode: raw`).
 *  4. Gate G4 `.github/actions/mask-inputs/{action.yml,mask.sh}`, `TARGET_KEYWORD`, and
 *     `newborn-hunter.yml` / `related-pins-crawler.yml` `finalize-gate` negative regression locks.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  EXPECTED_WORKFLOWS,
  WORKER_WORKFLOWS,
  NOTIFY_FANOUT_ACTION_RE,
  splitWorkflowJobs,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  collectMultilineKeyEntries
} from '../scripts/lib/workflow-hygiene-rules.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { buildNotifyPayloadForTest } from '../.github/actions/notify-fanout/main.mjs';
import { loadWorkflowText, readTempFileText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

const SYNTH_MASK_ACTION_YML = [
  "name: 'Mask Workflow Inputs'",
  "runs:",
  "  using: 'composite'",
  "  steps:",
  "    - name: Mask sensitive workflow inputs",
  "      shell: bash",
  "      env:",
  "        PAE_MASK_CSV_VALUES: ${{ inputs.csv-values }}",
  '      run: bash "${GITHUB_ACTION_PATH}/mask.sh"'
].join('\n') + '\n';

const SYNTH_MASK_SH = [
  '#!/usr/bin/env bash',
  '_mask() {',
  '  local _m',
  '  _m="$(printf \'%s\' "${1:-}" | tr -d \'\\r\\n\')"',
  '  if [ -n "$_m" ]; then printf \'::add-mask::%s\\n\' "$_m"; fi',
  '}',
  'pae_mask_csv_var() {',
  '  local _var="${1:-}"',
  '  local -a _parts=()',
  '  IFS=\',\' read -ra _parts <<< "${!_var-}" || true',
  '  for _p in "${_parts[@]}"; do _mask "$_p"; done',
  '}',
  'pae_read_and_mask_event_input() {',
  '  local _v',
  '  _v="$(jq -r --arg k "$1" \'(.inputs[$k] // "") | tostring\' "$GITHUB_EVENT_PATH" | tr -d \'\\r\\n\')"',
  '  printf -v "$2" \'%s\' "$_v"; export "$2"; _mask "$_v"',
  '}'
].join('\n') + '\n';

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
    '.github/actions/notify-fanout/main.mjs': 'export {};\n',
    '.github/actions/mask-inputs/action.yml': SYNTH_MASK_ACTION_YML,
    '.github/actions/mask-inputs/mask.sh': SYNTH_MASK_SH
  };
}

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
  const take = (exp) => {
    const tok = tokens[pos++];
    if (exp && (!tok || tok.t !== exp)) throw new Error(`Expected ${exp}, got ${tok?.t || 'EOF'}`);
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

function resolveBashBin() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'bash']
    : ['bash'];
  for (const bin of candidates) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) return bin;
  }
  throw new Error('Unable to locate bash executable for mask.sh behavioral test');
}

const NODE_JQ_FALLBACK_SH = [
  'if ! command -v jq >/dev/null 2>&1; then',
  '  jq() {',
  '    if [ "${1:-}" = "-r" ] && [ "${2:-}" = "--arg" ] && [ "${3:-}" = "k" ]; then',
  '      local _raw; _raw="$(<"$6")"',
  '      _J="$_raw" _K="$4" "$NODE_BIN" -e \'const d=JSON.parse(process.env._J);const v=d&&d.inputs&&d.inputs[process.env._K];process.stdout.write(v==null?"":String(v));\'',
  '    else',
  '      local _in=""; IFS= read -r -d "" _in || true',
  '      _J="$_in" "$NODE_BIN" -e \'try{const a=JSON.parse(process.env._J);if(Array.isArray(a))for(const x of a)console.log(String(x));}catch(_){}\'',
  '    fi',
  '  }',
  'fi'
].join('\n');

describe('279.1 Live 10/27/27 Hygiene, mask-inputs Deduplication & Real Bash Behavioral Execution', () => {
  it('passes live 10-workflow hygiene, eliminates all inline _mask() blocks, and executes real mask.sh safely', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0], live.errors.join(' | '));
    for (const mod of ['scripts/lib/workflow-hygiene-contracts.mjs', 'scripts/lib/workflow-hygiene-check.mjs', 'scripts/lib/workflow-hygiene-security.mjs']) {
      const c = inspectStaticImportClosure(mod, process.cwd());
      assert.deepEqual([c.ok, c.bareThirdPartySpecifiers.length, c.dynamicThirdPartySpecifiers.length], [true, 0, 0], `${mod} closure failed`);
    }

    const dedupCounts = [
      ['crawler-pipeline.yml', 3],
      ['keyword-intelligence-velocity.yml', 4],
      ['newborn-hunter.yml', 2],
      ['related-pins-crawler.yml', 5]
    ];
    for (const [wfName, expectedSources] of dedupCounts) {
      const wfText = await loadWorkflowText(wfName);
      assert.equal(/^\s*_mask\s*\(\)/m.test(wfText), false, `${wfName} must not contain inline _mask() definitions`);
      assert.equal((wfText.match(/source \.\/\.github\/actions\/mask-inputs\/mask\.sh/g) || []).length, expectedSources, `${wfName} expected ${expectedSources} mask.sh source calls`);
    }

    const bashBin = resolveBashBin();
    const eventPayload = JSON.stringify({
      inputs: {
        dispatch_lease_token: 'lease-tok-1\r\n::warning::injected',
        target_keyword: 'alpha kw, beta\nkw , gamma',
        target_account: '@ChefOne, @ChefTwo',
        seed_pin_id: '111 222, 333\r\n444'
      }
    });

    await withTempSyntheticRepo('pae-279-mask-', { 'event.json': eventPayload, 'gh-env.txt': '' }, async (dir) => {
      const eventPath = path.join(dir, 'event.json').replace(/\\/g, '/');
      const ghEnvPath = path.join(dir, 'gh-env.txt').replace(/\\/g, '/');
      const baseEnv = {
        ...process.env,
        NODE_BIN: process.execPath,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_ENV: ghEnvPath,
        NEWBORN_BOARDS: '["board_one","board_two"]',
        NEWBORN_PIN_IDS: '901, 902\r\n903'
      };

      // Mode A: sourced library (workflows)
      const sourcedScript = [
        'set -euo pipefail',
        NODE_JQ_FALLBACK_SH,
        'source ./.github/actions/mask-inputs/mask.sh',
        'pae_read_and_mask_event_input dispatch_lease_token DISPATCH_LEASE_TOKEN raw',
        'pae_read_and_mask_event_input target_keyword TARGET_KEYWORD csv',
        'pae_read_and_mask_event_input target_account TARGET_ACCOUNT handles',
        'pae_read_and_mask_event_input seed_pin_id TARGET_PIN_ID csv_compact',
        'pae_mask_csv_var NEWBORN_BOARDS json_or_csv',
        'pae_mask_csv_var NEWBORN_PIN_IDS csv',
        'printf "EXPORTED=%s|%s|%s|%s\\n" "$DISPATCH_LEASE_TOKEN" "$TARGET_KEYWORD" "$TARGET_ACCOUNT" "$TARGET_PIN_ID"'
      ].join('\n');
      const r1 = spawnSync(bashBin, ['-c', sourcedScript], { cwd: process.cwd(), env: baseEnv, encoding: 'utf8', timeout: 30000 });
      assert.equal(r1.status, 0, `mask.sh sourced run failed (${r1.error?.message || ''}): ${r1.stderr}`);
      const lines1 = r1.stdout.split(/\r?\n/).filter(Boolean);
      const masked1 = new Set(lines1.filter((l) => l.startsWith('::add-mask::')).map((l) => l.slice('::add-mask::'.length)));
      for (const expected of [
        'lease-tok-1::warning::injected', 'alpha kw', 'betakw', 'gamma',
        '@ChefOne', 'ChefOne', '@ChefTwo', 'ChefTwo',
        '111222', '333444', 'board_one', 'board_two', '901', '902903'
      ]) {
        assert.equal(masked1.has(expected), true, `Expected ::add-mask:: for "${expected}", got: ${[...masked1].join(' | ')}`);
      }
      assert.equal(lines1.some((l) => l.startsWith('::warning::')), false, 'CR/LF injection must not emit standalone workflow command');
      assert.equal(lines1.at(-1), 'EXPORTED=lease-tok-1::warning::injected|alpha kw, betakw , gamma|@ChefOne, @ChefTwo|111 222, 333444');
      assert.equal(await readTempFileText(path.join(dir, 'gh-env.txt')), '', 'mask.sh must NEVER write to $GITHUB_ENV');

      // Mode B: direct composite action execution (pae_mask_action_main)
      const directScript = [
        'set -euo pipefail',
        NODE_JQ_FALLBACK_SH,
        'source ./.github/actions/mask-inputs/mask.sh',
        'pae_mask_action_main'
      ].join('\n');
      const r2 = spawnSync(bashBin, ['-c', directScript], {
        cwd: process.cwd(),
        env: {
          ...baseEnv,
          PAE_MASK_EVENT_INPUTS: 'dispatch_lease_token:raw, target_keyword:csv',
          PAE_MASK_HANDLE_VALUES: '@AlphaHandle, @BetaHandle',
          PAE_MASK_JSON_OR_CSV_VALUES: '["b_alpha","b_beta"]',
          PAE_MASK_RAW_VALUES: 'raw_secret_one\nraw_secret_two'
        },
        encoding: 'utf8',
        timeout: 30000
      });
      assert.equal(r2.status, 0, `mask.sh action main failed (${r2.error?.message || ''}): ${r2.stderr}`);
      const masked2 = new Set(r2.stdout.split(/\r?\n/).filter((l) => l.startsWith('::add-mask::')).map((l) => l.slice('::add-mask::'.length)));
      for (const expected of ['lease-tok-1::warning::injected', 'alpha kw', 'AlphaHandle', 'BetaHandle', 'b_alpha', 'b_beta', 'raw_secret_one', 'raw_secret_two']) {
        assert.equal(masked2.has(expected), true, `Action mode missing ::add-mask:: for "${expected}"`);
      }
      assert.equal(await readTempFileText(path.join(dir, 'gh-env.txt')), '', 'action mode must NEVER write to $GITHUB_ENV');
    });
  });
});

describe('279.2 Contract #3 + Correction #4: cookie-probe.yml Positive & Negative Locks', () => {
  it('verifies live cookie-probe.yml 1-runner contract and rejects every synthetic regression', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(live.dbJobs.includes('cookie-probe.yml:probe-cookies'), true);
    assert.equal(WORKER_WORKFLOWS.includes('cookie-probe.yml'), false, 'cookie-probe.yml uses PG_POOL_MAX=1 and must stay out of WORKER_WORKFLOWS');

    const cp = await loadWorkflowText('cookie-probe.yml');
    assert.match(cp, /group:\s*cookie-probe-ws-\$\{\{\s*inputs\.workspace_id\s*\|\|\s*'1'\s*\}\}/);
    assert.match(cp, /cancel-in-progress:\s*false/);
    assert.match(cp, /PG_POOL_MAX:\s*'1'/);
    assert.match(cp, /FORCE_JAVASCRIPT_ACTIONS_TO_NODE24:\s*true/);
    assert.match(cp, /node scripts\/probe-workspace-cookies\.mjs/);
    assert.equal(splitWorkflowJobs(cp).size, 1);

    const probePayload = buildNotifyPayloadForTest({
      INPUT_EVENT: 'cookie_probe',
      INPUT_SCOPES: '["workspaces", "settings"]',
      'INPUT_WORKSPACE-ID': '3'
    });
    assert.deepEqual(probePayload, { event: 'cookie_probe', scopes: ['workspaces', 'settings'], workspace_id: 3 });

    const base = await buildLiveBaselineRepoMap();
    const cases = [
      ['cancel-in-progress: true', cp.replace('cancel-in-progress: false', 'cancel-in-progress: true'), /cancel-in-progress: false/i],
      ['schedule trigger added', cp.replace('on:\n  workflow_dispatch:', "on:\n  schedule:\n    - cron: '0 * * * *'\n  workflow_dispatch:"), /0 schedule triggers/i],
      ['PG_POOL_MAX: 2', cp.replace("PG_POOL_MAX: '1'", "PG_POOL_MAX: '2'"), /PG_POOL_MAX: '1'/i],
      ['timeout-minutes > 5', cp.replace('timeout-minutes: 5', 'timeout-minutes: 10'), /timeout-minutes must be 1\.\.5/i],
      ['wrong concurrency group', cp.replace("cookie-probe-ws-${{ inputs.workspace_id || '1' }}", 'cookie-probe-global'), /concurrency\.group must be cookie-probe-ws-/i],
      ['missing notify-fanout', cp.replace(/\n      - name: 5\. Invalidate[\s\S]*$/, '\n'), /must invoke \.\/\.github\/actions\/notify-fanout/i],
      ['notify-fanout missing always() && !cancelled()', cp.replace('if: always() && !cancelled()', 'if: success()'), /must gate on always\(\) && !cancelled\(\)/i],
      ['wrong event name', cp.replace("event: 'cookie_probe'", "event: 'other'"), /event must be 'cookie_probe'/i],
      ['missing settings scope', cp.replace('["workspaces", "settings"]', '["workspaces"]'), /scopes must include "settings"/i],
      ['extra unauthorized job', `${cp}\n  extra-job:\n    runs-on: ubuntu-slim\n    steps:\n      - run: echo hi\n`, /must declare strictly 1 job named "probe-cookies"/i]
    ];
    for (const [label, mutated, re] of cases) {
      await withTempSyntheticRepo('pae-279-cp-', { ...base, '.github/workflows/cookie-probe.yml': mutated }, (dir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), re, `Expected rejection for cookie-probe regression: ${label}`);
      });
    }
  });
});

describe('279.3 Contract #4: Stage 2 ran_inline 1-VM Fast-Path & Scoped Cache Invalidation', () => {
  it('evaluates live crawler-pipeline.yml ran_inline truth tables, verifies positive-int payloads, and rejects regressions', async () => {
    const cr = await loadWorkflowText('crawler-pipeline.yml');
    const crJobs = splitWorkflowJobs(cr);
    const step5aIf = extractStepIfByEndpoint(cr, 'dispatch', '/api/cache/post-crawl-fanout');
    const step5bIf = extractStepIfByEndpoint(cr, 'dispatch', '/api/cache/invalidate');
    const fleetIf = collectMultilineKeyEntries(splitJobSteps(crJobs.get('crawl-fleet')).headerLines, new Set(['if']))[0]?.value || '';
    const consIf = collectMultilineKeyEntries(splitJobSteps(crJobs.get('consolidate')).headerLines, new Set(['if']))[0]?.value || '';
    const gateIf = collectMultilineKeyEntries(splitJobSteps(crJobs.get('finalize-gate')).headerLines, new Set(['if']))[0]?.value || '';

    const mkCtx = (ov = {}) => ({
      cancelled: ov.cancelled ?? false,
      stepSuccess: ov.stepSuccess ?? (ov.dispOutcome !== 'failure'),
      inputs: { trigger_source: ov.trigger ?? 'manual' },
      steps: { dispatcher: { outcome: ov.dispOutcome ?? 'success', outputs: { ran_inline: ov.ranInline ?? 'true' } } },
      needs: {
        dispatch: { result: ov.dispRes ?? 'success', outputs: { task_count: ov.taskCount ?? '0' } },
        'crawl-fleet': { result: ov.fleetRes ?? 'skipped' },
        consolidate: { result: ov.consRes ?? 'skipped' }
      }
    });

    // Daytime ran_inline=true -> 5a runs, 5b skipped, crawl-fleet/consolidate/finalize-gate all skipped (1 VM total!)
    const cDayInline = mkCtx({ ranInline: 'true', taskCount: '0', trigger: 'manual' });
    assert.deepEqual(
      [evalGhaIf(step5aIf, cDayInline), evalGhaIf(step5bIf, cDayInline), evalGhaIf(fleetIf, cDayInline), evalGhaIf(consIf, cDayInline), evalGhaIf(gateIf, cDayInline)],
      [true, false, false, false, false]
    );
    // Overnight ran_inline=true -> 5a skipped, 5b cheap invalidate runs, downstream 3 jobs skipped (1 VM total!)
    const cOvInline = mkCtx({ ranInline: 'true', taskCount: '0', trigger: 'overnight' });
    assert.deepEqual(
      [evalGhaIf(step5aIf, cOvInline), evalGhaIf(step5bIf, cOvInline), evalGhaIf(fleetIf, cOvInline), evalGhaIf(consIf, cOvInline), evalGhaIf(gateIf, cOvInline)],
      [false, true, false, false, false]
    );
    // Daytime ran_inline=true with partial dispatcher failure -> 5a skipped, 5b fallback runs
    const cFailInline = mkCtx({ ranInline: 'true', taskCount: '0', dispOutcome: 'failure' });
    assert.deepEqual([evalGhaIf(step5aIf, cFailInline), evalGhaIf(step5bIf, cFailInline)], [false, true]);
    // Normal multi-shard run (ran_inline=false, task_count=4) -> 5a & 5b both skipped, crawl-fleet & consolidate run
    const cFleet = mkCtx({ ranInline: 'false', taskCount: '4', fleetRes: 'success', consRes: 'success' });
    assert.deepEqual([evalGhaIf(step5aIf, cFleet), evalGhaIf(step5bIf, cFleet), evalGhaIf(fleetIf, cFleet), evalGhaIf(consIf, cFleet)], [false, false, true, true]);
    // Cancelled run -> neither 5a nor 5b runs
    const cCancel = mkCtx({ ranInline: 'true', cancelled: true });
    assert.deepEqual([evalGhaIf(step5aIf, cCancel), evalGhaIf(step5bIf, cCancel)], [false, false]);

    // Scoped cache invalidation positive-int behavior in notify-fanout/main.mjs
    const allPayload = buildNotifyPayloadForTest({
      INPUT_EVENT: 'domain_intelligence', INPUT_SCOPES: '["domains","pins","folders","pulse"]',
      'INPUT_WORKSPACE-ID': 'all', 'INPUT_FOLDER-ID': ''
    });
    assert.deepEqual([allPayload.workspace_id, allPayload.folder_id], [undefined, undefined]);
    const scopedPayload = buildNotifyPayloadForTest({
      INPUT_EVENT: 'domain_intelligence', INPUT_SCOPES: '["domains","pins","folders","pulse"]',
      'INPUT_WORKSPACE-ID': '7', 'INPUT_FOLDER-ID': '42'
    });
    assert.deepEqual([scopedPayload.workspace_id, scopedPayload.folder_id], [7, 42]);

    const base = await buildLiveBaselineRepoMap();
    const dom = base['.github/workflows/domain-intelligence.yml'];
    const cpm = base['.github/workflows/creator-profile-metrics.yml'];
    const cases = [
      ['crawler missing CREATOR_INLINE_FASTPATH', '.github/workflows/crawler-pipeline.yml', cr.replace("          CREATOR_INLINE_FASTPATH: 'true'\n", ''), /CREATOR_INLINE_FASTPATH: 'true'/i],
      ['crawler missing ran_inline output', '.github/workflows/crawler-pipeline.yml', cr.replace('      ran_inline: ${{ steps.dispatcher.outputs.ran_inline }}\n', ''), /must expose ran_inline output/i],
      ['crawler missing Step 5a', '.github/workflows/crawler-pipeline.yml', cr.replace(/\n      - name: 5a\.[\s\S]*?(?=\n      - name: 5b\.)/, '\n'), /missing inline fast-path Step 5a/i],
      ['crawler missing Step 5b', '.github/workflows/crawler-pipeline.yml', cr.replace(/\n      - name: 5b\.[\s\S]*?(?=\n  # =+\n  # STAGE 1:)/, '\n'), /missing inline fast-path Step 5b/i],
      ['domain-intelligence missing workspace-id', '.github/workflows/domain-intelligence.yml', dom.replace("          workspace-id: ${{ inputs.workspace_id || 'all' }}\n", ''), /must wire workspace-id:/i],
      ['domain-intelligence missing folder-id', '.github/workflows/domain-intelligence.yml', dom.replace("          folder-id: ${{ inputs.folder_id || '' }}\n", ''), /must wire folder-id:/i],
      ['domain-intelligence workspace-id-mode raw', '.github/workflows/domain-intelligence.yml', dom.replace("event: 'domain_intelligence'", "event: 'domain_intelligence'\n          workspace-id-mode: 'raw'"), /must NOT set workspace-id-mode: raw/i],
      ['creator-profile-metrics missing folder-id', '.github/workflows/creator-profile-metrics.yml', cpm.replace("          folder-id: ${{ inputs.folder_id || '' }}\n", ''), /must wire folder-id:/i]
    ];
    for (const [label, rel, mutated, re] of cases) {
      await withTempSyntheticRepo('pae-279-c4-', { ...base, [rel]: mutated }, (dir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), re, `Expected rejection for: ${label}`);
      });
    }
  });
});

describe('279.4 Gate G4 mask-inputs Action, TARGET_KEYWORD & New finalize-gate Negative Locks', () => {
  it('rejects every Gate G4 mask-inputs, TARGET_KEYWORD, and newborn/related-pins finalize-gate regression', async () => {
    const base = await buildLiveBaselineRepoMap();
    const kwi = base['.github/workflows/keyword-intelligence-velocity.yml'];
    const nb = base['.github/workflows/newborn-hunter.yml'];
    const rp = base['.github/workflows/related-pins-crawler.yml'];

    const cases = [
      ['mask-inputs action touches $GITHUB_ENV', '.github/actions/mask-inputs/action.yml', SYNTH_MASK_ACTION_YML.replace('mask.sh"', 'mask.sh" >> "$GITHUB_ENV"'), /must NEVER write inputs to \$GITHUB_ENV/i],
      ['mask-inputs action ${{ }} in run:', '.github/actions/mask-inputs/action.yml', SYNTH_MASK_ACTION_YML.replace('mask.sh"', 'mask.sh" "${{ inputs.csv-values }}"'), /forbidden \$\{\{ \.\.\. \}\} interpolation inside run:/i],
      ['mask.sh CRLF', '.github/actions/mask-inputs/mask.sh', SYNTH_MASK_SH.replace(/\n/g, '\r\n'), /forbidden CRLF line endings/i],
      ['mask.sh ${{ }} expression', '.github/actions/mask-inputs/mask.sh', `${SYNTH_MASK_SH}# \${{ inputs.x }}\n`, /forbidden \$\{\{ \.\.\. \}\} expression inside mask\.sh/i],
      ['mask.sh touches $GITHUB_ENV', '.github/actions/mask-inputs/mask.sh', `${SYNTH_MASK_SH}echo X=1 >> "$GITHUB_ENV"\n`, /must NEVER write inputs to \$GITHUB_ENV/i],
      ['mask.sh exceeds 110 NL', '.github/actions/mask-inputs/mask.sh', `${SYNTH_MASK_SH}${'# pad\n'.repeat(100)}`, /exceeds 110 NL ceiling/i],
      ['mask.sh missing IFS=,', '.github/actions/mask-inputs/mask.sh', SYNTH_MASK_SH.replace("IFS=','", 'IFS=":"'), /missing required IFS=',' CSV token masking/i],
      ['mask.sh unsanitized ::add-mask::', '.github/actions/mask-inputs/mask.sh', `${SYNTH_MASK_SH}echo "::add-mask::$RAW_LEAK"\n`, /::add-mask:: step must strip CR\/LF/i],
      ['Daily Pulse dispatch missing TARGET_KEYWORD mask', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace('pae_read_and_mask_event_input target_keyword TARGET_KEYWORD csv', '# dropped target_keyword mask'), /\[Gate G4\] TARGET_KEYWORD must mask individual CSV tokens/i],
      ['newborn-hunter finalize-gate ubuntu-latest', '.github/workflows/newborn-hunter.yml', nb.replace(/(finalize-gate:[\s\S]*?)runs-on: ubuntu-slim/, '$1runs-on: ubuntu-latest'), /newborn-hunter\.yml \[job:finalize-gate\]: must use runs-on: ubuntu-slim/i],
      ['related-pins finalize-gate drops enrich-candidates', '.github/workflows/related-pins-crawler.yml', rp.replace('needs: [check-seeds, crawl-seeds, plan-enrich, enrich-candidates, consolidate]', 'needs: [check-seeds, crawl-seeds, plan-enrich, consolidate]'), /needs must include "enrich-candidates"/i]
    ];
    for (const [label, rel, mutated, re] of cases) {
      await withTempSyntheticRepo('pae-279-g4-', { ...base, [rel]: mutated }, (dir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), re, `Expected Gate G4 rejection for: ${label}`);
      });
    }
  });
});
