/**
 * scripts/lib/workflow-hygiene-check.mjs
 *
 * Automated CI / Static Hygiene Lock (< 485 LOC) verifying:
 *   1. Exact 8 GitHub workflows (each <= 10 workflow_dispatch inputs).
 *   2. Zero-Secret Vault Isolation (`CV-1`, `CV-2`): `COOKIE_ENCRYPTION_KEY*` secrets
 *      restricted strictly to allowlisted cookie-decrypting jobs.
 *   3. 3-Tier DB Bridge & Dual-Mode Portability (`VPS-1`, `VPS-2`, `VPS-3`, `WS-DB`):
 *      - Step 1 `evalHealth` fails closed on `active_db_bridge_sockets` / `/bridge.*socket/i > 0`.
 *      - Step 2 delegates zero-arg to `taxonomy-harvester-tunnel.mjs` (no empty-CF `exit 0` bypass),
 *        while keeping Tier-1 `cloudflared` cache/install strictly gated on CF Access creds.
 *      - Every `setup-instabox-db` usage wires `api-secret-key`, canonical `app-public-url`,
 *        and `DATABASE_URL` in step/job/workflow env; every DB job cleans `/tmp/pae-cloudflared.pid`.
 *      - `taxonomy-harvester.yml` `harvest-shard` & `finalize-and-notify` wire WS bridge env + Tier-1 gate.
 *   4. Workflow `S7-5` post-crawl cache invalidation scopes and 20-shard fleet parallelism.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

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

const COOKIE_SECRET_REF_RE = /\bsecrets\.COOKIE_ENCRYPTION_KEY(?:_PREV)?\b/;
const CANONICAL_APP_URL_INLINE_RE = /vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/;
const CANONICAL_APP_URL_EXPR_RE = /^\$\{\{\s*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'\s*\}\}$/;
const API_SECRET_EXPR_RE = /^\$\{\{\s*secrets\.API_SECRET_KEY\s*\}\}$/;
const DB_URL_EXPR_RE = /^\$\{\{\s*secrets\.DATABASE_URL\s*\}\}$/;
const SETUP_ACTION_RE = /^\s*(?:-\s*)?uses:\s*\.\/\.github\/actions\/setup-instabox-db\s*$/m;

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

function splitJobSteps(jobLines) {
  const headerLines = [];
  const steps = [];
  let inSteps = false;
  let currentStep = null;
  for (const line of jobLines) {
    if (!inSteps) {
      if (/^    steps:\s*$/.test(line)) {
        inSteps = true;
      } else {
        headerLines.push(line);
      }
      continue;
    }
    if (/^    [a-zA-Z0-9_-]+:/.test(line)) break;
    if (/^      -\s/.test(line)) {
      currentStep = [line];
      steps.push(currentStep);
      continue;
    }
    if (currentStep) currentStep.push(line);
  }
  return { headerLines, steps };
}

function normalizeStepLines(stepLines) {
  if (!stepLines.length) return [];
  const first = stepLines[0].replace(/^(\s*)-\s/, (_, sp) => `${sp}  `);
  return [first, ...stepLines.slice(1)];
}

function hasYamlKeyInSection(lines, sectionIndent, sectionKey, keyName, valueRe) {
  const sectionRe = new RegExp(`^ {${sectionIndent}}${sectionKey}:\\s*$`);
  const exitRe = new RegExp(`^ {0,${sectionIndent}}\\S`);
  const entryRe = new RegExp(`^ {${sectionIndent + 2},}${keyName}:\\s*(.+?)\\s*$`);
  let inSection = false;
  for (const line of lines) {
    if (!inSection) {
      if (sectionRe.test(line)) inSection = true;
      continue;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (exitRe.test(line)) {
      inSection = sectionRe.test(line);
      continue;
    }
    const m = line.match(entryRe);
    if (m && valueRe.test(m[1])) return true;
  }
  return false;
}

function hasTunnelPidCleanupStep(steps) {
  for (const stepLines of steps) {
    const stepText = stepLines.join('\n');
    const hasAlways = /^\s*(?:-\s*)?if:\s*always\(\)/m.test(stepText);
    const killsPid = stepText.includes('/tmp/pae-cloudflared.pid') &&
      /\bkill\b/.test(stepText) &&
      /\brm\s+-f\s+\/tmp\/pae-cloudflared\.pid\b/.test(stepText);
    if (hasAlways && killsPid) return true;
  }
  return false;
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

function extractEvalHealthSource(actionYml) {
  const txt = String(actionYml || '');
  const startMatch = /const\s+evalHealth\s*=\s*\(code,\s*raw\)\s*=>\s*\{/.exec(txt);
  if (!startMatch) return null;
  const startIdx = startMatch.index;
  const openBraceIdx = startIdx + startMatch[0].length - 1;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openBraceIdx; i < txt.length; i++) {
    const ch = txt[i];
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const endIdx = txt[i + 1] === ';' ? i + 2 : i + 1;
        return txt.slice(startIdx, endIdx);
      }
    }
  }
  return null;
}

export function evaluateActionStep1HealthGate(code, raw, { actionYml = null, rootDir = process.cwd() } = {}) {
  const txt = actionYml !== null
    ? String(actionYml)
    : fs.readFileSync(path.join(path.resolve(rootDir), '.github', 'actions', 'setup-instabox-db', 'action.yml'), 'utf8');
  const fnSrc = extractEvalHealthSource(txt);
  if (!fnSrc) throw new Error('Could not extract Step 1 evalHealth(code, raw) from setup-instabox-db/action.yml.');
  const fn = vm.runInNewContext(`(() => { ${fnSrc}\nreturn evalHealth; })()`, Object.create(null), { timeout: 250 });
  return fn(code, raw);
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
  const evalSrc = extractEvalHealthSource(txt);
  if (!evalSrc || !/\bactive_db_bridge_sockets\b/.test(evalSrc) || !/\/bridge\.\*socket\/i/.test(evalSrc)) {
    errors.push('setup-instabox-db/action.yml: Step 1 evalHealth gate must check active_db_bridge_sockets and /bridge.*socket/i > 0.');
  }

  const step2Idx = txt.search(/^\s*-\s*name:\s*2\./m);
  const step2Txt = step2Idx !== -1 ? txt.slice(step2Idx) : txt;
  if (/\[ -z "\$\{CF_ACCESS_CLIENT_ID\}" \] \|\| \[ -z "\$\{CF_ACCESS_CLIENT_SECRET\}" \][\s\S]{0,260}exit 0/.test(step2Txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must NOT unconditionally exit 0 when CF Access credentials are empty.');
  }
  if (!/^\s*APP_PUBLIC_URL:\s*\$\{\{\s*inputs\.app-public-url\s*\}\}\s*$/m.test(step2Txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must wire APP_PUBLIC_URL: ${{ inputs.app-public-url }}.');
  }
  if (!/^\s*API_SECRET_KEY:\s*\$\{\{\s*inputs\.api-secret-key\s*\}\}\s*$/m.test(step2Txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must wire API_SECRET_KEY: ${{ inputs.api-secret-key }}.');
  }
  const hasZeroArgTunnelExec =
    /taxonomy-harvester-tunnel\.mjs/.test(step2Txt) &&
    /^\s*node\s+(?:"\$\{TUNNEL_MOD_PATH\}"|\$\{TUNNEL_MOD_PATH\}|"?(?:\.\/)?scripts\/lib\/taxonomy-harvester-tunnel\.mjs"?)\s*$/m.test(step2Txt);
  if (!hasZeroArgTunnelExec) {
    errors.push('setup-instabox-db/action.yml: Step 2 must delegate via zero-argument `node` execution of taxonomy-harvester-tunnel.mjs.');
  }
  if (!/\[ -n "\$\{CF_ACCESS_CLIENT_ID\}" \] && \[ -n "\$\{CF_ACCESS_CLIENT_SECRET\}" \]/.test(step2Txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 Tier-1 cloudflared binary setup must remain gated on non-empty CF_ACCESS_CLIENT_ID && CF_ACCESS_CLIENT_SECRET.');
  }
  if (!/EFFECTIVE_DB_HOSTNAME="\$\{DB_HOSTNAME:-db\.hymum\.com\}"/.test(step2Txt)) {
    errors.push('setup-instabox-db/action.yml: Step 2 must resolve EFFECTIVE_DB_HOSTNAME="${DB_HOSTNAME:-db.hymum.com}".');
  }
}

function checkSetupActionSteps(fileName, jobId, steps, hasParentDbUrl, errors, stats) {
  let setupCount = 0;
  for (const stepLines of steps) {
    if (!SETUP_ACTION_RE.test(stepLines.join('\n'))) continue;
    setupCount++;
    stats.setupActionCount++;
    const norm = normalizeStepLines(stepLines);
    const leadSpaces = stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6;
    const secIndent = leadSpaces + 2;
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'api-secret-key', API_SECRET_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: setup-instabox-db must wire api-secret-key: \${{ secrets.API_SECRET_KEY }}.`);
    }
    if (!hasYamlKeyInSection(norm, secIndent, 'with', 'app-public-url', CANONICAL_APP_URL_EXPR_RE)) {
      errors.push(`${fileName} [job:${jobId}]: setup-instabox-db must wire canonical app-public-url expression.`);
    }
    const hasStepDbUrl = hasYamlKeyInSection(norm, secIndent, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
    if (!hasStepDbUrl && !hasParentDbUrl) {
      errors.push(`${fileName} [job:${jobId}]: setup-instabox-db requires DATABASE_URL in step, job, or workflow env.`);
    }
  }
  return setupCount;
}

function checkSingleWorkflow(fileName, yamlText, errors, stats) {
  const inputCount = countWorkflowDispatchInputs(yamlText);
  if (inputCount > 10) {
    errors.push(`${fileName}: declares ${inputCount} workflow_dispatch inputs (max 10).`);
  }
  const allowedJobs = ALLOWED_COOKIE_SECRET_JOBS[fileName] || new Set();
  const jobs = splitWorkflowJobs(yamlText);
  const allLines = String(yamlText || '').split('\n');
  const jobsLineIdx = allLines.findIndex((l) => /^jobs:\s*$/.test(l));
  const topLines = jobsLineIdx === -1 ? allLines : allLines.slice(0, jobsLineIdx);
  const hasWorkflowDbUrl = hasYamlKeyInSection(topLines, 0, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);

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
    if (fileName !== 'ci.yml') {
      const { headerLines, steps } = splitJobSteps(jobLines);
      const hasJobDbUrl = hasYamlKeyInSection(headerLines, 4, 'env', 'DATABASE_URL', DB_URL_EXPR_RE);
      const setupCount = checkSetupActionSteps(fileName, jobId, steps, hasWorkflowDbUrl || hasJobDbUrl, errors, stats);
      const isDbJob = setupCount > 0 || /\bsecrets\.DATABASE_URL\b/.test(jobText);
      if (isDbJob) {
        stats.dbJobs.push(`${fileName}:${jobId}`);
        if (!hasTunnelPidCleanupStep(steps)) {
          errors.push(`${fileName} [job:${jobId}]: DB-connected job missing if: always() cleanup step for /tmp/pae-cloudflared.pid.`);
        }
      }
    }
  }

  for (const line of allLines) {
    if (/^\s*DB_HOSTNAME:\s*['"]?db\.hymum\.com['"]?\s*$/.test(line)) {
      errors.push(`${fileName}: hardcoded DB_HOSTNAME: 'db.hymum.com' defeats 24/7 VPS pass-through.`);
    }
    if (/^\s*(?:machine-id|INSTABOX_MACHINE_ID|IB_MACHINE_ID):/.test(line) && !/secrets\.INSTABOX_API_KEY\s*!=\s*''/.test(line)) {
      errors.push(`${fileName}: unguarded machine-id / INSTABOX_MACHINE_ID without secrets.INSTABOX_API_KEY != '' gate.`);
    }
    if (/^\s*(?:APP_PUBLIC_URL|app-public-url):/.test(line) && !CANONICAL_APP_URL_INLINE_RE.test(line)) {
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
      const jLines = jobs.get(jid) || [];
      const jt = jLines.join('\n');
      if (!/if:\s*steps\.tunnel-mode\.outputs\.enabled\s*==\s*'true'/.test(jt) || !/CF_TUNNEL_ENABLED/.test(jt)) {
        errors.push(`taxonomy-harvester.yml [job:${jid}]: cloudflared cache and binary install must be gated on tunnel-mode.`);
      }
      const { steps } = splitJobSteps(jLines);
      const runStep = steps.find((s) => /taxonomy-harvester\.mjs/.test(s.join('\n')));
      const targetText = runStep ? runStep.join('\n') : jt;
      if (!/^\s*API_SECRET_KEY:\s*\$\{\{\s*secrets\.API_SECRET_KEY\s*\}\}\s*$/m.test(targetText)) {
        errors.push(`taxonomy-harvester.yml [job:${jid}]: must wire API_SECRET_KEY for Tier-2 WebSocket DB bridge.`);
      }
      if (!/^\s*APP_PUBLIC_URL:\s*\$\{\{\s*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'\s*\}\}\s*$/m.test(targetText)) {
        errors.push(`taxonomy-harvester.yml [job:${jid}]: must wire canonical APP_PUBLIC_URL for Tier-2 WebSocket DB bridge.`);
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
  const stats = { dbJobs: [], setupActionCount: 0 };
  const names = Object.keys(workflows).sort();
  if (names.length !== EXPECTED_WORKFLOWS.length || names.some((n, i) => n !== EXPECTED_WORKFLOWS[i])) {
    errors.push(`Expected exact ${EXPECTED_WORKFLOWS.length} workflows [${EXPECTED_WORKFLOWS.join(', ')}], got [${names.join(', ')}].`);
  }
  checkActionHygiene(actionYml, errors);
  for (const name of names) {
    checkSingleWorkflow(name, workflows[name], errors, stats);
  }
  return { ok: errors.length === 0, workflowCount: names.length, dbJobCount: stats.dbJobs.length, setupActionCount: stats.setupActionCount, dbJobs: stats.dbJobs, errors };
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

function loadWorkflowFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, '.github', 'workflows');
  const actionPath = path.join(absRoot, '.github', 'actions', 'setup-instabox-db', 'action.yml');
  const wfEntries = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name)).map((e) => e.name).sort()
    : [];
  const workflows = Object.fromEntries(wfEntries.map((name) => [name, fs.readFileSync(path.join(wfDir, name), 'utf8')]));
  const actionYml = fs.existsSync(actionPath) ? fs.readFileSync(actionPath, 'utf8') : '';
  return { workflows, actionYml };
}

export function verifyFleetParallelismAndWakeupHygiene(rootDir = process.cwd()) {
  const { workflows, actionYml } = loadWorkflowFiles(rootDir);
  const result = validateFleetParallelismAndWakeupSpecs({ workflows, actionYml });
  if (!result.ok) throw new Error(`Fleet 20-shard & InstaBox wakeup hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}

function extractYamlRunBlock(yamlText, anchorRe) {
  const txt = String(yamlText || '');
  const idx = txt.search(anchorRe);
  if (idx === -1) return null;
  const rest = txt.slice(idx);
  const runMatch = rest.match(/\n( +)run:\s*\|\n/);
  if (!runMatch) return null;
  const baseIndent = runMatch[1].length + 2;
  const lines = [];
  for (const line of rest.slice(runMatch.index + runMatch[0].length).split('\n')) {
    if (!line.trim()) { lines.push(''); continue; }
    if ((line.match(/^ */)?.[0]?.length ?? 0) < baseIndent) break;
    lines.push(line.slice(baseIndent));
  }
  return `${lines.join('\n')}\n`;
}

function extractYamlEnvMap(yamlText, anchorRe) {
  const mAnchor = anchorRe.exec(String(yamlText || ''));
  if (!mAnchor) return null;
  const stepIndent = mAnchor[0].split('\n').pop().match(/^ */)[0].length;
  const after = String(yamlText).slice(mAnchor.index + mAnchor[0].length);
  const nextStep = after.search(new RegExp(`\\n {0,${stepIndent}}-\\s`));
  const stepSlice = nextStep === -1 ? after : after.slice(0, nextStep);
  const envMatch = stepSlice.match(new RegExp(`\\n {${stepIndent + 2}}env:\\s*\\n`));
  if (!envMatch) return null;
  const out = {};
  for (const line of stepSlice.slice(envMatch.index + envMatch[0].length).split('\n')) {
    if (!line.trim()) continue;
    if ((line.match(/^ */)?.[0]?.length ?? 0) < stepIndent + 4) break;
    const kv = line.trim().match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

export function extractActionStep2Scripts(rootDir = process.cwd()) {
  const { workflows, actionYml } = loadWorkflowFiles(rootDir);
  const step1Script = extractYamlRunBlock(actionYml, /^ *-\s*name:\s*1\./m);
  const step1Env = extractYamlEnvMap(actionYml, /^ *-\s*name:\s*1\./m);
  const step2Script = extractYamlRunBlock(actionYml, /^ *-\s*name:\s*2\./m);
  const pidCleanupScript = extractYamlRunBlock(workflows['crawler-pipeline.yml'] || '', /if:\s*always\(\)[\s\S]{0,160}\/tmp\/pae-cloudflared\.pid/);
  if (!step1Script || !step1Env || !step2Script || !pidCleanupScript) throw new Error('Could not extract action Step 1/2 or PID cleanup scripts.');
  return { step1Script, step1Env, step2Script, pidCleanupScript };
}

export function verifyWorkflowVaultAndDualModeHygiene(rootDir = process.cwd()) {
  const { workflows, actionYml } = loadWorkflowFiles(rootDir);
  const baseResult = validateWorkflowHygieneSpecs({ workflows, actionYml });
  const fleetResult = validateFleetParallelismAndWakeupSpecs({ workflows, actionYml });
  const errors = [...baseResult.errors, ...fleetResult.errors];
  const result = { ok: errors.length === 0, workflowCount: baseResult.workflowCount, dbJobCount: baseResult.dbJobCount, setupActionCount: baseResult.setupActionCount, dbJobs: baseResult.dbJobs, errors };
  if (!result.ok) throw new Error(`Workflow vault & dual-mode hygiene check failed:\n  - ${result.errors.join('\n  - ')}`);
  return result;
}
