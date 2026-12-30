/**
 * scripts/lib/workflow-hygiene-contracts.mjs
 *
 * Per-workflow static contract assertions extracted from `workflow-hygiene-check.mjs` (`<= 418 NL`, 0 SCCs):
 *   - `cookie-probe.yml` (1-runner Contract #3 + Correction #4 `cancel-in-progress: false`, `PG_POOL_MAX: '1'`, 0 cron)
 *   - `crawler-pipeline.yml` (Contract #4 `ran_inline` fast-path + `COMPACT_MATRIX` + no `github.run_id` concurrency)
 *   - `domain-intelligence.yml` & `creator-profile-metrics.yml` (scoped `workspace-id`/`folder-id` invalidation, 0 `raw`)
 *   - `keyword-intelligence-velocity.yml`, `taxonomy-harvester.yml`, `related-pins-crawler.yml`, `newborn-hunter.yml`.
 */

import {
  SETUP_BRIDGE_ACTION_RE,
  SETUP_PAE_NODE_ACTION_RE,
  NOTIFY_FANOUT_ACTION_RE,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  hasYamlKeyInSection,
  collectMultilineKeyEntries,
  hasScheduleTrigger,
  unquoteScalar,
  splitTopLevelOp
} from './workflow-hygiene-rules.mjs';

const IF_KEY_SET = new Set(['if']);
const SCOPED_WS_EXPR_RE = /^\$\{\{\s*inputs\.workspace_id\s*\|\|\s*'all'\s*\}\}$/;
const SCOPED_FOLDER_EXPR_RE = /^\$\{\{\s*inputs\.folder_id\s*\|\|\s*''\s*\}\}$/;
const COOKIE_PROBE_GROUP_RE = /^['"]?cookie-probe-ws-\$\{\{\s*inputs\.workspace_id\s*\|\|\s*'1'\s*\}\}['"]?$/;
const COOKIE_PROBE_WS_EXPR_RE = /^\$\{\{\s*inputs\.workspace_id\s*\}\}$/;
const isEqStr = (c, l, r) => c === `${l} == '${r}'` || c === `${l} == "${r}"`;
const isNeqStr = (c, l, r) => c === `${l} != '${r}'` || c === `${l} != "${r}"`;

function checkScopedNotifyFanoutContract(fileName, jobId, jobLines, requiredScopes, errors, { strictHardening = false } = {}) {
  const jobText = (jobLines || []).join('\n');
  for (const scope of requiredScopes) {
    if (!new RegExp(`\\b${scope}\\b`).test(jobText)) {
      errors.push(`${fileName}: cache invalidation missing scope "${scope}".`);
    }
  }
  const { steps } = splitJobSteps(jobLines || []);
  let notifyStepCount = 0;
  for (const stepLines of steps) {
    if (!NOTIFY_FANOUT_ACTION_RE.test(stepLines.join('\n'))) continue;
    notifyStepCount++;
    const norm = normalizeStepLines(stepLines);
    const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'workspace-id', SCOPED_WS_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: notify-fanout must wire workspace-id: \${{ inputs.workspace_id || 'all' }} for scoped cache invalidation.`);
    }
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'folder-id', SCOPED_FOLDER_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: notify-fanout must wire folder-id: \${{ inputs.folder_id || '' }} for scoped cache invalidation.`);
    }
    if (hasYamlKeyInSection(norm, secIndent, 'with', 'workspace-id-mode', /^['"]?raw['"]?$/i)) {
      errors.push(`${fileName} [job:${jobId}]: notify-fanout must NOT set workspace-id-mode: raw (positive-int mode omits 'all' automatically).`);
    }
  }
  if (strictHardening && notifyStepCount === 0) {
    errors.push(`${fileName} [job:${jobId}]: missing ./.github/actions/notify-fanout cache invalidation step.`);
  }
}

function checkCookieProbeContract(text, jobs, wfHeaderLines, errors, { strictHardening = false } = {}) {
  if (hasScheduleTrigger(text)) {
    errors.push('cookie-probe.yml: must have 0 schedule triggers (workflow_dispatch only).');
  }
  if (!hasYamlKeyInSection(wfHeaderLines, 0, 'env', 'PG_POOL_MAX', /^['"]?1['"]?$/)) {
    errors.push("cookie-probe.yml: must set top-level PG_POOL_MAX: '1'.");
  }
  const concEntries = scanYamlSectionEntries(wfHeaderLines, 0, 'concurrency');
  const concGroup = concEntries.find(([k]) => k === 'group')?.[1] || '';
  const concCancel = unquoteScalar(concEntries.find(([k]) => k === 'cancel-in-progress')?.[1] || '').toLowerCase();
  if (!COOKIE_PROBE_GROUP_RE.test(concGroup)) {
    errors.push("cookie-probe.yml: concurrency.group must be cookie-probe-ws-${{ inputs.workspace_id || '1' }}.");
  }
  if (concCancel !== 'false') {
    errors.push('cookie-probe.yml: concurrency must set cancel-in-progress: false.');
  }
  if (!strictHardening) return;
  const probeLines = jobs.get('probe-cookies');
  if (jobs.size !== 1 || !probeLines) {
    errors.push('cookie-probe.yml: must declare strictly 1 job named "probe-cookies".');
    return;
  }
  const { headerLines, steps } = splitJobSteps(probeLines);
  const tmVal = Number(headerLines.join('\n').match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
  if (tmVal < 1 || tmVal > 5) {
    errors.push(`cookie-probe.yml [job:probe-cookies]: timeout-minutes must be 1..5 (got ${tmVal || 'unset'}).`);
  }
  const jobText = probeLines.join('\n');
  if (!/node\s+scripts\/probe-workspace-cookies\.mjs\b/.test(jobText)) {
    errors.push('cookie-probe.yml [job:probe-cookies]: must invoke node scripts/probe-workspace-cookies.mjs.');
  }
  const notifyStep = steps.find((st) => NOTIFY_FANOUT_ACTION_RE.test(st.join('\n')));
  if (!notifyStep) {
    errors.push('cookie-probe.yml [job:probe-cookies]: must invoke ./.github/actions/notify-fanout.');
    return;
  }
  const norm = normalizeStepLines(notifyStep);
  const secIndent = (notifyStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
  const ifClauses = splitTopLevelOp(collectMultilineKeyEntries(norm, IF_KEY_SET)[0]?.value || '', '&');
  if (!ifClauses.includes('always()') || !ifClauses.includes('!cancelled()')) {
    errors.push('cookie-probe.yml [job:probe-cookies]: notify-fanout step must gate on always() && !cancelled().');
  }
  const withMap = new Map(scanYamlSectionEntries(norm, secIndent, 'with'));
  if (unquoteScalar(withMap.get('endpoint') || '') !== '/api/cache/invalidate') {
    errors.push("cookie-probe.yml [job:probe-cookies]: notify-fanout endpoint must be '/api/cache/invalidate'.");
  }
  if (unquoteScalar(withMap.get('event') || '') !== 'cookie_probe') {
    errors.push("cookie-probe.yml [job:probe-cookies]: notify-fanout event must be 'cookie_probe'.");
  }
  const scopes = withMap.get('scopes') || '';
  for (const s of ['workspaces', 'settings']) {
    if (!new RegExp(`\\b${s}\\b`).test(scopes)) {
      errors.push(`cookie-probe.yml [job:probe-cookies]: notify-fanout scopes must include "${s}".`);
    }
  }
  if (!COOKIE_PROBE_WS_EXPR_RE.test(withMap.get('workspace-id') || '')) {
    errors.push('cookie-probe.yml [job:probe-cookies]: notify-fanout must wire workspace-id: ${{ inputs.workspace_id }}.');
  }
}

function checkCrawlerInlineFastPathContract(jobs, errors) {
  const dispLines = jobs.get('dispatch');
  if (!dispLines) return;
  const { headerLines, steps } = splitJobSteps(dispLines);
  if (!hasYamlKeyInSection(headerLines, 4, 'outputs', 'ran_inline', /steps\.dispatcher\.outputs\.ran_inline/)) {
    errors.push('crawler-pipeline.yml [job:dispatch]: must expose ran_inline output from steps.dispatcher.outputs.ran_inline.');
  }
  const dispStep = steps.find((st) => st.join('\n').includes('scripts/creator-fleet.mjs --stage=dispatch'));
  if (dispStep) {
    const norm = normalizeStepLines(dispStep);
    const secIndent = (dispStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    if (!hasYamlKeyInSection(norm, secIndent, 'env', 'CREATOR_INLINE_FASTPATH', /^['"]?true['"]?$/)) {
      errors.push("crawler-pipeline.yml [job:dispatch]: dispatcher step must pass CREATOR_INLINE_FASTPATH: 'true'.");
    }
  }
  let hasInlineFanout = false;
  let hasInlineInvalidate = false;
  for (const st of steps) {
    if (!NOTIFY_FANOUT_ACTION_RE.test(st.join('\n'))) continue;
    const norm = normalizeStepLines(st);
    const secIndent = (st[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    const ep = unquoteScalar(scanYamlSectionEntries(norm, secIndent, 'with').find(([k]) => k === 'endpoint')?.[1] || '');
    const ifVal = collectMultilineKeyEntries(norm, IF_KEY_SET)[0]?.value || '';
    const andClauses = splitTopLevelOp(ifVal, '&');
    if (ep === '/api/cache/post-crawl-fanout') {
      if (
        andClauses.includes('success()') &&
        andClauses.some((c) => isEqStr(c, 'steps.dispatcher.outputs.ran_inline', 'true')) &&
        andClauses.some((c) => isNeqStr(c, 'inputs.trigger_source', 'overnight'))
      ) {
        hasInlineFanout = true;
      }
    } else if (ep === '/api/cache/invalidate') {
      if (
        andClauses.includes('always()') &&
        andClauses.includes('!cancelled()') &&
        andClauses.some((c) => isEqStr(c, 'steps.dispatcher.outputs.ran_inline', 'true')) &&
        andClauses.some((c) => c.startsWith('!(') && c.includes('trigger_source') && c.includes('steps.dispatcher.outcome'))
      ) {
        hasInlineInvalidate = true;
      }
    }
  }
  if (!hasInlineFanout) {
    errors.push("crawler-pipeline.yml [job:dispatch]: missing inline fast-path Step 5a /api/cache/post-crawl-fanout gated on success() && steps.dispatcher.outputs.ran_inline == 'true' && inputs.trigger_source != 'overnight'.");
  }
  if (!hasInlineInvalidate) {
    errors.push("crawler-pipeline.yml [job:dispatch]: missing inline fast-path Step 5b /api/cache/invalidate fallback gated on always() && !cancelled() && steps.dispatcher.outputs.ran_inline == 'true' && !(inputs.trigger_source != 'overnight' && steps.dispatcher.outcome == 'success').");
  }
}

export function checkPerWorkflowContracts(fileName, text, jobs, wfHeaderLines, errors, { strictHardening = false } = {}) {
  if (fileName === 'cookie-probe.yml') {
    checkCookieProbeContract(text, jobs, wfHeaderLines, errors, { strictHardening });
    return;
  }
  if (fileName === 'keyword-intelligence-velocity.yml') {
    const consJob = (jobs.get('consolidate') || []).join('\n');
    const p1aJob = (jobs.get('phase1a-serp') || []).join('\n');
    const p1bJob = (jobs.get('phase1b-velocity') || []).join('\n');
    if (consJob.includes('/api/newborn/scheduled-rehunt/trigger')) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: retired Step 8 Newborn trigger must be removed (handled by overnight-orchestrator Stage 7).');
    if (!/needs\.dispatch\.outputs\.task_count != '0' \|\| inputs\.intake_batch_id != ''/.test(consJob)) {
      errors.push('keyword-intelligence-velocity.yml [job:consolidate]: must run Step 6 fan-out when inputs.intake_batch_id != "" even if task_count == 0.');
    }
    if (strictHardening) {
      const p1aTm = Number(p1aJob.match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
      const p1bTm = Number(p1bJob.match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
      if (p1aTm < 60) errors.push(`keyword-intelligence-velocity.yml [job:phase1a-serp]: timeout-minutes must be >= 60 (got ${p1aTm || 'unset'}).`);
      if (p1bTm < 135) errors.push(`keyword-intelligence-velocity.yml [job:phase1b-velocity]: timeout-minutes must be >= 135 (got ${p1bTm || 'unset'}).`);
      if (!/^\s*SOFT_WALL_CLOCK_MS:\s*['"]?6600000['"]?\s*(?:#.*)?$/m.test(p1bJob)) {
        errors.push("keyword-intelligence-velocity.yml [job:phase1b-velocity]: must set SOFT_WALL_CLOCK_MS: '6600000' (110m inside 120m clamp).");
      }
      if (!/^\s*needs:\s*\[[^\]]*\bphase1a-serp\b[^\]]*\]/m.test(p1bJob)) {
        errors.push('keyword-intelligence-velocity.yml [job:phase1b-velocity]: must declare needs including phase1a-serp.');
      }
      if (!/\bneeds_resume:[\s\S]*?\bvalue:\s*\$\{\{\s*jobs\.consolidate\.outputs\.needs_resume\s*\}\}/.test(wfHeaderLines.join('\n')) || !/\bneeds_resume:\s*\$\{\{\s*steps\.consolidate\.outputs\.needs_resume\s*\}\}/.test(consJob)) {
        errors.push('keyword-intelligence-velocity.yml: workflow_call and consolidate job must expose needs_resume output for overnight phase1b-pass2.');
      }
    }
    return;
  }
  if (fileName === 'taxonomy-harvester.yml') {
    if (/\b(?:MANIFEST_GZ_B64|manifest_gz_b64|manifest-gz-b64)\b/.test(text)) {
      errors.push('taxonomy-harvester.yml: forbidden MANIFEST_GZ_B64/manifest_gz_b64 env/output (Linux E2BIG risk — use DB MANIFEST_KEY SSOT).');
    }
    if (strictHardening) {
      const finJob = (jobs.get('finalize-and-notify') || []).join('\n');
      if (finJob.includes('taxonomy_auto_resume') && !finJob.includes("inputs.trigger_source != 'overnight'")) {
        errors.push("taxonomy-harvester.yml [job:finalize-and-notify]: out-of-band taxonomy_auto_resume must be disabled when inputs.trigger_source == 'overnight'.");
      }
      if (!/\bneeds_resume:[\s\S]*?\bvalue:\s*\$\{\{\s*jobs\.finalize-and-notify\.outputs\.needs_resume\s*\}\}/.test(wfHeaderLines.join('\n')) || !/\bneeds_resume:\s*\$\{\{\s*steps\.finalize\.outputs\.needs_resume\s*\}\}/.test(finJob)) {
        errors.push('taxonomy-harvester.yml: workflow_call and finalize-and-notify job must expose needs_resume output for overnight taxonomy-harvester-pass2.');
      }
    }
    return;
  }
  if (fileName === 'domain-intelligence.yml') {
    if (strictHardening && !/\brollup_ran:[\s\S]*?\bvalue:\s*\$\{\{\s*jobs\.plan-domains\.outputs\.rollup_ran\s*\}\}/.test(wfHeaderLines.join('\n'))) {
      errors.push('domain-intelligence.yml: workflow_call must expose rollup_ran output from jobs.plan-domains.outputs.rollup_ran for Stage 6 fallback.');
    }
    const notifyLines = jobs.get('notify-cache') || [];
    const notifyJob = notifyLines.join('\n');
    if (!/^\s*runs-on:\s*ubuntu-slim\s*(?:#.*)?$/m.test(notifyJob)) errors.push('domain-intelligence.yml [job:notify-cache]: must use runs-on: ubuntu-slim.');
    if (SETUP_PAE_NODE_ACTION_RE.test(notifyJob)) errors.push('domain-intelligence.yml [job:notify-cache]: ubuntu-slim notify job must not invoke setup-pae-node.');
    if (SETUP_BRIDGE_ACTION_RE.test(notifyJob)) errors.push('domain-intelligence.yml [job:notify-cache]: zero-DB notify job must not invoke setup-db-bridge.');
    checkScopedNotifyFanoutContract(fileName, 'notify-cache', notifyLines, ['domains', 'pins', 'folders', 'pulse'], errors, { strictHardening });
    return;
  }
  if (fileName === 'creator-profile-metrics.yml') {
    checkScopedNotifyFanoutContract(fileName, 'finalize-and-notify', jobs.get('finalize-and-notify') || [], ['creators', 'watchlist', 'pins', 'folders', 'pulse'], errors, { strictHardening });
    return;
  }
  if (fileName === 'crawler-pipeline.yml' && strictHardening) {
    const fleetJob = (jobs.get('crawl-fleet') || []).join('\n');
    if (!/^\s*COMPACT_MATRIX:\s*\$\{\{\s*matrix\.compact_matrix\b/m.test(fleetJob)) {
      errors.push('crawler-pipeline.yml [job:crawl-fleet]: missing COMPACT_MATRIX env wiring (P0-3).');
    }
    if (/^concurrency:[\s\S]*?github\.run_id/m.test(text.slice(0, Math.max(0, text.indexOf('\njobs:'))))) {
      errors.push('crawler-pipeline.yml: concurrency.group must not embed github.run_id.');
    }
    checkCrawlerInlineFastPathContract(jobs, errors);
    return;
  }
  if (fileName === 'related-pins-crawler.yml' && strictHardening) {
    const crawlJob = (jobs.get('crawl-seeds') || []).join('\n');
    if (/^\s*MAX_PAGES:\s*\$\{\{\s*inputs\.max_pages\s*\|\|\s*['"]60['"]\s*\}\}/m.test(crawlJob)) {
      errors.push("related-pins-crawler.yml [job:crawl-seeds]: MAX_PAGES must not hardcode '60' fallback (P1-S5).");
    }
    if (/\b(?:Chain-Drain|chain_scope_all|watchlist_pins)\b/i.test(text)) {
      errors.push('related-pins-crawler.yml: retired Chain-Drain step, chain_scope_all input, and watchlist_pins mode are forbidden.');
    }
    return;
  }
  if (fileName === 'newborn-hunter.yml') {
    const consJob = (jobs.get('consolidate') || []).join('\n');
    if (!/needs\.dispatch\.outputs\.task_count != '0' \|\| needs\.dispatch\.outputs\.folder_id != '' \|\| inputs\.run_id != ''/.test(consJob)) {
      errors.push('newborn-hunter.yml [job:consolidate]: must run Step 5 fan-out for chained/db_run invocations even if task_count == 0.');
    }
    for (const scope of ['newborn', 'pulse', 'folders', 'domains', 'creators', 'keywords', 'search', 'pins']) {
      if (!new RegExp(`scopes:\\s*['"]?\\[[^\\]]*"${scope}"`).test(text)) errors.push(`newborn-hunter.yml: post-hunt cache invalidation missing scope "${scope}".`);
    }
  }
}
