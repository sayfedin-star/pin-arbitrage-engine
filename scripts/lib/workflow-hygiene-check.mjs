/**
 * scripts/lib/workflow-hygiene-check.mjs
 *
 * Automated CI / Static Hygiene Lock (< 485 LOC) verifying:
 *   1. Exact 8 GitHub workflows (each <= 10 workflow_dispatch inputs).
 *   2. Node 24 `.github/actions/setup-db-bridge/action.yml` (`main.mjs` + `post.mjs` + `post-if: always()`),
 *      zero hardcoded machine IDs, and retirement of legacy `setup-instabox-db`.
 *   3. All 22 DB-connected jobs across the 7 fleet workflows invoke `./.github/actions/setup-db-bridge`,
 *      with 0 manual tunnel-PID cleanup YAML blocks, 0 crawler-step `INSTABOX_*` env injections,
 *      0 inline `cloudflared` bash installs, and 0 redundant `cache: 'npm'` alongside `node_modules` cache.
 *   4. Zero-Secret Vault Isolation (`COOKIE_ENCRYPTION_KEY*`), `ubuntu-slim` notify-cache job,
 *      Stage 0 `>= 30`m timeouts, manual-only Newborn & Related workflows, Keyword Intelligence
 *      due-rehunt & watchlist triggers, 1..20 dynamic shard parallelism, and `ci.yml` capsule
 *      file-existence gating (passes 100% even when `scripts/instabox`, `workers/wake-shield`,
 *      and `tests/instabox` are deleted from disk).
 */

import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_WORKFLOWS = Object.freeze([
  'ci.yml', 'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'newborn-hunter.yml', 'related-pins-crawler.yml', 'taxonomy-harvester.yml'
]);

const ALLOWED_COOKIE_SECRET_JOBS = Object.freeze({
  'ci.yml': new Set(['deploy_and_verify']),
  'crawler-pipeline.yml': new Set(),
  'creator-profile-metrics.yml': new Set(),
  'domain-intelligence.yml': new Set(),
  'keyword-intelligence-velocity.yml': new Set(['crawl-fleet']),
  'newborn-hunter.yml': new Set(['hunter-fleet']),
  'related-pins-crawler.yml': new Set(['crawl-seeds']),
  'taxonomy-harvester.yml': new Set()
});

const STAGE0_TIMEOUT_JOBS = Object.freeze({
  'crawler-pipeline.yml': 'dispatch',
  'creator-profile-metrics.yml': 'plan-metrics',
  'domain-intelligence.yml': 'plan-domains',
  'keyword-intelligence-velocity.yml': 'dispatch',
  'newborn-hunter.yml': 'dispatch',
  'related-pins-crawler.yml': 'check-seeds',
  'taxonomy-harvester.yml': 'plan-fleet'
});

const STAGE1_SHARD_JOBS = Object.freeze({
  'crawler-pipeline.yml': new Set(['crawl-fleet']),
  'creator-profile-metrics.yml': new Set(['sync-metrics']),
  'domain-intelligence.yml': new Set(['enrich-domains']),
  'keyword-intelligence-velocity.yml': new Set(['crawl-fleet']),
  'newborn-hunter.yml': new Set(['hunter-fleet']),
  'related-pins-crawler.yml': new Set(['crawl-seeds', 'enrich-candidates']),
  'taxonomy-harvester.yml': new Set(['harvest-shard'])
});

const DB_COOLDOWN_30M_JOBS = Object.freeze({
  'crawler-pipeline.yml': new Set(['consolidate']),
  'domain-intelligence.yml': new Set(['rollup-and-notify']),
  'keyword-intelligence-velocity.yml': new Set(['consolidate']),
  'newborn-hunter.yml': new Set(['consolidate']),
  'related-pins-crawler.yml': new Set(['plan-enrich', 'consolidate']),
  'taxonomy-harvester.yml': new Set(['finalize-and-notify'])
});

const HARDCODED_MACHINE_ID_RE = /\bm_agq2t32m5xv5joj67rqoze5h4u\b/;
const COOKIE_SECRET_REF_RE = /\bsecrets\.COOKIE_ENCRYPTION_KEY(?:_PREV)?\b/;
const SSH_PRIVATE_KEY_REF_RE = /\bsecrets\.(?:VPS_SSH_PRIVATE_KEY|SSH_PRIVATE_KEY)\b|\bVPS_SSH_PRIVATE_KEY\b/;
const CANONICAL_APP_URL_INLINE_RE = /vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/;
const CANONICAL_APP_URL_EXPR_RE = /^\$\{\{\s*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'\s*\}\}$/;
const API_SECRET_EXPR_RE = /^\$\{\{\s*secrets\.API_SECRET_KEY\s*\}\}$/;
const DB_URL_EXPR_RE = /^\$\{\{\s*secrets\.DATABASE_URL\s*\}\}$/;
const SHARD_INDEX_EXPR_RE = /^\$\{\{\s*strategy\.job-index\s*\}\}$/;
const SETUP_BRIDGE_ACTION_RE = /^\s*(?:-\s*)?uses:\s*\.\/\.github\/actions\/setup-db-bridge\s*$/m;
const LEGACY_SETUP_ACTION_RE = /\.\/\.github\/actions\/setup-instabox-db\b/;
const MANUAL_PID_CLEANUP_RE = /\/tmp\/pae-cloudflared\.pid|pkill\s+-f\s+["']?cloudflared access tcp/;
const INLINE_CLOUDFLARED_INSTALL_RE = /cloudflared-linux-amd64\.deb|dpkg\s+-i\s+\/tmp\/cloudflared\.deb|~\/\.cache\/cloudflared/;

function splitWorkflowJobs(yamlText) {
  const jobs = new Map();
  let inJobs = false;
  let currentJob = null;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inJobs) { if (/^jobs:\s*$/.test(line)) inJobs = true; continue; }
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) break;
    const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (jobMatch) { currentJob = jobMatch[1]; jobs.set(currentJob, []); continue; }
    if (currentJob) jobs.get(currentJob).push(line);
  }
  return jobs;
}

function splitJobSteps(jobLines) {
  const headerLines = [];
  const steps = [];
  let inSteps = false;
  let currentStep = null;
  for (const line of jobLines) {
    if (!inSteps) {
      if (/^    steps:\s*$/.test(line)) inSteps = true;
      else headerLines.push(line);
      continue;
    }
    if (/^    [a-zA-Z0-9_-]+:/.test(line)) break;
    if (/^      -\s/.test(line)) { currentStep = [line]; steps.push(currentStep); continue; }
    if (currentStep) currentStep.push(line);
  }
  return { headerLines, steps };
}

function normalizeStepLines(stepLines) {
  if (!stepLines.length) return [];
  return [stepLines[0].replace(/^(\s*)-\s/, (_, sp) => `${sp}  `), ...stepLines.slice(1)];
}

function scanYamlSectionEntries(lines, sectionIndent, sectionKey) {
  const sectionRe = new RegExp(`^ {${sectionIndent}}${sectionKey}:\\s*$`);
  const exitRe = new RegExp(`^ {0,${sectionIndent}}\\S`);
  const entryRe = new RegExp(`^ {${sectionIndent + 2},}([A-Za-z0-9_-]+):\\s*(.*?)\\s*$`);
  const entries = [];
  let inSection = false;
  for (const line of lines) {
    if (!inSection) { if (sectionRe.test(line)) inSection = true; continue; }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (exitRe.test(line)) { inSection = sectionRe.test(line); continue; }
    const m = line.match(entryRe);
    if (m) entries.push([m[1], m[2]]);
  }
  return entries;
}

function hasYamlKeyInSection(lines, sectionIndent, sectionKey, keyName, valueRe) {
  return scanYamlSectionEntries(lines, sectionIndent, sectionKey).some(([k, v]) => k === keyName && valueRe.test(v));
}

function countWorkflowDispatchInputs(yamlText) {
  let inDispatch = false;
  let inInputs = false;
  let count = 0;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inDispatch) { if (/^  workflow_dispatch:\s*$/.test(line)) inDispatch = true; continue; }
    if (/^\S/.test(line) || /^  [a-zA-Z0-9_-]+:/.test(line)) break;
    if (!inInputs) { if (/^    inputs:\s*$/.test(line)) inInputs = true; continue; }
    if (/^    \S/.test(line)) break;
    if (/^      [a-zA-Z0-9_-]+:\s*$/.test(line)) count++;
  }
  return count;
}

function hasScheduleTrigger(yamlText) {
  let inOn = false;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inOn) { if (/^on:\s*$/.test(line)) inOn = true; continue; }
    if (/^\S/.test(line)) break;
    if (/^  schedule:\s*$/.test(line) || /^\s*-\s*cron:/.test(line)) return true;
  }
  return false;
}

function checkSetupDbBridgeActionHygiene(actionYml, errors, { strictHardening = false } = {}) {
  const txt = String(actionYml || '');
  if (!txt.trim()) { errors.push('setup-db-bridge/action.yml: missing or empty Node 24 action manifest.'); return; }
  if (!/^\s*using:\s*['"]?node24['"]?\s*$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.using: 'node24'.");
  if (!/^\s*main:\s*['"]?main\.mjs['"]?\s*$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.main: 'main.mjs'.");
  if (!/^\s*post:\s*['"]?post\.mjs['"]?\s*$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.post: 'post.mjs'.");
  if (!/^\s*post-if:\s*['"]?always\(\)['"]?\s*$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.post-if: 'always()'.");
  if (!/machine-id:[\s\S]*?default:\s*''/m.test(txt)) errors.push("setup-db-bridge/action.yml: input `machine-id` must default to empty string ''.");
  if (!/db-hostname:[\s\S]*?default:\s*''/m.test(txt)) errors.push("setup-db-bridge/action.yml: input `db-hostname` must default to empty string ''.");
  if (strictHardening && !/shard-index:[\s\S]*?default:\s*''/m.test(txt)) {
    errors.push("setup-db-bridge/action.yml: input `shard-index` must default to empty string ''.");
  }
  if (HARDCODED_MACHINE_ID_RE.test(txt)) errors.push('setup-db-bridge/action.yml: must not hardcode machine ID fallback.');
}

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

function checkJobRedundantNpmCache(fileName, jobId, steps, errors) {
  let hasNmCache = false;
  let hasSetupNodeNpmCache = false;
  for (const stepLines of steps) {
    const stepText = stepLines.join('\n');
    if (/uses:\s*actions\/cache@/.test(stepText) && /^\s*path:\s*node_modules\s*$/m.test(stepText)) hasNmCache = true;
    if (/uses:\s*actions\/setup-node@/.test(stepText) && /^\s*cache:\s*['"]?npm['"]?\s*$/m.test(stepText)) hasSetupNodeNpmCache = true;
  }
  if (hasNmCache && hasSetupNodeNpmCache) {
    errors.push(`${fileName} [job:${jobId}]: redundant cache: 'npm' on actions/setup-node alongside node_modules actions/cache.`);
  }
}

function checkCiWorkflow(jobs, fullText, errors, { strictHardening = false } = {}) {
  const deployJob = (jobs.get('deploy_and_verify') || []).join('\n');
  if (!deployJob) { errors.push('ci.yml: missing deploy_and_verify job.'); return; }
  if (/scripts\/instabox-boot-sync\.sh/.test(deployJob)) errors.push('ci.yml: references retired scripts/instabox-boot-sync.sh path.');
  if (/https:\/\/api\.instabox\.sh\/v1/.test(deployJob)) errors.push('ci.yml: inline InstaBox API deploy script must be replaced with file-gated cli.mjs calls.');
  if (!/\[ ! -f scripts\/instabox\/cli\.mjs \]|\[ -f scripts\/instabox\/cli\.mjs \]/.test(deployJob)) {
    errors.push('ci.yml: deploy/verify-live capsule calls must be file-existence gated (-f scripts/instabox/cli.mjs).');
  }
  if (!/node scripts\/instabox\/cli\.mjs deploy/.test(deployJob)) errors.push('ci.yml: deploy step must delegate to file-existence-gated `node scripts/instabox/cli.mjs deploy`.');
  if (!/node scripts\/instabox\/cli\.mjs verify-live/.test(deployJob)) errors.push('ci.yml: optional VM diagnostics step must delegate to file-existence-gated `node scripts/instabox/cli.mjs verify-live`.');
  if (!/node scripts\/verify-live-readonly\.mjs/.test(deployJob)) errors.push('ci.yml: Step 4 must execute host-agnostic `node scripts/verify-live-readonly.mjs`.');
  const step4Idx = deployJob.indexOf('4. Post-Deploy Live Read-Only Verification');
  const step4Plus = step4Idx !== -1 ? deployJob.slice(step4Idx) : '';
  if (step4Idx !== -1 && COOKIE_SECRET_REF_RE.test(step4Plus)) {
    errors.push('ci.yml: Step 4+ read-only verification must not expose COOKIE_ENCRYPTION_KEY* secrets.');
  }
  if (step4Idx !== -1 && SSH_PRIVATE_KEY_REF_RE.test(step4Plus)) {
    errors.push('ci.yml: Step 4+ read-only verification must not expose VPS_SSH_PRIVATE_KEY secrets.');
  }
  if (!strictHardening) return;

  if (!/\bverify_only\b/.test(fullText) || !/\bdeploy_and_verify\b/.test(fullText)) {
    errors.push('ci.yml: workflow_dispatch must preserve both verify_only and deploy_and_verify modes.');
  }
  const step3Idx = deployJob.indexOf('3. Automated Deploy');
  const step5Idx = deployJob.indexOf('5. Optional Host VM Read-Only Diagnostics');
  const step3 = step3Idx !== -1 && step4Idx > step3Idx ? deployJob.slice(step3Idx, step4Idx) : '';
  const step4 = step4Idx !== -1 ? deployJob.slice(step4Idx, step5Idx > step4Idx ? step5Idx : deployJob.length) : '';
  const step5 = step5Idx !== -1 ? deployJob.slice(step5Idx) : '';

  if (!step3) {
    errors.push('ci.yml: missing Step 3 Automated Deploy block before Step 4.');
  } else {
    if (/^\s*(?:-\s*)?uses:/m.test(step3)) errors.push('ci.yml: Step 3 deploy must use built-in OpenSSH/curl only (0 third-party actions).');
    if (!/\bVPS_SSH_HOST\b/.test(step3) || !/\bVPS_SSH_PRIVATE_KEY\b/.test(step3) || !/RUNNER_TEMP/.test(step3) || !/0600/.test(step3) || !/trap\s+(?:'[^']*\brm\b[^']*'|"[^"]*\brm\b[^"]*")\s+EXIT/.test(step3) || !/StrictHostKeyChecking=accept-new/.test(step3)) {
      errors.push('ci.yml: Step 3 SSH deploy branch must use 0600 ephemeral key in RUNNER_TEMP with EXIT trap cleanup and StrictHostKeyChecking=accept-new fallback.');
    }
    if (!/git\b.*fetch\b/.test(step3) || !/scripts\/encrypt-workspace-cookies\.mjs/.test(step3) || !/scripts\/migrate\.mjs/.test(step3) || !/systemctl\s+restart/.test(step3)) {
      errors.push('ci.yml: Step 3 SSH deploy branch must run atomic git fetch/checkout, cookie encryption check, migrations, and service restart.');
    }
    if (!/\bVPS_DEPLOY_HOOK_URL\b/.test(step3) || !/Authorization:\s*Bearer\s+\$\{?API_SECRET_KEY\}?/.test(step3) || !/curl\s+[^\n]*--fail/.test(step3)) {
      errors.push('ci.yml: Step 3 must support authenticated POST webhook deploy (VPS_DEPLOY_HOOK_URL + Authorization: Bearer + curl --fail).');
    }
    if (!/\belse\b[\s\S]*\bexit\s+1\b/.test(step3) || /skipping optional capsule deploy \(no-op\)/i.test(step3)) {
      errors.push('ci.yml: Step 3 must fail closed (else exit 1) when no deployment provider is configured.');
    }
  }
  if (!/EXPECTED_SHA:.*inputs\.mode\s*==\s*'deploy_and_verify'/.test(step4)) {
    errors.push('ci.yml: Step 4 EXPECTED_SHA must bind github.sha on both push and deploy_and_verify dispatch.');
  }
  if (!/APP_PUBLIC_URL:.*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/.test(step5) || !/verify-live[^\n]*--app-public-url/.test(step5)) {
    errors.push('ci.yml: Step 5 verify-live must inject canonical APP_PUBLIC_URL for live Wake-Shield revision drift detection.');
  }
  if (!/EXPECTED_COMMIT_SHA:.*inputs\.mode\s*==\s*'deploy_and_verify'/.test(step5)) {
    errors.push('ci.yml: Step 5 EXPECTED_COMMIT_SHA must bind github.sha on both push and deploy_and_verify dispatch.');
  }
}

function checkSingleWorkflow(fileName, yamlText, errors, stats, { strictHardening = false } = {}) {
  const text = String(yamlText || '');
  const inputCount = countWorkflowDispatchInputs(text);
  if (inputCount > 10) errors.push(`${fileName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  if (HARDCODED_MACHINE_ID_RE.test(text)) errors.push(`${fileName}: hardcoded machine ID fallback is forbidden.`);
  if (LEGACY_SETUP_ACTION_RE.test(text)) errors.push(`${fileName}: references retired ./.github/actions/setup-instabox-db action.`);
  if (MANUAL_PID_CLEANUP_RE.test(text)) errors.push(`${fileName}: manual tunnel-PID cleanup YAML block is forbidden (handled by setup-db-bridge post).`);
  if (INLINE_CLOUDFLARED_INSTALL_RE.test(text)) errors.push(`${fileName}: duplicated inline cloudflared bash install/cache block is forbidden.`);

  const allowedJobs = ALLOWED_COOKIE_SECRET_JOBS[fileName] || new Set();
  const jobs = splitWorkflowJobs(text);
  const allLines = text.split('\n');
  const jobsLineIdx = allLines.findIndex((l) => /^jobs:\s*$/.test(l));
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
    for (const line of jobLines) {
      if (/^\s*if:\s*.*\bsecrets\./.test(line)) errors.push(`${fileName} [job:${jobId}]: invalid GitHub Actions syntax — secrets.* cannot be used directly in if:.`);
    }
    const { headerLines, steps } = splitJobSteps(jobLines);
    checkJobRedundantNpmCache(fileName, jobId, steps, errors);

    const tmVal = Number(headerLines.join('\n').match(/^\s*timeout-minutes:\s*(\d+)\s*$/m)?.[1] || 0);
    if (stage0JobId && jobId === stage0JobId) {
      if (tmVal < 30) errors.push(`${fileName} [job:${jobId}]: Stage 0 timeout-minutes must be >= 30 (got ${tmVal || 'unset'}) to cover 22m cooldowns.`);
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
      if (setupCount > 0 || /\bsecrets\.DATABASE_URL\b/.test(jobText)) {
        stats.dbJobs.push(`${fileName}:${jobId}`);
        if (setupCount === 0) errors.push(`${fileName} [job:${jobId}]: DB-connected job must invoke ./.github/actions/setup-db-bridge.`);
      }
    }
  }

  for (const line of allLines) {
    if (/^\s*DB_HOSTNAME:\s*['"]?db\.hymum\.com['"]?\s*$/.test(line)) errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
    if (/^\s*(?:APP_PUBLIC_URL|app-public-url):/.test(line) && !CANONICAL_APP_URL_INLINE_RE.test(line)) {
      errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
    }
  }

  if (fileName === 'ci.yml') checkCiWorkflow(jobs, text, errors, { strictHardening });
  if ((fileName === 'newborn-hunter.yml' || fileName === 'related-pins-crawler.yml') && hasScheduleTrigger(text)) {
    errors.push(`${fileName}: must be manual/API workflow_dispatch ONLY (0 schedule triggers).`);
  }
  if (fileName === 'keyword-intelligence-velocity.yml') {
    const consJob = (jobs.get('consolidate') || []).join('\n');
    if (!consJob.includes('/api/newborn/scheduled-rehunt/trigger')) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: missing server-authenticated due Newborn re-hunt trigger.');
    if (!consJob.includes('/api/watchlist/pins/scheduled-related/trigger')) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: missing server-authenticated Watchlist Pins related trigger.');
  }
  if (fileName === 'newborn-hunter.yml') {
    for (const scope of ['newborn', 'pulse', 'folders', 'domains', 'creators', 'keywords', 'search', 'pins']) {
      if (!new RegExp(`scopes:\\s*\\[[^\\]]*"${scope}"`).test(text)) errors.push(`newborn-hunter.yml: post-hunt cache invalidation missing scope "${scope}".`);
    }
  }
  if (fileName === 'domain-intelligence.yml') {
    const rollupJob = (jobs.get('rollup-and-notify') || []).join('\n');
    const step5 = rollupJob.slice(Math.max(0, rollupJob.indexOf('5. Invalidate VPS Domains Cache')));
    for (const scope of ['domains', 'pins', 'folders', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(step5)) errors.push(`domain-intelligence.yml: cache invalidation missing global scope "${scope}".`);
    }
    if (/body\.workspace_id/.test(step5)) errors.push('domain-intelligence.yml: shared domain_facts cache invalidation must be global (omit workspace_id).');
  }
  if (fileName === 'creator-profile-metrics.yml') {
    const notifyJob = (jobs.get('notify-cache') || []).join('\n');
    if (!/^\s*runs-on:\s*ubuntu-slim\s*$/m.test(notifyJob)) errors.push('creator-profile-metrics.yml [job:notify-cache]: must use runs-on: ubuntu-slim.');
    for (const scope of ['creators', 'watchlist', 'pins', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(notifyJob)) errors.push(`creator-profile-metrics.yml: cache invalidation missing scope "${scope}".`);
    }
  }
}

export function validateWorkflowHygieneSpecs({ workflows = {}, actionYml = '', strictHardening = false } = {}) {
  const errors = [];
  const stats = { dbJobs: [], setupActionCount: 0 };
  const names = Object.keys(workflows).sort();
  if (names.length !== EXPECTED_WORKFLOWS.length || names.some((n, i) => n !== EXPECTED_WORKFLOWS[i])) {
    errors.push(`Expected exact ${EXPECTED_WORKFLOWS.length} workflows [${EXPECTED_WORKFLOWS.join(', ')}], got [${names.join(', ')}].`);
  }
  checkSetupDbBridgeActionHygiene(actionYml, errors, { strictHardening });
  for (const name of names) checkSingleWorkflow(name, workflows[name], errors, stats, { strictHardening });
  return { ok: errors.length === 0, workflowCount: names.length, dbJobCount: stats.dbJobs.length, setupActionCount: stats.setupActionCount, dbJobs: stats.dbJobs, errors };
}

export function validateFleetParallelismSpecs({ workflows = {}, actionYml = '' } = {}) {
  const errors = [];
  for (const [wfName, jobName] of [
    ['domain-intelligence.yml', 'enrich-domains'],
    ['creator-profile-metrics.yml', 'sync-metrics'],
    ['taxonomy-harvester.yml', 'harvest-shard']
  ]) {
    const yamlText = String(workflows[wfName] || '');
    const jobText = (splitWorkflowJobs(yamlText).get(jobName) || []).join('\n');
    if (!/^\s*max-parallel:\s*20\s*$/m.test(jobText)) errors.push(`${wfName} [job:${jobName}]: expected max-parallel: 20 for full 1..20 shard fleet parallelism.`);
    if (!/^\s*PG_POOL_MAX:\s*['"]?1['"]?\s*$/m.test(yamlText)) errors.push(`${wfName}: expected PG_POOL_MAX: '1' so 20 parallel runners stay well within PG16 250-connection ceiling.`);
    const inputCount = countWorkflowDispatchInputs(yamlText);
    if (inputCount > 10) errors.push(`${wfName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  }
  for (const [wfName, jobName] of [
    ['crawler-pipeline.yml', 'crawl-fleet'],
    ['keyword-intelligence-velocity.yml', 'crawl-fleet'],
    ['newborn-hunter.yml', 'hunter-fleet'],
    ['related-pins-crawler.yml', 'crawl-seeds'],
    ['related-pins-crawler.yml', 'enrich-candidates']
  ]) {
    if (!Object.prototype.hasOwnProperty.call(workflows, wfName)) continue;
    const jobText = (splitWorkflowJobs(String(workflows[wfName] || '')).get(jobName) || []).join('\n');
    if (!/^\s*max-parallel:\s*20\s*$/m.test(jobText)) errors.push(`${wfName} [job:${jobName}]: expected max-parallel: 20 for full 1..20 shard fleet parallelism.`);
  }
  if (/<=\s*6\s*shards/i.test(String(workflows['taxonomy-harvester.yml'] || ''))) {
    errors.push('taxonomy-harvester.yml: stale <=6 shards fanout cap documentation still present.');
  }
  if (actionYml && !/^\s*using:\s*['"]?node24['"]?\s*$/m.test(String(actionYml))) {
    errors.push("setup-db-bridge/action.yml: must use 'node24' runtime.");
  }
  return { ok: errors.length === 0, errors };
}

function loadWorkflowFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, '.github', 'workflows');
  const actionDir = path.join(absRoot, '.github', 'actions', 'setup-db-bridge');
  const actionPath = path.join(actionDir, 'action.yml');
  const legacyActionPath = path.join(absRoot, '.github', 'actions', 'setup-instabox-db', 'action.yml');
  const wfEntries = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name)).map((e) => e.name).sort()
    : [];
  const workflows = Object.fromEntries(wfEntries.map((name) => [name, fs.readFileSync(path.join(wfDir, name), 'utf8')]));
  const actionYml = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, 'utf8') : '';
  return {
    workflows,
    actionYml,
    hasMainMjs: fs.existsSync(path.join(actionDir, 'main.mjs')),
    hasPostMjs: fs.existsSync(path.join(actionDir, 'post.mjs')),
    hasLegacyAction: fs.existsSync(legacyActionPath)
  };
}

export function verifyFleetParallelismHygiene(rootDir = process.cwd()) {
  const { workflows, actionYml } = loadWorkflowFiles(rootDir);
  const result = validateFleetParallelismSpecs({ workflows, actionYml });
  if (!result.ok) throw new Error(`Fleet 20-shard parallelism hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}

export function verifyWorkflowVaultAndDualModeHygiene(rootDir = process.cwd()) {
  const { workflows, actionYml, hasMainMjs, hasPostMjs, hasLegacyAction } = loadWorkflowFiles(rootDir);
  const baseResult = validateWorkflowHygieneSpecs({ workflows, actionYml, strictHardening: true });
  const fleetResult = validateFleetParallelismSpecs({ workflows, actionYml });
  const errors = [...baseResult.errors, ...fleetResult.errors];
  if (!hasMainMjs) errors.push('.github/actions/setup-db-bridge/main.mjs: missing Node 24 action main entrypoint.');
  if (!hasPostMjs) errors.push('.github/actions/setup-db-bridge/post.mjs: missing Node 24 action post entrypoint.');
  if (hasLegacyAction) errors.push('.github/actions/setup-instabox-db/action.yml: legacy composite action must be deleted.');
  const result = { ok: errors.length === 0, workflowCount: baseResult.workflowCount, dbJobCount: baseResult.dbJobCount, setupActionCount: baseResult.setupActionCount, dbJobs: baseResult.dbJobs, errors };
  if (!result.ok) throw new Error(`Workflow vault & dual-mode hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}
