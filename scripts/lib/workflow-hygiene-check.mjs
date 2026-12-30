/**
 * scripts/lib/workflow-hygiene-check.mjs
 *
 * Automated CI / Static Hygiene Lock (`<= 418 NL`, split alongside `workflow-hygiene-rules.mjs`):
 *   - Enforces 9 GitHub workflows (incl. 24/7-VPS-native `overnight-orchestrator.yml`), Node 24
 *     `setup-db-bridge`, 26 DB-connected jobs, 0 `secrets: inherit`, static concurrency slugs,
 *     0 worker cron schedules, PG_POOL_MAX tiers (`1` matrix / `2` single / `4` maintenance),
 *     0 hardcoded machine IDs, 0 secret leaks, and multi-line YAML anti-bypass checks.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  EXPECTED_WORKFLOWS, WORKER_WORKFLOWS, ALLOWED_COOKIE_SECRET_JOBS, STAGE0_TIMEOUT_JOBS, STAGE1_SHARD_JOBS,
  DB_COOLDOWN_30M_JOBS, HARDCODED_MACHINE_ID_RE, COOKIE_SECRET_REF_RE, SSH_PRIVATE_KEY_REF_RE,
  CANONICAL_APP_URL_INLINE_RE, CANONICAL_APP_URL_EXPR_RE, API_SECRET_EXPR_RE, DB_URL_EXPR_RE,
  SHARD_INDEX_EXPR_RE, SETUP_BRIDGE_ACTION_RE, SETUP_PAE_NODE_ACTION_RE, NOTIFY_FANOUT_ACTION_RE,
  LEGACY_SETUP_ACTION_RE, BUN_LOCK_REF_RE, MANUAL_PID_CLEANUP_RE, INLINE_CLOUDFLARED_INSTALL_RE,
  SECRETS_INHERIT_RE, GITHUB_WORKFLOW_EXPR_RE, isReusableCallerJob, splitWorkflowJobs, splitJobSteps,
  normalizeStepLines, scanYamlSectionEntries, hasYamlKeyInSection, collectMultilineKeyEntries,
  countWorkflowDispatchInputs, hasScheduleTrigger, checkSetupDbBridgeActionHygiene,
  checkSetupPaeNodeActionHygiene, checkNotifyFanoutActionHygiene
} from './workflow-hygiene-rules.mjs';
import { checkCiWorkflow, checkCiSecurityGates, checkOvernightOrchestratorWorkflow } from './workflow-hygiene-ci.mjs';
import { checkActionManifestSecurity, checkWorkflowSecurityHardening, checkInstaboxHardcodedMachineId } from './workflow-hygiene-security.mjs';
import { checkStageFailClosedGatesAndFanoutSplit } from './workflow-hygiene-gates.mjs';

const MULTILINE_POLICY_KEYS = new Set(['DB_HOSTNAME', 'APP_PUBLIC_URL', 'app-public-url']);
const IF_KEY_SET = new Set(['if']);
const CACHE_PATH_KEY_SET = new Set(['path']);
const SECRETS_KEY_SET = new Set(['secrets']);
const WORKER_WORKFLOW_SET = new Set(WORKER_WORKFLOWS);
const SLIM_NOTIFY_CACHE_SCOPES = Object.freeze({ 'domain-intelligence.yml': ['domains', 'pins', 'folders', 'pulse'] });

function checkSetupBridgeSteps(fileName, jobId, steps, hasParentDbUrl, errors, stats, { requireShardIndex = false } = {}) {
  let setupCount = 0;
  for (const stepLines of steps) {
    const stepText = stepLines.join('\n');
    const norm = normalizeStepLines(stepLines);
    const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;

    if (SETUP_BRIDGE_ACTION_RE.test(stepText)) {
      setupCount++;
      stats.setupActionCount++;
      if (!hasYamlKeyInSection(norm, secIndent, 'with', 'api-secret-key', API_SECRET_EXPR_RE)) {
        errors.push(`${fileName} [job:${jobId}]: setup-db-bridge must wire api-secret-key: \${{ secrets.API_SECRET_KEY }}.`);
      }
      if (!hasYamlKeyInSection(norm, secIndent, 'with', 'app-public-url', CANONICAL_APP_URL_EXPR_RE)) {
        errors.push(`${fileName} [job:${jobId}]: setup-db-bridge must wire canonical app-public-url expression.`);
      }
      if (!hasYamlKeyInSection(norm, secIndent, 'env', 'DATABASE_URL', DB_URL_EXPR_RE) && !hasParentDbUrl) {
        errors.push(`${fileName} [job:${jobId}]: setup-db-bridge requires DATABASE_URL in step, job, or workflow env.`);
      }
      if (requireShardIndex && !hasYamlKeyInSection(norm, secIndent, 'with', 'shard-index', SHARD_INDEX_EXPR_RE)) {
        errors.push(`${fileName} [job:${jobId}]: parallel matrix shard must wire shard-index: \${{ strategy.job-index }} on setup-db-bridge.`);
      }
    }

    if (/^\s*(?:-\s*)?run:/m.test(stepText)) {
      const forbiddenIb = scanYamlSectionEntries(norm, secIndent, 'env')
        .map(([k]) => k)
        .filter((k) => /^(?:INSTABOX_|IB_)/.test(k));
      if (forbiddenIb.length > 0) {
        errors.push(`${fileName} [job:${jobId}]: crawler run step must not inject InstaBox env vars (${forbiddenIb.join(', ')}).`);
      }
    }
  }
  return setupCount;
}

function checkNotifyFanoutSteps(fileName, jobId, steps, errors) {
  for (const stepLines of steps) {
    const stepText = stepLines.join('\n');
    if (!NOTIFY_FANOUT_ACTION_RE.test(stepText)) continue;
    const norm = normalizeStepLines(stepLines);
    const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'app-public-url', CANONICAL_APP_URL_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: notify-fanout must wire canonical app-public-url expression.`);
    }
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'api-secret-key', API_SECRET_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: notify-fanout must wire api-secret-key: \${{ secrets.API_SECRET_KEY }}.`);
    }
  }
}

function checkJobRedundantNpmCache(fileName, jobId, steps, errors) {
  let hasNmCache = false;
  let hasSetupNodeNpmCache = false;
  for (const stepLines of steps) {
    const stepText = stepLines.join('\n');
    const norm = normalizeStepLines(stepLines);
    if (/uses:\s*['"]?actions\/cache@/.test(stepText)) {
      const paths = collectMultilineKeyEntries(norm, CACHE_PATH_KEY_SET);
      if (paths.some((p) => p.unquoted.split(/\s+/).includes('node_modules'))) hasNmCache = true;
    }
    if (/uses:\s*['"]?actions\/setup-node@/.test(stepText)) {
      const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      if (hasYamlKeyInSection(norm, secIndent, 'with', 'cache', /^['"]?npm['"]?$/)) hasSetupNodeNpmCache = true;
    }
  }
  if (hasNmCache && hasSetupNodeNpmCache) {
    errors.push(`${fileName} [job:${jobId}]: redundant cache: 'npm' on actions/setup-node alongside node_modules actions/cache.`);
  }
}

function checkSingleWorkflow(fileName, yamlText, errors, stats, { strictHardening = false, rootDir = process.cwd() } = {}) {
  const text = String(yamlText || '');
  const inputCount = countWorkflowDispatchInputs(text);
  if (inputCount > 10) errors.push(`${fileName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  if (HARDCODED_MACHINE_ID_RE.test(text)) errors.push(`${fileName}: hardcoded machine ID fallback is forbidden.`);
  if (LEGACY_SETUP_ACTION_RE.test(text)) errors.push(`${fileName}: references retired ./.github/actions/setup-instabox-db action.`);
  if (BUN_LOCK_REF_RE.test(text)) errors.push(`${fileName}: must NEVER reference missing bun.lock.`);
  if (MANUAL_PID_CLEANUP_RE.test(text)) errors.push(`${fileName}: manual tunnel-PID cleanup YAML block is forbidden (handled by setup-db-bridge post).`);
  if (INLINE_CLOUDFLARED_INSTALL_RE.test(text)) errors.push(`${fileName}: duplicated inline cloudflared bash install/cache block is forbidden.`);
  if (text.includes('/api/watchlist/pins/scheduled-related/trigger')) errors.push(`${fileName}: retired /api/watchlist/pins/scheduled-related/trigger endpoint is forbidden across all workflows.`);

  const allowedJobs = ALLOWED_COOKIE_SECRET_JOBS[fileName] || new Set();
  const jobs = splitWorkflowJobs(text);
  const allLines = text.split('\n');
  const jobsLineIdx = allLines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  const wfHeaderLines = jobsLineIdx === -1 ? allLines : allLines.slice(0, jobsLineIdx);
  const hasWorkflowDbUrl = hasYamlKeyInSection(wfHeaderLines, 0, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
  const stage0JobId = STAGE0_TIMEOUT_JOBS[fileName] || null;
  const stage1ShardSet = STAGE1_SHARD_JOBS[fileName] || new Set();
  const cooldown30mSet = DB_COOLDOWN_30M_JOBS[fileName] || new Set();

  if (fileName !== 'ci.yml' && hasYamlKeyInSection(wfHeaderLines, 0, 'concurrency', 'group', GITHUB_WORKFLOW_EXPR_RE)) {
    errors.push(`${fileName}: concurrency.group must use a static slug (forbidding github.workflow expression).`);
  }
  if (allowedJobs.size === 0 && Object.prototype.hasOwnProperty.call(ALLOWED_COOKIE_SECRET_JOBS, fileName) && /\bCOOKIE_ENCRYPTION_KEY(?:_PREV)?\b/.test(wfHeaderLines.join('\n'))) {
    errors.push(`${fileName}: Zone-B workflow must not declare COOKIE_ENCRYPTION_KEY* in workflow_call secrets.`);
  }
  if (strictHardening) {
    for (const reqJob of [...stage1ShardSet, ...cooldown30mSet]) {
      if (!jobs.has(reqJob)) errors.push(`${fileName}: missing expected fleet job "${reqJob}".`);
    }
  }

  for (const [jobId, jobLines] of jobs.entries()) {
    const jobText = jobLines.join('\n');
    if (SECRETS_INHERIT_RE.test(jobText) || collectMultilineKeyEntries(jobLines, SECRETS_KEY_SET).some((e) => e.unquoted === 'inherit')) {
      errors.push(`${fileName} [job:${jobId}]: forbidden 'secrets: inherit' — pass explicit per-stage secrets blocks.`);
    }
    if (COOKIE_SECRET_REF_RE.test(jobText) && !allowedJobs.has(jobId)) errors.push(`${fileName} [job:${jobId}]: forbidden COOKIE_ENCRYPTION_KEY* secret exposure.`);
    if (SSH_PRIVATE_KEY_REF_RE.test(jobText) && !(fileName === 'ci.yml' && jobId === 'deploy_and_verify')) {
      errors.push(`${fileName} [job:${jobId}]: forbidden VPS_SSH_PRIVATE_KEY secret exposure.`);
    }
    for (const ifEntry of collectMultilineKeyEntries(jobLines, IF_KEY_SET)) {
      if (/\bsecrets\b/i.test(ifEntry.value)) {
        errors.push(`${fileName} [job:${jobId}]: invalid GitHub Actions syntax — secrets.* cannot be used directly in if:.`);
      }
    }
    const { headerLines, steps } = splitJobSteps(jobLines);
    const isCallerJob = isReusableCallerJob(headerLines);
    checkJobRedundantNpmCache(fileName, jobId, steps, errors);
    checkNotifyFanoutSteps(fileName, jobId, steps, errors);

    const tmVal = Number(headerLines.join('\n').match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
    if (stage0JobId && jobId === stage0JobId && tmVal < 30) {
      errors.push(`${fileName} [job:${jobId}]: Stage 0 timeout-minutes must be >= 30 (got ${tmVal || 'unset'}) to cover 22m cooldowns.`);
    }
    if (strictHardening && stage1ShardSet.has(jobId) && tmVal < 45) {
      errors.push(`${fileName} [job:${jobId}]: Stage 1 shard timeout-minutes must be >= 45 (got ${tmVal || 'unset'}).`);
    }
    if (strictHardening && cooldown30mSet.has(jobId) && tmVal < 30) {
      errors.push(`${fileName} [job:${jobId}]: DB-connected planner/consolidation timeout-minutes must be >= 30 (got ${tmVal || 'unset'}).`);
    }
    if (fileName !== 'ci.yml' && !isCallerJob) {
      const hasJobDbUrl = hasYamlKeyInSection(headerLines, 4, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
      const setupCount = checkSetupBridgeSteps(fileName, jobId, steps, hasWorkflowDbUrl || hasJobDbUrl, errors, stats, {
        requireShardIndex: strictHardening && stage1ShardSet.has(jobId)
      });
      if (setupCount > 0 || /\bsecrets\s*(?:\.\s*DATABASE_URL\b|\[\s*['"]DATABASE_URL['"]\s*\])/.test(jobText)) {
        stats.dbJobs.push(`${fileName}:${jobId}`);
        if (setupCount === 0) errors.push(`${fileName} [job:${jobId}]: DB-connected job must invoke ./.github/actions/setup-db-bridge.`);
      }
    }
    if (isCallerJob) {
      for (const [k, v] of [...scanYamlSectionEntries(headerLines, 4, 'env'), ...scanYamlSectionEntries(headerLines, 4, 'with')]) {
        if (k === 'DB_HOSTNAME' && /^['"]?db\.hymum\.com['"]?$/i.test(v)) errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
        if ((k === 'APP_PUBLIC_URL' || k === 'app-public-url') && !CANONICAL_APP_URL_INLINE_RE.test(v)) errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
      }
      for (const [k, v] of scanYamlSectionEntries(headerLines, 4, 'secrets')) {
        if (k === 'APP_PUBLIC_URL' && !/^\$\{\{\s*secrets\.APP_PUBLIC_URL\s*\}\}$/.test(v)) {
          errors.push(`${fileName} [job:${jobId}]: reusable caller secret APP_PUBLIC_URL must forward \${{ secrets.APP_PUBLIC_URL }}.`);
        }
      }
    } else {
      for (const entry of collectMultilineKeyEntries(jobLines, MULTILINE_POLICY_KEYS)) {
        if (entry.key === 'DB_HOSTNAME' && /^db\.hymum\.com$/i.test(entry.unquoted)) {
          errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
        }
        if ((entry.key === 'APP_PUBLIC_URL' || entry.key === 'app-public-url') && !CANONICAL_APP_URL_INLINE_RE.test(entry.value)) {
          errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
        }
      }
    }
  }

  for (const [k, v] of scanYamlSectionEntries(wfHeaderLines, 0, 'env')) {
    if (k === 'DB_HOSTNAME' && /^['"]?db\.hymum\.com['"]?$/i.test(v)) {
      errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
    }
    if ((k === 'APP_PUBLIC_URL' || k === 'app-public-url') && !CANONICAL_APP_URL_INLINE_RE.test(v)) {
      errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
    }
  }

  if (strictHardening) checkWorkflowSecurityHardening(fileName, text, jobs, wfHeaderLines, errors);
  if (strictHardening && fileName === 'ci.yml') checkCiSecurityGates(jobs, text, errors);
  if (strictHardening) checkStageFailClosedGatesAndFanoutSplit(fileName, jobs, errors, wfHeaderLines);
  if (fileName === 'ci.yml') checkCiWorkflow(jobs, text, errors, { strictHardening, rootDir });
  if (fileName === 'overnight-orchestrator.yml') checkOvernightOrchestratorWorkflow(jobs, text, errors);
  if (WORKER_WORKFLOW_SET.has(fileName) && hasScheduleTrigger(text)) {
    errors.push(`${fileName}: worker workflow must have 0 schedule triggers (scheduled exclusively via overnight-orchestrator.yml).`);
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
  }
  if (strictHardening && fileName === 'domain-intelligence.yml') {
    if (!/\brollup_ran:[\s\S]*?\bvalue:\s*\$\{\{\s*jobs\.plan-domains\.outputs\.rollup_ran\s*\}\}/.test(wfHeaderLines.join('\n'))) {
      errors.push('domain-intelligence.yml: workflow_call must expose rollup_ran output from jobs.plan-domains.outputs.rollup_ran for Stage 6 fallback.');
    }
  }
  if (strictHardening && fileName === 'crawler-pipeline.yml') {
    const fleetJob = (jobs.get('crawl-fleet') || []).join('\n');
    if (!/^\s*COMPACT_MATRIX:\s*\$\{\{\s*matrix\.compact_matrix\b/m.test(fleetJob)) {
      errors.push('crawler-pipeline.yml [job:crawl-fleet]: missing COMPACT_MATRIX env wiring (P0-3).');
    }
    if (/^concurrency:[\s\S]*?github\.run_id/m.test(text.slice(0, Math.max(0, text.indexOf('\njobs:'))))) {
      errors.push('crawler-pipeline.yml: concurrency.group must not embed github.run_id.');
    }
  }
  if (strictHardening && fileName === 'related-pins-crawler.yml') {
    const crawlJob = (jobs.get('crawl-seeds') || []).join('\n');
    if (/^\s*MAX_PAGES:\s*\$\{\{\s*inputs\.max_pages\s*\|\|\s*['"]60['"]\s*\}\}/m.test(crawlJob)) {
      errors.push("related-pins-crawler.yml [job:crawl-seeds]: MAX_PAGES must not hardcode '60' fallback (P1-S5).");
    }
    if (/\b(?:Chain-Drain|chain_scope_all|watchlist_pins)\b/i.test(text)) {
      errors.push('related-pins-crawler.yml: retired Chain-Drain step, chain_scope_all input, and watchlist_pins mode are forbidden.');
    }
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
  if (SLIM_NOTIFY_CACHE_SCOPES[fileName]) {
    const notifyJob = (jobs.get('notify-cache') || []).join('\n');
    if (!/^\s*runs-on:\s*ubuntu-slim\s*(?:#.*)?$/m.test(notifyJob)) errors.push(`${fileName} [job:notify-cache]: must use runs-on: ubuntu-slim.`);
    if (SETUP_PAE_NODE_ACTION_RE.test(notifyJob)) errors.push(`${fileName} [job:notify-cache]: ubuntu-slim notify job must not invoke setup-pae-node.`);
    if (SETUP_BRIDGE_ACTION_RE.test(notifyJob)) errors.push(`${fileName} [job:notify-cache]: zero-DB notify job must not invoke setup-db-bridge.`);
    if (/body\.workspace_id|^\s*workspace-id:/m.test(notifyJob)) errors.push(`${fileName} [job:notify-cache]: cache invalidation must be global (omit workspace_id).`);
    for (const scope of SLIM_NOTIFY_CACHE_SCOPES[fileName]) if (!new RegExp(`\\b${scope}\\b`).test(notifyJob)) errors.push(`${fileName}: cache invalidation missing scope "${scope}".`);
  }
  if (fileName === 'creator-profile-metrics.yml') {
    const finJob = (jobs.get('finalize-and-notify') || []).join('\n');
    if (/body\.workspace_id|^\s*workspace-id:/m.test(finJob)) errors.push('creator-profile-metrics.yml [job:finalize-and-notify]: cache invalidation must be global (omit workspace_id).');
    for (const scope of ['creators', 'watchlist', 'pins', 'folders', 'pulse']) if (!new RegExp(`\\b${scope}\\b`).test(finJob)) errors.push(`creator-profile-metrics.yml: cache invalidation missing scope "${scope}".`);
  }
}

function validateWorkflowHygieneSpecs({
  workflows = {}, actionYml = '', setupPaeNodeYml = '', notifyFanoutYml = '',
  actionManifests = {}, hasNotifyFanoutMainMjs = false, strictHardening = false, rootDir = process.cwd()
} = {}) {
  const errors = [];
  const stats = { dbJobs: [], setupActionCount: 0 };
  const names = Object.keys(workflows).sort();
  if (names.length !== EXPECTED_WORKFLOWS.length || names.some((n, i) => n !== EXPECTED_WORKFLOWS[i])) {
    errors.push(`Expected exact ${EXPECTED_WORKFLOWS.length} workflows [${EXPECTED_WORKFLOWS.join(', ')}], got [${names.join(', ')}].`);
  }
  checkSetupDbBridgeActionHygiene(actionYml, errors, { strictHardening });
  if (strictHardening) {
    checkSetupPaeNodeActionHygiene(setupPaeNodeYml, errors);
    checkNotifyFanoutActionHygiene(notifyFanoutYml, hasNotifyFanoutMainMjs, errors);
    for (const [manifestRel, manifestTxt] of Object.entries(actionManifests)) {
      checkActionManifestSecurity(manifestRel, manifestTxt, errors);
    }
  }
  for (const name of names) checkSingleWorkflow(name, workflows[name], errors, stats, { strictHardening, rootDir });
  return { ok: errors.length === 0, workflowCount: names.length, dbJobCount: stats.dbJobs.length, setupActionCount: stats.setupActionCount, dbJobs: stats.dbJobs, errors };
}

function validateFleetParallelismSpecs({ workflows = {}, actionYml = '' } = {}) {
  const errors = [];
  for (const wfName of WORKER_WORKFLOWS) {
    if (!Object.prototype.hasOwnProperty.call(workflows, wfName)) continue;
    const yamlText = String(workflows[wfName] || '');
    const allLines = yamlText.split('\n');
    const jobsIdx = allLines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
    const headerLines = jobsIdx === -1 ? allLines : allLines.slice(0, jobsIdx);
    if (!hasYamlKeyInSection(headerLines, 0, 'env', 'PG_POOL_MAX', /^['"]?2['"]?$/)) {
      errors.push(`${wfName}: expected top-level PG_POOL_MAX: '2' for single-runner Stage-0/Stage-2 jobs.`);
    }
    const inputCount = countWorkflowDispatchInputs(yamlText);
    if (inputCount > 10) errors.push(`${wfName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  }
  for (const [wfName, shardJobs] of Object.entries(STAGE1_SHARD_JOBS)) {
    if (!Object.prototype.hasOwnProperty.call(workflows, wfName)) continue;
    const jobsMap = splitWorkflowJobs(String(workflows[wfName] || ''));
    for (const jobName of shardJobs) {
      const jobLines = jobsMap.get(jobName) || [];
      const { headerLines } = splitJobSteps(jobLines);
      const jobText = jobLines.join('\n');
      if (!/^\s*max-parallel:\s*20\s*(?:#.*)?$/m.test(jobText)) {
        errors.push(`${wfName} [job:${jobName}]: expected max-parallel: 20 for full 1..20 shard fleet parallelism.`);
      }
      const isPhase1aSerp = wfName === 'keyword-intelligence-velocity.yml' && jobName === 'phase1a-serp';
      if (!hasYamlKeyInSection(headerLines, 4, 'env', 'PG_POOL_MAX', isPhase1aSerp ? /^['"]?2['"]?$/ : /^['"]?1['"]?$/)) {
        errors.push(`${wfName} [job:${jobName}]: expected PG_POOL_MAX: '${isPhase1aSerp ? 2 : 1}' on ${isPhase1aSerp ? 'Zone-A cookie-capped Phase-1A' : '20-runner Stage-1'} matrix job.`);
      }
    }
  }
  if (/<=\s*6\s*shards/i.test(String(workflows['taxonomy-harvester.yml'] || ''))) {
    errors.push('taxonomy-harvester.yml: stale <=6 shards fanout cap documentation still present.');
  }
  if (actionYml && !/^\s*using:\s*['"]?node24['"]?\s*(?:#.*)?$/m.test(String(actionYml))) {
    errors.push("setup-db-bridge/action.yml: must use 'node24' runtime.");
  }
  return { ok: errors.length === 0, errors };
}

function loadWorkflowFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, '.github', 'workflows');
  const actionDir = path.join(absRoot, '.github', 'actions', 'setup-db-bridge');
  const setupNodeDir = path.join(absRoot, '.github', 'actions', 'setup-pae-node');
  const notifyDir = path.join(absRoot, '.github', 'actions', 'notify-fanout');
  const actionPath = path.join(actionDir, 'action.yml');
  const setupNodePath = path.join(setupNodeDir, 'action.yml');
  const notifyPath = path.join(notifyDir, 'action.yml');
  const legacyActionPath = path.join(absRoot, '.github', 'actions', 'setup-instabox-db', 'action.yml');
  const wfEntries = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name)).map((e) => e.name).sort()
    : [];
  const workflows = Object.fromEntries(wfEntries.map((name) => [name, fs.readFileSync(path.join(wfDir, name), 'utf8')]));
  const actionYml = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, 'utf8') : '';
  const setupPaeNodeYml = fs.existsSync(setupNodePath) ? fs.readFileSync(setupNodePath, 'utf8') : '';
  const notifyFanoutYml = fs.existsSync(notifyPath) ? fs.readFileSync(notifyPath, 'utf8') : '';
  const actionsRoot = path.join(absRoot, '.github', 'actions');
  const actionManifests = {};
  if (fs.existsSync(actionsRoot)) {
    for (const d of fs.readdirSync(actionsRoot, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name === 'setup-instabox-db') continue;
      const p = path.join(actionsRoot, d.name, 'action.yml');
      if (fs.existsSync(p)) actionManifests[`.github/actions/${d.name}/action.yml`] = fs.readFileSync(p, 'utf8');
    }
  }
  return {
    workflows, actionYml, setupPaeNodeYml, notifyFanoutYml, actionManifests,
    hasMainMjs: fs.existsSync(path.join(actionDir, 'main.mjs')),
    hasPostMjs: fs.existsSync(path.join(actionDir, 'post.mjs')),
    hasNotifyFanoutMainMjs: fs.existsSync(path.join(notifyDir, 'main.mjs')),
    hasLegacyAction: fs.existsSync(legacyActionPath)
  };
}

export function verifyWorkflowVaultAndDualModeHygiene(rootDir = process.cwd()) {
  const {
    workflows, actionYml, setupPaeNodeYml, notifyFanoutYml, actionManifests,
    hasMainMjs, hasPostMjs, hasNotifyFanoutMainMjs, hasLegacyAction
  } = loadWorkflowFiles(rootDir);
  const baseResult = validateWorkflowHygieneSpecs({
    workflows, actionYml, setupPaeNodeYml, notifyFanoutYml, actionManifests, hasNotifyFanoutMainMjs, strictHardening: true, rootDir
  });
  const fleetResult = validateFleetParallelismSpecs({ workflows, actionYml });
  const errors = [...baseResult.errors, ...fleetResult.errors];
  checkInstaboxHardcodedMachineId(rootDir, errors);
  if (!hasMainMjs) errors.push('.github/actions/setup-db-bridge/main.mjs: missing Node 24 action main entrypoint.');
  if (!hasPostMjs) errors.push('.github/actions/setup-db-bridge/post.mjs: missing Node 24 action post entrypoint.');
  if (hasLegacyAction) errors.push('.github/actions/setup-instabox-db/action.yml: legacy composite action must be deleted.');
  const result = { ok: errors.length === 0, workflowCount: baseResult.workflowCount, dbJobCount: baseResult.dbJobCount, setupActionCount: baseResult.setupActionCount, dbJobs: baseResult.dbJobs, errors };
  if (!result.ok) throw new Error(`Workflow vault & dual-mode hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}
