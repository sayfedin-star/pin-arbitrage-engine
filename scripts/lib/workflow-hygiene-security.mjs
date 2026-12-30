/**
 * scripts/lib/workflow-hygiene-security.mjs
 *
 * Static CI/CD supply-chain, workflow security, and Iron Gate G4 invariants (`<= 400 NL`, 0 SCCs):
 *   1. 40-char lowercase SHA pinning on every non-local `uses:` across workflows & actions.
 *   2. `persist-credentials: false` on every `actions/checkout` step.
 *   3. Explicit top-level `permissions: contents: read` with zero dangerous write scopes.
 *   4. Zero `pull_request_target` / `workflow_run` triggers & zero `${{ ... }}` inside `run:` blocks.
 *   5. Iron Gate G4: zero curl/wget argv secrets, CR/LF-sanitized `::add-mask::`, reusable
 *      `.github/actions/mask-inputs/{action.yml,mask.sh}` validation (when present), and mandatory
 *      `NEWBORN_PIN_IDS`, `DISPATCH_LEASE_TOKEN`, and `TARGET_KEYWORD` masking via `mask.sh` or `_mask`.
 *   6. Unified worker concurrency, safe `URLSearchParams` event encoding, and zero hardcoded machine IDs.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  FORBIDDEN_TOJSON_EXPR_RE, HARDCODED_MACHINE_ID_RE, splitJobSteps, normalizeStepLines,
  parseYamlFlowMappingEntries, scanYamlSectionEntries, hasYamlKeyInSection, unquoteScalar
} from './workflow-hygiene-rules.mjs';
import {
  extractRunBlocks, checkRunBlockCurlAllowlist, checkStepCurlEnvContext
} from './workflow-hygiene-curl-allowlist.mjs';

const SHA_PINNED_USES_RE = /^[^@\s]+@[0-9a-f]{40}$/;
const CRLF_TR_SANITIZE_RE = /tr\s+-d\s+['"](?:\\r\\n|\\n\\r)['"]/;
const ASSIGN_LHS_RE = /(?:^|\{\s*)(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;
const SHELL_VAR_REF_RE = /\$\{?([A-Za-z0-9_]+)\}?/g;
const DISPATCH_LEASE_INPUT_RE = /\b(?:github\s*(?:\.\s*event|\[\s*['"]event['"]\s*\])\s*(?:\.\s*inputs|\[\s*['"]inputs['"]\s*\])|inputs)\s*(?:\.\s*dispatch_lease_token\b|\[\s*['"]dispatch_lease_token['"]\s*\])/i;
const SAFE_JQ_DISPATCH_LEASE_RE = /\bjq\s+-r\s+['"]\.inputs\.dispatch_lease_token(?:\s*\/\/\s*(?:""|''))?['"]\s+["']?\$\{?GITHUB_EVENT_PATH\}?["']?/g;
const SOURCES_MASK_SH_RE = /(?:^|[;\n])\s*(?:source|\.)\s+['"]?\.\/\.github\/actions\/mask-inputs\/mask\.sh['"]?(?:\s|$|;)/;
const FORBIDDEN_PERM_WRITE_SCOPES = new Set(['actions', 'packages', 'id-token', 'contents', 'security-events', 'statuses', 'deployments']);
const UNIFIED_CONCURRENCY_WORKFLOWS = new Set([
  'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'taxonomy-harvester.yml', 'related-pins-crawler.yml'
]);
const DISJOINT_CONCURRENCY_TOKEN_RE = /global-all|inputs\.(?:run_id|folder_id|intake_batch_id|cluster_id|keyword_id|target_keyword|target_account|mode)\b|github\.run_id\b/;

const isBlockScalarHeader = (val) => /^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(String(val || '').replace(/\s+#.*$/, '').trim());
const hasGhaExpression = (text) => { const s = String(text || ''); const i = s.indexOf('${{'); return i !== -1 && s.indexOf('}}', i + 3) !== -1; };

function collectNonRunUsesRefs(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const refs = [];
  for (let i = 0; i < lines.length; i++) {
    const runMatch = lines[i].match(/^( *(?:-\s+)?)run:(.*)$/);
    if (runMatch) {
      const keyIndent = runMatch[1].length;
      const stripped = runMatch[2].replace(/\s+#.*$/, '').trim();
      if (!stripped || isBlockScalarHeader(stripped)) {
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || (lines[j].match(/^( *)/)?.[1]?.length ?? 0) > keyIndent)) j++;
        i = j - 1;
      }
      continue;
    }
    const usesMatch = lines[i].match(/^\s*(?:-\s+)?uses:[ \t]*(\S.*)$/);
    if (!usesMatch) continue;
    const ref = unquoteScalar(usesMatch[1]);
    if (ref) refs.push({ line: i + 1, ref });
  }
  return refs;
}

function checkForbiddenToJsonSerialization(label, yamlText, errors) {
  if (FORBIDDEN_TOJSON_EXPR_RE.test(String(yamlText || '').replace(/^\s*#.*$/gm, ''))) {
    errors.push(`${label}: [Gate G4] forbidden toJSON(secrets|inputs|github.event) serialization — leaks secrets/inputs into logs or env.`);
  }
}

function checkWorkflowDispatchLeaseTokenLeaks(fileName, yamlText, errors) {
  const kept = [];
  let [inOn, inDispatch, inDispatchInputs, inRunIndent] = [false, false, false, -1];
  for (const line of String(yamlText || '').split('\n')) {
    if (inRunIndent !== -1 && line.trim() && (line.match(/^( *)/)?.[1]?.length ?? 0) <= inRunIndent) inRunIndent = -1;
    if (!inOn) { if (/^on:\s*(?:#.*)?$/.test(line)) inOn = true; }
    else if (/^\S/.test(line)) [inOn, inDispatch, inDispatchInputs] = [false, false, false];
    else if (!inDispatch) { if (/^  workflow_dispatch:\s*(?:#.*)?$/.test(line)) inDispatch = true; }
    else if (/^  [a-zA-Z0-9_-]+:/.test(line)) [inDispatch, inDispatchInputs] = [false, false];
    else if (!inDispatchInputs) { if (/^    inputs:\s*(?:#.*)?$/.test(line)) inDispatchInputs = true; }
    else if (/^    \S/.test(line)) inDispatchInputs = false;

    if ((inDispatchInputs && !hasGhaExpression(line)) || /^\s*#/.test(line)) continue;
    const runStart = line.match(/^( *(?:-\s+)?)run:(.*)$/);
    if (runStart) {
      const stripped = runStart[2].replace(/\s+#.*$/, '').trim();
      if (!stripped || isBlockScalarHeader(stripped)) inRunIndent = runStart[1].length;
    }
    kept.push((inRunIndent !== -1 || runStart) && !hasGhaExpression(line) ? line.replace(SAFE_JQ_DISPATCH_LEASE_RE, '') : line);
  }
  if (DISPATCH_LEASE_INPUT_RE.test(kept.join('\n'))) {
    errors.push(`${fileName}: [Gate G4] forbidden DISPATCH_LEASE_TOKEN / inputs.dispatch_lease_token reference in workflow (exposes lease token in run-name/env/logs) — read from $GITHUB_EVENT_PATH via mask.sh or jq + _mask.`);
  }
}

function splitCompositeActionSteps(actionYml) {
  const steps = [];
  let [inSteps, cur] = [false, null];
  for (const line of String(actionYml || '').split('\n')) {
    if (!inSteps) { if (/^  steps:\s*(?:#.*)?$/.test(line)) inSteps = true; continue; }
    if (/^  [a-zA-Z0-9_-]+:/.test(line) || /^\S/.test(line)) break;
    if (/^    -\s/.test(line)) { cur = [line]; steps.push(cur); continue; }
    if (cur) cur.push(line);
  }
  return steps;
}

function checkRunBlockAddMask(label, block, errors) {
  if (!block.text.includes('::add-mask::')) return;
  const bLines = block.text.split('\n');
  const hasUnsafeMask = bLines.some((bl, idx) => {
    const maskPos = bl.indexOf('::add-mask::');
    if (maskPos === -1) return false;
    const prev = [...bLines.slice(Math.max(0, idx - 2), idx), bl.slice(0, maskPos)].join('\n');
    const afterMask = bl.slice(maskPos);
    if (!CRLF_TR_SANITIZE_RE.test(prev)) return true;
    const sanitizedVars = new Set();
    for (const stmt of prev.split(/[;\n]/)) {
      if (!CRLF_TR_SANITIZE_RE.test(stmt)) continue;
      const m = stmt.trim().match(ASSIGN_LHS_RE);
      if (m) sanitizedVars.add(m[1]);
    }
    const refs = [...afterMask.matchAll(SHELL_VAR_REF_RE)].map((m) => m[1]);
    if (refs.some((v) => /^\d+$/.test(v) || !sanitizedVars.has(v))) return true;
    return /\$\(/.test(afterMask) && !CRLF_TR_SANITIZE_RE.test(afterMask);
  });
  if (hasUnsafeMask) errors.push(`${label}:${block.startLine}: ::add-mask:: step must strip CR/LF via tr -d '\\r\\n' before masking values.`);
}

function findForbiddenTriggers(yamlText) {
  const found = new Set();
  let inOn = false;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inOn) {
      const inlineOn = line.match(/^on:[ \t]*(\S.*)$/);
      if (inlineOn && !inlineOn[1].trim().startsWith('#')) {
        if (/\bpull_request_target\b/.test(inlineOn[1])) found.add('pull_request_target');
        if (/\bworkflow_run\b/.test(inlineOn[1])) found.add('workflow_run');
        break;
      }
      if (/^on:\s*(?:#.*)?$/.test(line)) inOn = true;
      continue;
    }
    if (/^\S/.test(line)) break;
    if (/^  (?:-\s*)?['"]?pull_request_target['"]?\s*(?::|$|#)/.test(line)) found.add('pull_request_target');
    if (/^  (?:-\s*)?['"]?workflow_run['"]?\s*(?::|$|#)/.test(line)) found.add('workflow_run');
  }
  return [...found];
}

function checkWorkflowPermissions(fileName, wfHeaderLines, jobs, errors) {
  const headerText = wfHeaderLines.join('\n');
  if (/^permissions:\s*['"]?write-all['"]?\s*(?:#.*)?$/m.test(headerText) || /^permissions:\s*\{[^}]*:\s*write\b/im.test(headerText)) {
    errors.push(`${fileName}: forbidden top-level write/write-all permissions.`);
  }
  if (!hasYamlKeyInSection(wfHeaderLines, 0, 'permissions', 'contents', /^['"]?read['"]?$/)) {
    errors.push(`${fileName}: must declare explicit top-level permissions with contents: read.`);
  }
  for (const [scope, val] of scanYamlSectionEntries(wfHeaderLines, 0, 'permissions')) {
    if (unquoteScalar(val).toLowerCase() === 'write' && FORBIDDEN_PERM_WRITE_SCOPES.has(scope)) {
      errors.push(`${fileName}: forbidden top-level write permission "${scope}: write".`);
    }
  }
  for (const [jobId, jobLines] of jobs.entries()) {
    const { headerLines } = splitJobSteps(jobLines);
    const hText = headerLines.join('\n');
    if (/^\s*permissions:\s*['"]?write-all['"]?\s*(?:#.*)?$/m.test(hText) || /^\s*permissions:\s*\{[^}]*:\s*write\b/im.test(hText)) {
      errors.push(`${fileName} [job:${jobId}]: forbidden job-level write/write-all permissions.`);
    }
    for (const [scope, val] of scanYamlSectionEntries(headerLines, 4, 'permissions')) {
      if (unquoteScalar(val).toLowerCase() === 'write' && FORBIDDEN_PERM_WRITE_SCOPES.has(scope)) {
        errors.push(`${fileName} [job:${jobId}]: forbidden job-level write permission "${scope}: write".`);
      }
    }
  }
}

function checkEnvEntriesForDispatchLeaseLeak(label, envEntries, errors) {
  for (const [k, v] of envEntries) {
    if (k === 'DISPATCH_LEASE_TOKEN' || DISPATCH_LEASE_INPUT_RE.test(v)) {
      errors.push(`${label}: [Gate G4] forbidden DISPATCH_LEASE_TOKEN / inputs.dispatch_lease_token in env: (exposes token in step header) — read from $GITHUB_EVENT_PATH via mask.sh or jq + _mask.`);
      return;
    }
  }
}

export function checkActionManifestSecurity(label, actionYml, errors) {
  const text = String(actionYml || '');
  if (!text.trim()) return;
  checkForbiddenToJsonSerialization(label, text, errors);
  for (const { line, ref } of collectNonRunUsesRefs(text)) {
    if (!ref.startsWith('./') && !SHA_PINNED_USES_RE.test(ref)) {
      errors.push(`${label}:${line}: unpinned third-party uses "${ref}" — must pin a 40-char lowercase hex commit SHA.`);
    }
  }
  for (const block of extractRunBlocks(text)) {
    if (hasGhaExpression(block.text)) errors.push(`${label}:${block.startLine}: forbidden \${{ ... }} interpolation inside run: block — pass via step env:.`);
    checkRunBlockCurlAllowlist(label, block, errors);
    checkRunBlockAddMask(label, block, errors);
  }
  for (const stepLines of splitCompositeActionSteps(text)) checkStepCurlEnvContext(label, stepLines, errors);
}

export function checkMaskInputsActionHygiene(rootDir, errors) {
  const maskDir = path.join(path.resolve(rootDir), '.github', 'actions', 'mask-inputs');
  if (!fs.existsSync(maskDir)) return;
  const actionPath = path.join(maskDir, 'action.yml');
  const scriptPath = path.join(maskDir, 'mask.sh');
  if (!fs.existsSync(actionPath)) {
    errors.push('.github/actions/mask-inputs/action.yml: [Gate G4] missing composite action manifest.');
  } else {
    const act = fs.readFileSync(actionPath, 'utf8');
    if (!/^\s*using:\s*['"]?composite['"]?\s*(?:#.*)?$/m.test(act)) errors.push(".github/actions/mask-inputs/action.yml: [Gate G4] must declare runs.using: 'composite'.");
    if (!/\bmask\.sh\b/.test(act)) errors.push('.github/actions/mask-inputs/action.yml: [Gate G4] must invoke mask.sh.');
    if (/\bGITHUB_ENV\b/.test(act)) errors.push('.github/actions/mask-inputs/action.yml: [Gate G4] must NEVER write inputs to $GITHUB_ENV.');
  }
  if (!fs.existsSync(scriptPath)) {
    errors.push('.github/actions/mask-inputs/mask.sh: [Gate G4] missing shared bash masking library.');
    return;
  }
  const rawBuf = fs.readFileSync(scriptPath);
  if (rawBuf.includes(0x0d)) errors.push('.github/actions/mask-inputs/mask.sh: [Gate G4] forbidden CRLF line endings.');
  if (rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) errors.push('.github/actions/mask-inputs/mask.sh: [Gate G4] forbidden UTF-8 BOM.');
  const sh = rawBuf.toString('utf8');
  const nlCount = (sh.match(/\n/g) || []).length;
  if (nlCount > 110) errors.push(`.github/actions/mask-inputs/mask.sh: [Gate G4] exceeds 110 NL ceiling (got ${nlCount}).`);
  if (hasGhaExpression(sh)) errors.push('.github/actions/mask-inputs/mask.sh: [Gate G4] forbidden ${{ ... }} expression inside mask.sh.');
  if (/\bGITHUB_ENV\b/.test(sh)) errors.push('.github/actions/mask-inputs/mask.sh: [Gate G4] must NEVER write inputs to $GITHUB_ENV.');
  checkRunBlockCurlAllowlist('.github/actions/mask-inputs/mask.sh', { startLine: 1, text: sh }, errors);
  checkRunBlockAddMask('.github/actions/mask-inputs/mask.sh', { startLine: 1, text: sh }, errors);
  for (const [re, desc] of [
    [/^\s*_mask\s*\(\)\s*\{/m, '_mask() helper'], [CRLF_TR_SANITIZE_RE, "tr -d '\\r\\n' sanitization"],
    [/IFS=','/, "IFS=',' CSV token masking"], [/^\s*pae_mask_csv_var\s*\(\)\s*\{/m, 'pae_mask_csv_var()'],
    [/^\s*pae_read_and_mask_event_input\s*\(\)\s*\{/m, 'pae_read_and_mask_event_input()'],
    [/\bjq\s+-r\b[\s\S]*GITHUB_EVENT_PATH/, 'jq -r reading $GITHUB_EVENT_PATH']
  ]) {
    if (!re.test(sh)) errors.push(`.github/actions/mask-inputs/mask.sh: [Gate G4] missing required ${desc}.`);
  }
}

function checkConcurrencyQueueMax(label, concEntries, errors) {
  const normCancel = unquoteScalar(concEntries.find(([k]) => k === 'cancel-in-progress')?.[1] || '').toLowerCase();
  const normQueue = unquoteScalar(concEntries.find(([k]) => k === 'queue')?.[1] || '').toLowerCase();
  if (normQueue === 'max' && normCancel !== 'false') {
    errors.push(`${label}: [Gate G4] forbidden concurrency combination queue: max with cancel-in-progress: ${normCancel || 'unset'} (queue: max requires cancel-in-progress: false).`);
  }
  return { normCancel, normQueue };
}

export function checkWorkflowSecurityHardening(fileName, yamlText, jobs, wfHeaderLines, errors) {
  const text = String(yamlText || '');
  checkForbiddenToJsonSerialization(fileName, text, errors);
  checkWorkflowDispatchLeaseTokenLeaks(fileName, text, errors);
  for (const { line, ref } of collectNonRunUsesRefs(text)) {
    if (!ref.startsWith('./') && !SHA_PINNED_USES_RE.test(ref)) {
      errors.push(`${fileName}:${line}: unpinned third-party uses "${ref}" — must pin a 40-char lowercase hex commit SHA.`);
    }
  }
  for (const trig of findForbiddenTriggers(text)) errors.push(`${fileName}: forbidden workflow trigger "${trig}" (pull_request_target and workflow_run are banned).`);
  checkWorkflowPermissions(fileName, wfHeaderLines, jobs, errors);
  checkEnvEntriesForDispatchLeaseLeak(fileName, scanYamlSectionEntries(wfHeaderLines, 0, 'env'), errors);

  for (const block of extractRunBlocks(text)) {
    if (hasGhaExpression(block.text)) errors.push(`${fileName}:${block.startLine}: forbidden \${{ ... }} interpolation inside run: block — pass via step env:.`);
    checkRunBlockCurlAllowlist(fileName, block, errors);
    checkRunBlockAddMask(fileName, block, errors);
  }

  for (const [jobId, jobLines] of jobs.entries()) {
    const { headerLines, steps } = splitJobSteps(jobLines);
    checkEnvEntriesForDispatchLeaseLeak(`${fileName} [job:${jobId}]`, scanYamlSectionEntries(headerLines, 4, 'env'), errors);
    checkConcurrencyQueueMax(`${fileName} [job:${jobId}]`, scanYamlSectionEntries(headerLines, 4, 'concurrency'), errors);
    for (const stepLines of steps) {
      const stepText = stepLines.join('\n');
      const norm = normalizeStepLines(stepLines);
      const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      const stepEnv = scanYamlSectionEntries(norm, secIndent, 'env');
      const flowStep = stepLines[0].match(/^\s*-\s*(\{.*)$/);
      if (flowStep) {
        const envPair = parseYamlFlowMappingEntries(flowStep[1]).find(([k]) => k === 'env');
        if (envPair) stepEnv.push(...parseYamlFlowMappingEntries(envPair[1]));
      }
      checkEnvEntriesForDispatchLeaseLeak(`${fileName} [job:${jobId}]`, stepEnv, errors);
      checkStepCurlEnvContext(`${fileName} [job:${jobId}]`, stepLines, errors);
      if (/^\s*(?:-\s*)?uses:\s*['"]?actions\/checkout@/m.test(stepText) && !hasYamlKeyInSection(norm, secIndent, 'with', 'persist-credentials', /^['"]?false['"]?$/)) {
        errors.push(`${fileName} [job:${jobId}]: actions/checkout step must set with.persist-credentials: false.`);
      }
    }
  }

  const concEntries = scanYamlSectionEntries(wfHeaderLines, 0, 'concurrency');
  const concGroup = concEntries.find(([k]) => k === 'group')?.[1] || '';
  const { normCancel, normQueue } = checkConcurrencyQueueMax(fileName, concEntries, errors);
  if (fileName === 'overnight-orchestrator.yml' && (normCancel !== 'false' || normQueue !== 'max')) {
    errors.push('overnight-orchestrator.yml: concurrency must set cancel-in-progress: false and queue: max.');
  }
  if (fileName === 'newborn-hunter.yml') {
    if (/inputs\.run_id\b|github\.run_id\b/.test(concGroup)) errors.push('newborn-hunter.yml: concurrency.group must NOT key on inputs.run_id or github.run_id.');
    if (/inputs\.run_mode\b/.test(concGroup)) errors.push('newborn-hunter.yml: concurrency.group must NOT reference undeclared inputs.run_mode (use inputs.concurrency_scope).');
    if (!/\binputs\.workspace_id\b/.test(concGroup)) errors.push('newborn-hunter.yml: concurrency.group must scope per workspace via inputs.workspace_id.');
    if (!/\binputs\.concurrency_scope\s*==\s*'scheduled_rehunt'\s*&&\s*'rehunt'\s*\|\|\s*'manual'/.test(concGroup)) {
      errors.push("newborn-hunter.yml: concurrency.group must separate bounded manual vs rehunt lanes via inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual'.");
    }
    if (normCancel !== 'false') errors.push('newborn-hunter.yml: concurrency must set cancel-in-progress: false.');
    if (normQueue !== 'max') errors.push('newborn-hunter.yml: concurrency must set queue: max.');
    const fleetLines = jobs.get('hunter-fleet');
    if (fleetLines) {
      for (const stepLines of splitJobSteps(fleetLines).steps) {
        const norm = normalizeStepLines(stepLines);
        const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
        if (scanYamlSectionEntries(norm, secIndent, 'env').some(([k]) => k === 'NEWBORN_PIN_IDS')) {
          const runText = extractRunBlocks(norm.join('\n')).map((b) => b.text).join('\n');
          const hasInline = /_mask\s+"?\$\{?NEWBORN_PIN_IDS\}?"?/.test(runText);
          const hasLib = SOURCES_MASK_SH_RE.test(runText) && /\bpae_mask_csv_var\s+['"]?NEWBORN_PIN_IDS['"]?\b/.test(runText);
          if (!hasInline && !hasLib) errors.push('newborn-hunter.yml [job:hunter-fleet]: [Gate G4] NEWBORN_PIN_IDS must be masked via mask.sh (pae_mask_csv_var) or _mask before executing scripts/newborn-fleet.mjs.');
        }
      }
    }
  }
  if (UNIFIED_CONCURRENCY_WORKFLOWS.has(fileName)) {
    if (!concGroup || DISJOINT_CONCURRENCY_TOKEN_RE.test(concGroup)) errors.push(`${fileName}: concurrency.group must be unified per workflow+ref (no disjoint global-all or per-input splits).`);
    if (normCancel !== 'false') errors.push(`${fileName}: concurrency must set cancel-in-progress: false.`);
    if (normQueue !== 'max') errors.push(`${fileName}: concurrency must set queue: max.`);
  }
  if (fileName === 'related-pins-crawler.yml') {
    for (const jobId of ['check-seeds', 'crawl-seeds', 'consolidate']) {
      const runBlock = extractRunBlocks((jobs.get(jobId) || []).join('\n')).find((b) => /scripts\/cluster-intelligence\.mjs/.test(b.text));
      if (!runBlock) continue;
      const hasInline = /DISPATCH_LEASE_TOKEN="\$\(jq -r '\.inputs\.dispatch_lease_token \/\/ ""' "\$GITHUB_EVENT_PATH"/.test(runBlock.text) &&
        CRLF_TR_SANITIZE_RE.test(runBlock.text) && /_mask\s+"?\$\{?DISPATCH_LEASE_TOKEN\}?"?/.test(runBlock.text) && /\bexport\s+DISPATCH_LEASE_TOKEN\b/.test(runBlock.text);
      const hasLib = SOURCES_MASK_SH_RE.test(runBlock.text) && /\bpae_read_and_mask_event_input\s+['"]?dispatch_lease_token['"]?\s+['"]?DISPATCH_LEASE_TOKEN['"]?(?:\s|$|;)/.test(runBlock.text);
      if (!hasInline && !hasLib) errors.push(`related-pins-crawler.yml [job:${jobId}]: [Gate G4] must read DISPATCH_LEASE_TOKEN from $GITHUB_EVENT_PATH via mask.sh (pae_read_and_mask_event_input) or jq + _mask + export.`);
    }
  }
  if (fileName === 'keyword-intelligence-velocity.yml') {
    for (const jobId of ['dispatch', 'phase1a-serp', 'phase1b-velocity', 'consolidate']) {
      const runBlock = extractRunBlocks((jobs.get(jobId) || []).join('\n')).find((b) => /scripts\/keyword-(?:fleet|velocity-crawler)\.mjs/.test(b.text));
      if (!runBlock) continue;
      const hasInline = runBlock.text.includes('::add-mask::') && /IFS=','/.test(runBlock.text) && /_mask\s+"?\$\{?TARGET_KEYWORD\}?"?/.test(runBlock.text);
      const hasLib = SOURCES_MASK_SH_RE.test(runBlock.text) && /\bpae_read_and_mask_event_input\s+['"]?target_keyword['"]?\s+['"]?TARGET_KEYWORD['"]?(?:[ \t]+['"]?csv['"]?)?[ \t]*(?:$|;|#|\r?\n)/.test(runBlock.text);
      if (!hasInline && !hasLib) {
        errors.push(`keyword-intelligence-velocity.yml [job:${jobId}]: [Gate G4] TARGET_KEYWORD must mask individual CSV tokens via mask.sh (pae_read_and_mask_event_input ... csv) or sanitized _mask (IFS=',').`);
      }
    }
  }
  if (fileName === 'taxonomy-harvester.yml') {
    const finText = (jobs.get('finalize-and-notify') || []).join('\n');
    if (/event:\s*['"]mode=\$\{\{/.test(finText)) errors.push('taxonomy-harvester.yml [job:finalize-and-notify]: raw event query string interpolation is forbidden — encode via URLSearchParams.');
    if (finText.includes('taxonomy_auto_resume') && !finText.includes('URLSearchParams')) errors.push('taxonomy-harvester.yml [job:finalize-and-notify]: taxonomy_auto_resume event must be URL-encoded via URLSearchParams.');
  }
}

function walkTextFilesRecursive(dirPath, extRe, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== '.git') walkTextFilesRecursive(full, extRe, out); }
    else if (entry.isFile() && extRe.test(entry.name)) out.push(full);
  }
  return out;
}

export function checkInstaboxHardcodedMachineId(rootDir, errors) {
  const absRoot = path.resolve(rootDir);
  const scanFile = (fullPath, tag) => {
    if (!fs.existsSync(fullPath)) return;
    const rel = path.relative(absRoot, fullPath).replace(/\\/g, '/');
    if (HARDCODED_MACHINE_ID_RE.test(fs.readFileSync(fullPath, 'utf8'))) errors.push(`${rel}: hardcoded production machine ID is forbidden (${tag}).`);
  };
  const instaboxDir = path.join(absRoot, 'scripts', 'instabox');
  if (fs.existsSync(instaboxDir)) {
    for (const entry of fs.readdirSync(instaboxDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|sh)$/.test(entry.name)) scanFile(path.join(instaboxDir, entry.name), 'P3-10');
    }
  }
  for (const filePath of walkTextFilesRecursive(path.join(absRoot, 'workers', 'wake-shield'), /\.(?:mjs|js|ts|toml|json)$/i)) scanFile(filePath, 'PR38-P4');
}
