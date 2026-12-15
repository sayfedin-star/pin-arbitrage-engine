/**
 * scripts/lib/workflow-hygiene-check.mjs
 *
 * Automated CI / Static Hygiene Lock (< 220 LOC) verifying:
 *   1. Exact 8 GitHub workflows (each <= 10 workflow_dispatch inputs).
 *   2. Zero-Secret Vault Isolation (`CV-1`, `CV-2`): `COOKIE_ENCRYPTION_KEY*` secrets
 *      restricted strictly to allowlisted cookie-decrypting jobs.
 *   3. Dual-Mode 24/7 VPS & InstaBox Portability (`VPS-1`, `VPS-2`, `VPS-3`):
 *      auto-detected Cloudflare Access TCP tunneling & InstaBox VM wakeup with 0 hardcoded
 *      `DB_HOSTNAME: 'db.hymum.com'` or unguarded machine IDs, preserving `app.hymum.com` fallback.
 *   4. Workflow `S7-5` post-crawl cache invalidation scopes (`newborn-hunter`, `domain-intelligence`, `creator-profile-metrics`).
 */

import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_WORKFLOWS = Object.freeze([
  'ci.yml',
  'crawler-pipeline.yml',
  'creator-profile-metrics.yml',
  'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml',
  'newborn-hunter.yml',
  'related-pins-crawler.yml',
  'taxonomy-harvester.yml'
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

const COOKIE_SECRET_REF_RE = /\bsecrets\.COOKIE_ENCRYPTION_KEY(?:_PREV)?\b/;

function splitWorkflowJobs(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const jobs = new Map();
  let inJobs = false;
  let currentJob = null;
  for (const line of lines) {
    if (!inJobs) {
      if (/^jobs:\s*$/.test(line)) inJobs = true;
      continue;
    }
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) break;
    const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (jobMatch) {
      currentJob = jobMatch[1];
      jobs.set(currentJob, []);
      continue;
    }
    if (currentJob) jobs.get(currentJob).push(line);
  }
  return jobs;
}

function countWorkflowDispatchInputs(yamlText) {
  const lines = String(yamlText || '').split('\n');
  let inDispatch = false;
  let inInputs = false;
  let count = 0;
  for (const line of lines) {
    if (!inDispatch) {
      if (/^  workflow_dispatch:\s*$/.test(line)) inDispatch = true;
      continue;
    }
    if (/^\S/.test(line) || /^  [a-zA-Z0-9_-]+:/.test(line)) break;
    if (!inInputs) {
      if (/^    inputs:\s*$/.test(line)) inInputs = true;
      continue;
    }
    if (/^    \S/.test(line)) break;
    if (/^      [a-zA-Z0-9_-]+:\s*$/.test(line)) count++;
  }
  return count;
}

function checkActionHygiene(actionYml, errors) {
  const txt = String(actionYml || '');
  if (!/machine-id:[\s\S]*?default:\s*''/m.test(txt)) {
    errors.push('setup-instabox-db/action.yml: input `machine-id` must default to empty string \'\'.');
  }
  if (!/db-hostname:[\s\S]*?default:\s*''/m.test(txt)) {
    errors.push('setup-instabox-db/action.yml: input `db-hostname` must default to empty string \'\'.');
  }
  if (!/if:\s*inputs\.cf-access-client-id\s*!=\s*''\s*&&\s*inputs\.cf-access-client-secret\s*!=\s*''/.test(txt)) {
    errors.push('setup-instabox-db/action.yml: Step 1b cloudflared cache must be gated on non-empty cf-access-client-id && cf-access-client-secret.');
  }
  if (!/\[ -z "\$\{IB_API_KEY\}" \][\s\S]{0,200}exit 0/.test(txt)) {
    errors.push('setup-instabox-db/action.yml: Step 1 must exit 0 as a no-op when IB_API_KEY is empty.');
  }
  if (!/\[ -z "\$\{CF_ACCESS_CLIENT_ID\}" \] \|\| \[ -z "\$\{CF_ACCESS_CLIENT_SECRET\}" \][\s\S]{0,260}exit 0/.test(txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must exit 0 pass-through when CF_ACCESS_CLIENT_ID or CF_ACCESS_CLIENT_SECRET is empty.');
  }
  if (!/EFFECTIVE_DB_HOSTNAME="\$\{DB_HOSTNAME:-db\.hymum\.com\}"/.test(txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must resolve EFFECTIVE_DB_HOSTNAME="${DB_HOSTNAME:-db.hymum.com}".');
  }
}

function checkSingleWorkflow(fileName, yamlText, errors) {
  const inputCount = countWorkflowDispatchInputs(yamlText);
  if (inputCount > 10) {
    errors.push(`${fileName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  }
  const allowedJobs = ALLOWED_COOKIE_SECRET_JOBS[fileName] || new Set();
  const jobs = splitWorkflowJobs(yamlText);

  for (const [jobId, jobLines] of jobs.entries()) {
    const jobText = jobLines.join('\n');
    if (COOKIE_SECRET_REF_RE.test(jobText) && !allowedJobs.has(jobId)) {
      errors.push(`${fileName} [job:${jobId}]: forbidden COOKIE_ENCRYPTION_KEY* secret exposure.`);
    }
    for (const line of jobLines) {
      if (/^\s*if:\s*.*\bsecrets\./.test(line)) {
        errors.push(`${fileName} [job:${jobId}]: invalid GitHub Actions syntax — secrets.* cannot be used directly in if:.`);
      }
    }
  }

  for (const line of String(yamlText || '').split('\n')) {
    if (/^\s*DB_HOSTNAME:\s*['"]?db\.hymum\.com['"]?\s*$/.test(line)) {
      errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
    }
    if (/^\s*(?:machine-id|INSTABOX_MACHINE_ID|IB_MACHINE_ID):/.test(line) && !/secrets\.INSTABOX_API_KEY\s*!=\s*''/.test(line)) {
      errors.push(`${fileName}: unguarded machine-id / INSTABOX_MACHINE_ID without secrets.INSTABOX_API_KEY != '' gate.`);
    }
    if (/^\s*APP_PUBLIC_URL:/.test(line) && !/vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/.test(line)) {
      errors.push(`${fileName}: APP_PUBLIC_URL must use vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com'.`);
    }
  }

  if (fileName === 'ci.yml') {
    const deployJob = (jobs.get('deploy_and_verify') || []).join('\n');
    if (/if \[ -z "\$\{IB_API_KEY\}" \]; then[\s\S]{0,160}exit 1/.test(deployJob)) {
      errors.push('ci.yml: Step 3 deploy must exit 0 (no-op) on 24/7 VPS when IB_API_KEY is empty, not exit 1.');
    }
    const step4Idx = deployJob.indexOf('4. Post-Deploy Live Read-Only Verification');
    if (step4Idx !== -1 && COOKIE_SECRET_REF_RE.test(deployJob.slice(step4Idx))) {
      errors.push('ci.yml: Step 4 read-only verification must not expose COOKIE_ENCRYPTION_KEY* secrets.');
    }
  }

  if (fileName === 'taxonomy-harvester.yml') {
    for (const jid of ['harvest-shard', 'finalize-and-notify']) {
      const jt = (jobs.get(jid) || []).join('\n');
      if (!/if:\s*steps\.tunnel-mode\.outputs\.enabled\s*==\s*'true'/.test(jt) || !/CF_TUNNEL_ENABLED/.test(jt)) {
        errors.push(`taxonomy-harvester.yml [job:${jid}]: cloudflared cache and binary install must be gated on tunnel-mode.`);
      }
    }
  }

  if (fileName === 'newborn-hunter.yml') {
    for (const scope of ['newborn', 'pulse', 'folders', 'domains', 'creators', 'keywords', 'search', 'pins']) {
      if (!new RegExp(`scopes:\\s*\\[[^\\]]*"${scope}"`).test(yamlText)) {
        errors.push(`newborn-hunter.yml: post-hunt cache invalidation missing scope "${scope}".`);
      }
    }
  }

  if (fileName === 'domain-intelligence.yml') {
    const rollupJob = (jobs.get('rollup-and-notify') || []).join('\n');
    const step5 = rollupJob.slice(Math.max(0, rollupJob.indexOf('5. Invalidate VPS Domains Cache')));
    for (const scope of ['domains', 'pins', 'folders', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(step5)) {
        errors.push(`domain-intelligence.yml: cache invalidation missing global scope "${scope}".`);
      }
    }
    if (/body\.workspace_id/.test(step5)) {
      errors.push('domain-intelligence.yml: shared domain_facts cache invalidation must be global (omit workspace_id).');
    }
  }

  if (fileName === 'creator-profile-metrics.yml') {
    const notifyJob = (jobs.get('notify-cache') || []).join('\n');
    for (const scope of ['creators', 'watchlist', 'pins', 'pulse']) {
      if (!new RegExp(`\\b${scope}\\b`).test(notifyJob)) {
        errors.push(`creator-profile-metrics.yml: cache invalidation missing scope "${scope}".`);
      }
    }
  }
}

export function validateWorkflowHygieneSpecs({ workflows = {}, actionYml = '' } = {}) {
  const errors = [];
  const names = Object.keys(workflows).sort();
  if (names.length !== EXPECTED_WORKFLOWS.length || names.some((n, i) => n !== EXPECTED_WORKFLOWS[i])) {
    errors.push(`Expected exact ${EXPECTED_WORKFLOWS.length} workflows [${EXPECTED_WORKFLOWS.join(', ')}], got [${names.join(', ')}].`);
  }
  checkActionHygiene(actionYml, errors);
  for (const name of names) {
    checkSingleWorkflow(name, workflows[name], errors);
  }
  return { ok: errors.length === 0, workflowCount: names.length, errors };
}

export function validateFleetParallelismAndWakeupSpecs({ workflows = {}, actionYml = '' } = {}) {
  const errors = [];
  const fleetMatrixTargets = [
    ['domain-intelligence.yml', 'enrich-domains'],
    ['creator-profile-metrics.yml', 'sync-metrics'],
    ['taxonomy-harvester.yml', 'harvest-shard']
  ];
  for (const [wfName, jobName] of fleetMatrixTargets) {
    const yamlText = String(workflows[wfName] || '');
    const jobs = splitWorkflowJobs(yamlText);
    const jobText = (jobs.get(jobName) || []).join('\n');
    if (!/^\s*max-parallel:\s*20\s*$/m.test(jobText)) {
      errors.push(`${wfName} [job:${jobName}]: expected max-parallel: 20 for full 1..20 shard fleet parallelism.`);
    }
    if (!/^\s*PG_POOL_MAX:\s*['"]?1['"]?\s*$/m.test(yamlText)) {
      errors.push(`${wfName}: expected PG_POOL_MAX: '1' so 20 parallel runners stay well within PG16 250-connection ceiling.`);
    }
    const inputCount = countWorkflowDispatchInputs(yamlText);
    if (inputCount > 10) {
      errors.push(`${wfName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
    }
  }
  const taxYaml = String(workflows['taxonomy-harvester.yml'] || '');
  if (/<=\s*6\s*shards/i.test(taxYaml)) {
    errors.push('taxonomy-harvester.yml: stale <=6 shards fanout cap documentation still present.');
  }

  const act = String(actionYml || '');
  if (/Skipping InstaBox wakeup API call/i.test(act) || /if \[ "\$\{IB_SKIP_WAKEUP\}" = "true" \][\s\S]{0,180}\belif\s+\[ -n "\$\{IB_API_KEY\}" \]/m.test(act)) {
    errors.push('setup-instabox-db/action.yml: must never bypass live InstaBox machine state probing when skip-wakeup is true.');
  }
  const ensureMatches = act.match(/\bensureInstaBoxMachineReady\b/g) || [];
  if (ensureMatches.length < 4) {
    errors.push('setup-instabox-db/action.yml: must invoke ensureInstaBoxMachineReady in both Step 1 and Step 2 recovery.');
  }
  return { ok: errors.length === 0, errors };
}

export function verifyFleetParallelismAndWakeupHygiene(rootDir = process.cwd()) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, '.github', 'workflows');
  const actionPath = path.join(absRoot, '.github', 'actions', 'setup-instabox-db', 'action.yml');
  const wfEntries = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name)).map((e) => e.name).sort()
    : [];
  const workflows = {};
  for (const name of wfEntries) {
    workflows[name] = fs.readFileSync(path.join(wfDir, name), 'utf8');
  }
  const actionYml = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, 'utf8') : '';
  const result = validateFleetParallelismAndWakeupSpecs({ workflows, actionYml });
  if (!result.ok) {
    throw new Error(`Fleet 20-shard & InstaBox wakeup hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  }
  return result;
}

export function verifyWorkflowVaultAndDualModeHygiene(rootDir = process.cwd()) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, '.github', 'workflows');
  const actionPath = path.join(absRoot, '.github', 'actions', 'setup-instabox-db', 'action.yml');
  const wfEntries = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name)).map((e) => e.name).sort()
    : [];
  const workflows = {};
  for (const name of wfEntries) {
    workflows[name] = fs.readFileSync(path.join(wfDir, name), 'utf8');
  }
  const actionYml = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, 'utf8') : '';
  const baseResult = validateWorkflowHygieneSpecs({ workflows, actionYml });
  const fleetResult = validateFleetParallelismAndWakeupSpecs({ workflows, actionYml });
  const errors = [...baseResult.errors, ...fleetResult.errors];
  const result = { ok: errors.length === 0, workflowCount: baseResult.workflowCount, errors };
  if (!result.ok) {
    throw new Error(`Workflow vault & dual-mode hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  }
  return result;
}
