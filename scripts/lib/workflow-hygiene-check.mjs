/**
 * scripts/lib/workflow-hygiene-check.mjs
 *
 * Automated CI / Static Hygiene Lock (`<= 418 NL`, split alongside `workflow-hygiene-rules.mjs`):
 *   - Enforces 8 GitHub workflows, Node 24 `.github/actions/setup-db-bridge/action.yml`,
 *     23 DB-connected jobs invoking setup-db-bridge, 0 hardcoded machine IDs, 0 secret leaks,
 *     multi-line YAML block/folded scalar anti-bypass checks (`R2-GT-P1-06`), Stage 0/1/consolidation
 *     timeouts, manual-only Newborn & Related workflows, PG_POOL_MAX=2, and 1..20 shard parallelism.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  EXPECTED_WORKFLOWS,
  ALLOWED_COOKIE_SECRET_JOBS,
  STAGE0_TIMEOUT_JOBS,
  STAGE1_SHARD_JOBS,
  DB_COOLDOWN_30M_JOBS,
  HARDCODED_MACHINE_ID_RE,
  COOKIE_SECRET_REF_RE,
  SSH_PRIVATE_KEY_REF_RE,
  CANONICAL_APP_URL_INLINE_RE,
  CANONICAL_APP_URL_EXPR_RE,
  API_SECRET_EXPR_RE,
  DB_URL_EXPR_RE,
  SHARD_INDEX_EXPR_RE,
  SETUP_BRIDGE_ACTION_RE,
  SETUP_PAE_NODE_ACTION_RE,
  NOTIFY_FANOUT_ACTION_RE,
  LEGACY_SETUP_ACTION_RE,
  BUN_LOCK_REF_RE,
  MANUAL_PID_CLEANUP_RE,
  INLINE_CLOUDFLARED_INSTALL_RE,
  splitWorkflowJobs,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  hasYamlKeyInSection,
  collectMultilineKeyEntries,
  countWorkflowDispatchInputs,
  hasScheduleTrigger,
  checkSetupDbBridgeActionHygiene,
  checkSetupPaeNodeActionHygiene,
  checkNotifyFanoutActionHygiene,
  checkCiWorkflow
} from './workflow-hygiene-rules.mjs';

const MULTILINE_POLICY_KEYS = new Set(['DB_HOSTNAME', 'APP_PUBLIC_URL', 'app-public-url']);
const IF_KEY_SET = new Set(['if']);
const CACHE_PATH_KEY_SET = new Set(['path']);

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

function checkSingleWorkflow(fileName, yamlText, errors, stats, { strictHardening = false } = {}) {
  const text = String(yamlText || '');
  const inputCount = countWorkflowDispatchInputs(text);
  if (inputCount > 10) errors.push(`${fileName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  if (HARDCODED_MACHINE_ID_RE.test(text)) errors.push(`${fileName}: hardcoded machine ID fallback is forbidden.`);
  if (LEGACY_SETUP_ACTION_RE.test(text)) errors.push(`${fileName}: references retired ./.github/actions/setup-instabox-db action.`);
  if (BUN_LOCK_REF_RE.test(text)) errors.push(`${fileName}: must NEVER reference missing bun.lock.`);
  if (MANUAL_PID_CLEANUP_RE.test(text)) errors.push(`${fileName}: manual tunnel-PID cleanup YAML block is forbidden (handled by setup-db-bridge post).`);
  if (INLINE_CLOUDFLARED_INSTALL_RE.test(text)) errors.push(`${fileName}: duplicated inline cloudflared bash install/cache block is forbidden.`);

  const allowedJobs = ALLOWED_COOKIE_SECRET_JOBS[fileName] || new Set();
  const jobs = splitWorkflowJobs(text);
  const allLines = text.split('\n');
  const jobsLineIdx = allLines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  const hasWorkflowDbUrl = hasYamlKeyInSection(jobsLineIdx === -1 ? allLines : allLines.slice(0, jobsLineIdx), 0, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
  const stage0JobId = STAGE0_TIMEOUT_JOBS[fileName] || null;
  const stage1ShardSet = STAGE1_SHARD_JOBS[fileName] || new Set();
  const cooldown30mSet = DB_COOLDOWN_30M_JOBS[fileName] || new Set();

  if (strictHardening) {
    for (const reqJob of [...stage1ShardSet, ...cooldown30mSet]) {
      if (!jobs.has(reqJob)) errors.push(`${fileName}: missing expected fleet job "${reqJob}".`);
    }
  }

  for (const [jobId, jobLines] of jobs.entries()) {
    const jobText = jobLines.join('\n');
    if (COOKIE_SECRET_REF_RE.test(jobText) && !allowedJobs.has(jobId)) errors.push(`${fileName} [job:${jobId}]: forbidden COOKIE_ENCRYPTION_KEY* secret exposure.`);
    if (SSH_PRIVATE_KEY_REF_RE.test(jobText) && !(fileName === 'ci.yml' && jobId === 'deploy_and_verify')) {
      errors.push(`${fileName} [job:${jobId}]: forbidden VPS_SSH_PRIVATE_KEY secret exposure.`);
    }
    for (const ifEntry of collectMultilineKeyEntries(jobLines, IF_KEY_SET)) {
      if (/\bsecrets\s*(?:\.|\[)/.test(ifEntry.value)) {
        errors.push(`${fileName} [job:${jobId}]: invalid GitHub Actions syntax — secrets.* cannot be used directly in if:.`);
      }
    }
    const { headerLines, steps } = splitJobSteps(jobLines);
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
    if (fileName !== 'ci.yml') {
      const hasJobDbUrl = hasYamlKeyInSection(headerLines, 4, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
      const setupCount = checkSetupBridgeSteps(fileName, jobId, steps, hasWorkflowDbUrl || hasJobDbUrl, errors, stats, {
        requireShardIndex: strictHardening && stage1ShardSet.has(jobId)
      });
      if (setupCount > 0 || /\bsecrets\s*(?:\.\s*DATABASE_URL\b|\[\s*['"]DATABASE_URL['"]\s*\])/.test(jobText)) {
        stats.dbJobs.push(`${fileName}:${jobId}`);
        if (setupCount === 0) errors.push(`${fileName} [job:${jobId}]: DB-connected job must invoke ./.github/actions/setup-db-bridge.`);
      }
    }
  }

  for (const entry of collectMultilineKeyEntries(allLines, MULTILINE_POLICY_KEYS)) {
    if (entry.key === 'DB_HOSTNAME' && /^db\.hymum\.com$/i.test(entry.unquoted)) {
      errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
    }
    if ((entry.key === 'APP_PUBLIC_URL' || entry.key === 'app-public-url') && !CANONICAL_APP_URL_INLINE_RE.test(entry.value)) {
      errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
    }
  }

  if (fileName === 'ci.yml') checkCiWorkflow(jobs, text, errors, { strictHardening });
  if ((fileName === 'newborn-hunter.yml' || fileName === 'related-pins-crawler.yml') && hasScheduleTrigger(text)) {
    errors.push(`${fileName}: must be manual/API workflow_dispatch ONLY (0 schedule triggers).`);
  }
  if (fileName === 'keyword-intelligence-velocity.yml') {
    const consJob = (jobs.get('consolidate') || []).join('\n');
    const p1aJob = (jobs.get('phase1a-serp') || []).join('\n');
    const p1bJob = (jobs.get('phase1b-velocity') || []).join('\n');
    if (!consJob.includes('/api/newborn/scheduled-rehunt/trigger')) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: missing server-authenticated due Newborn re-hunt trigger.');
    if (!consJob.includes('/api/watchlist/pins/scheduled-related/trigger')) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: missing server-authenticated Watchlist Pins related trigger.');
    if (!/needs\.dispatch\.outputs\.task_count != '0' \|\| inputs\.intake_batch_id != ''/.test(consJob)) {
      errors.push('keyword-intelligence-velocity.yml [job:consolidate]: must run Step 6 fan-out when inputs.intake_batch_id != "" even if task_count == 0.');
    }
    if (strictHardening) {
      const p1aTm = Number(p1aJob.match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
      const p1bTm = Number(p1bJob.match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
      if (p1aTm < 60) errors.push(`keyword-intelligence-velocity.yml [job:phase1a-serp]: timeout-minutes must be >= 60 (got ${p1aTm || 'unset'}).`);
      if (p1bTm < 90) errors.push(`keyword-intelligence-velocity.yml [job:phase1b-velocity]: timeout-minutes must be >= 90 (got ${p1bTm || 'unset'}).`);
      if (!/^\s*needs:\s*\[[^\]]*\bphase1a-serp\b[^\]]*\]/m.test(p1bJob)) {
        errors.push('keyword-intelligence-velocity.yml [job:phase1b-velocity]: must declare needs including phase1a-serp.');
      }
      if (!consJob.includes("steps.consolidate.outputs.resume_dispatched != 'true'")) {
        errors.push('keyword-intelligence-velocity.yml [job:consolidate]: Steps 8 & 9 must gate on steps.consolidate.outputs.resume_dispatched != \'true\'.');
      }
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
  if (fileName === 'domain-intelligence.yml') {
    const rollupJob = (jobs.get('rollup-and-notify') || []).join('\n');
    const step5 = rollupJob.slice(Math.max(0, rollupJob.indexOf('5. Invalidate VPS Domains Cache')));
    for (const scope of ['domains', 'pins', 'folders', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(step5)) errors.push(`domain-intelligence.yml: cache invalidation missing global scope "${scope}".`);
    }
    if (/body\.workspace_id|^\s*workspace-id:/m.test(step5)) errors.push('domain-intelligence.yml: shared domain_facts cache invalidation must be global (omit workspace_id).');
  }
  if (fileName === 'creator-profile-metrics.yml') {
    const notifyJob = (jobs.get('notify-cache') || []).join('\n');
    if (!/^\s*runs-on:\s*ubuntu-slim\s*(?:#.*)?$/m.test(notifyJob)) errors.push('creator-profile-metrics.yml [job:notify-cache]: must use runs-on: ubuntu-slim.');
    if (SETUP_PAE_NODE_ACTION_RE.test(notifyJob)) errors.push('creator-profile-metrics.yml [job:notify-cache]: ubuntu-slim notify job must not invoke setup-pae-node.');
    if (/body\.workspace_id|^\s*workspace-id:/m.test(notifyJob)) errors.push('creator-profile-metrics.yml [job:notify-cache]: cache invalidation must be global (omit workspace_id).');
    for (const scope of ['creators', 'watchlist', 'pins', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(notifyJob)) errors.push(`creator-profile-metrics.yml: cache invalidation missing scope "${scope}".`);
    }
  }
}

function validateWorkflowHygieneSpecs({ workflows = {}, actionYml = '', setupPaeNodeYml = '', notifyFanoutYml = '', hasNotifyFanoutMainMjs = false, strictHardening = false } = {}) {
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
  }
  for (const name of names) checkSingleWorkflow(name, workflows[name], errors, stats, { strictHardening });
  return { ok: errors.length === 0, workflowCount: names.length, dbJobCount: stats.dbJobs.length, setupActionCount: stats.setupActionCount, dbJobs: stats.dbJobs, errors };
}

function validateFleetParallelismSpecs({ workflows = {}, actionYml = '' } = {}) {
  const errors = [];
  for (const wfName of [
    'crawler-pipeline.yml',
    'creator-profile-metrics.yml',
    'domain-intelligence.yml',
    'keyword-intelligence-velocity.yml',
    'newborn-hunter.yml',
    'related-pins-crawler.yml',
    'taxonomy-harvester.yml'
  ]) {
    if (!Object.prototype.hasOwnProperty.call(workflows, wfName)) continue;
    const yamlText = String(workflows[wfName] || '');
    if (!/^\s*PG_POOL_MAX:\s*['"]?2['"]?\s*(?:#.*)?$/m.test(yamlText)) {
      errors.push(`${wfName}: expected PG_POOL_MAX: '2' so 20 parallel runners stay <= 40 sockets.`);
    }
    const inputCount = countWorkflowDispatchInputs(yamlText);
    if (inputCount > 10) errors.push(`${wfName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  }
  for (const [wfName, jobName] of [
    ['domain-intelligence.yml', 'enrich-domains'],
    ['creator-profile-metrics.yml', 'sync-metrics'],
    ['taxonomy-harvester.yml', 'harvest-shard'],
    ['crawler-pipeline.yml', 'crawl-fleet'],
    ['keyword-intelligence-velocity.yml', 'phase1a-serp'],
    ['keyword-intelligence-velocity.yml', 'phase1b-velocity'],
    ['newborn-hunter.yml', 'hunter-fleet'],
    ['related-pins-crawler.yml', 'crawl-seeds'],
    ['related-pins-crawler.yml', 'enrich-candidates']
  ]) {
    if (!Object.prototype.hasOwnProperty.call(workflows, wfName)) continue;
    const jobText = (splitWorkflowJobs(String(workflows[wfName] || '')).get(jobName) || []).join('\n');
    if (!/^\s*max-parallel:\s*20\s*(?:#.*)?$/m.test(jobText)) errors.push(`${wfName} [job:${jobName}]: expected max-parallel: 20 for full 1..20 shard fleet parallelism.`);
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
  return {
    workflows,
    actionYml,
    setupPaeNodeYml,
    notifyFanoutYml,
    hasMainMjs: fs.existsSync(path.join(actionDir, 'main.mjs')),
    hasPostMjs: fs.existsSync(path.join(actionDir, 'post.mjs')),
    hasNotifyFanoutMainMjs: fs.existsSync(path.join(notifyDir, 'main.mjs')),
    hasLegacyAction: fs.existsSync(legacyActionPath)
  };
}

export function verifyWorkflowVaultAndDualModeHygiene(rootDir = process.cwd()) {
  const {
    workflows, actionYml, setupPaeNodeYml, notifyFanoutYml,
    hasMainMjs, hasPostMjs, hasNotifyFanoutMainMjs, hasLegacyAction
  } = loadWorkflowFiles(rootDir);
  const baseResult = validateWorkflowHygieneSpecs({
    workflows, actionYml, setupPaeNodeYml, notifyFanoutYml, hasNotifyFanoutMainMjs, strictHardening: true
  });
  const fleetResult = validateFleetParallelismSpecs({ workflows, actionYml });
  const errors = [...baseResult.errors, ...fleetResult.errors];
  if (!hasMainMjs) errors.push('.github/actions/setup-db-bridge/main.mjs: missing Node 24 action main entrypoint.');
  if (!hasPostMjs) errors.push('.github/actions/setup-db-bridge/post.mjs: missing Node 24 action post entrypoint.');
  if (hasLegacyAction) errors.push('.github/actions/setup-instabox-db/action.yml: legacy composite action must be deleted.');
  const result = { ok: errors.length === 0, workflowCount: baseResult.workflowCount, dbJobCount: baseResult.dbJobCount, setupActionCount: baseResult.setupActionCount, dbJobs: baseResult.dbJobs, errors };
  if (!result.ok) throw new Error(`Workflow vault & dual-mode hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}
