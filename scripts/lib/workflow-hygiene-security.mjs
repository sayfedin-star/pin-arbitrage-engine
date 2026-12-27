/**
 * scripts/lib/workflow-hygiene-security.mjs
 *
 * Static CI/CD supply-chain, workflow security, and Iron Gate G4 invariants (`<= 415 NL`, 0 SCCs):
 *   1. 40-char lowercase SHA pinning on every non-local `uses:` across workflows & actions.
 *   2. `persist-credentials: false` on every `actions/checkout` step.
 *   3. Explicit top-level `permissions: contents: read` with zero dangerous write scopes.
 *   4. Zero `pull_request_target` / `workflow_run` triggers.
 *   5. Zero `${{ ... }}` interpolation inside `run:` blocks across workflows & actions.
 *   6. Iron Gate G4:
 *      - Zero secrets / Bearer / auth headers in `curl` argv across workflows & actions.
 *      - Generalized `::add-mask::` CR/LF sanitization (every masked variable bound via `tr -d '\r\n'`).
 *      - `DISPATCH_LEASE_TOKEN` no-env / `$GITHUB_EVENT_PATH` jq + `_mask` + export lock &
 *        `NEWBORN_PIN_IDS` `_mask` defense-in-depth lock.
 *   7. Unified worker concurrency (zero `inputs.run_id`, zero disjoint `global-all` splits) &
 *      safe `URLSearchParams` event encoding in `taxonomy-harvester.yml`.
 *   8. Zero blacklisted production InstaBox machine ID in `scripts/instabox/*.mjs` & `workers/wake-shield/**`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  HARDCODED_MACHINE_ID_RE,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  hasYamlKeyInSection,
  unquoteScalar
} from './workflow-hygiene-rules.mjs';

const SHA_PINNED_USES_RE = /^[^@\s]+@[0-9a-f]{40}$/;
const CRLF_TR_SANITIZE_RE = /tr\s+-d\s+['"](?:\\r\\n|\\n\\r)['"]/;
const ASSIGN_LHS_RE = /(?:^|\{\s*)(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;
const SHELL_VAR_REF_RE = /\$\{?([A-Za-z0-9_]+)\}?/g;
const CURL_FORBIDDEN_AUTH_RE = /(?:authorization\s*:\s*(?:bearer|basic|token|digest)\b|\b(?:x-api-key|x-pae-edge-auth|cf-access-client-secret|cf-access-client-id)\s*:|(?:^|\s)(?:--oauth2-bearer|--user|--proxy-user|-[uU])(?:\s|=|$))/i;
const CURL_FORBIDDEN_SECRET_VAR_RE = /\$\{?[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|WEBHOOK|COOKIE|DATABASE_URL|MACHINE_ID)[A-Z0-9_]*\}?/;
const DISPATCH_LEASE_INPUT_RE = /\binputs\.dispatch_lease_token\b/;
const FORBIDDEN_PERM_WRITE_SCOPES = new Set(['actions', 'packages', 'id-token', 'contents', 'security-events', 'statuses', 'deployments']);
const UNIFIED_CONCURRENCY_WORKFLOWS = new Set([
  'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'taxonomy-harvester.yml', 'related-pins-crawler.yml'
]);
const DISJOINT_CONCURRENCY_TOKEN_RE = /global-all|inputs\.(?:run_id|folder_id|intake_batch_id|cluster_id|keyword_id|target_keyword|target_account|mode)\b|github\.run_id\b/;

function isBlockScalarHeader(val) {
  return /^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(String(val || '').replace(/\s+#.*$/, '').trim());
}

function extractRunBlocks(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^( *(?:-\s+)?)run:(.*)$/);
    if (!m) continue;
    const keyIndent = m[1].length;
    const rawInline = m[2].trim();
    const startLine = i + 1;
    const stripped = rawInline.replace(/\s+#.*$/, '').trim();
    if (!stripped || isBlockScalarHeader(stripped)) {
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { bodyLines.push(''); j++; continue; }
        const ind = next.match(/^( *)/)?.[1]?.length ?? 0;
        if (ind <= keyIndent) break;
        bodyLines.push(next);
        j++;
      }
      blocks.push({ startLine, text: bodyLines.join('\n') });
      i = j - 1;
    } else {
      const parts = [rawInline];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim() || /^\s*#/.test(next)) { j++; continue; }
        const ind = next.match(/^( *)/)?.[1]?.length ?? 0;
        if (ind <= keyIndent || /^ *[A-Za-z0-9_-]+:\s*/.test(next) || /^ *-\s/.test(next)) break;
        parts.push(next);
        j++;
      }
      blocks.push({ startLine, text: parts.join('\n') });
      i = j - 1;
    }
  }
  return blocks;
}

function hasGhaExpression(text) {
  const s = String(text || '');
  const idx = s.indexOf('${{');
  return idx !== -1 && s.indexOf('}}', idx + 3) !== -1;
}

function collectNonRunUsesRefs(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const refs = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const runMatch = line.match(/^( *(?:-\s+)?)run:(.*)$/);
    if (runMatch) {
      const keyIndent = runMatch[1].length;
      const stripped = runMatch[2].replace(/\s+#.*$/, '').trim();
      if (!stripped || isBlockScalarHeader(stripped)) {
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j];
          if (!next.trim()) { j++; continue; }
          const ind = next.match(/^( *)/)?.[1]?.length ?? 0;
          if (ind <= keyIndent) break;
          j++;
        }
        i = j - 1;
      }
      continue;
    }
    const usesMatch = line.match(/^\s*(?:-\s+)?uses:[ \t]*(\S.*)$/);
    if (!usesMatch) continue;
    const ref = unquoteScalar(usesMatch[1]);
    if (ref) refs.push({ line: i + 1, ref });
  }
  return refs;
}

function checkRunBlockCurlSecrets(label, block, errors) {
  const unfolded = String(block.text || '').replace(/\\\r?\n/g, ' ');
  for (const rawLine of unfolded.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const segment of trimmed.split(/&&|\|\||[;|]/)) {
      const cmd = segment.trim();
      if (/^(?:echo|printf)\b/.test(cmd)) continue;
      const curlIdx = cmd.search(/\bcurl(?:\s|$)/);
      if (curlIdx === -1) continue;
      const curlArgv = cmd.slice(curlIdx);
      if (CURL_FORBIDDEN_AUTH_RE.test(curlArgv) || CURL_FORBIDDEN_SECRET_VAR_RE.test(curlArgv)) {
        errors.push(`${label}:${block.startLine}: [Gate G4] forbidden secret/auth header in curl argv — use a bare-Node script reading process.env instead.`);
        return;
      }
    }
  }
}

function checkRunBlockAddMask(label, block, errors) {
  if (!block.text.includes('::add-mask::')) return;
  const bLines = block.text.split('\n');
  const hasUnsafeMask = bLines.some((bl, idx) => {
    const maskPos = bl.indexOf('::add-mask::');
    if (maskPos === -1) return false;
    const beforeMask = bl.slice(0, maskPos);
    const afterMask = bl.slice(maskPos);
    const prev = [...bLines.slice(Math.max(0, idx - 2), idx), beforeMask].join('\n');
    if (!CRLF_TR_SANITIZE_RE.test(prev)) return true;
    const sanitizedVars = new Set();
    for (const stmt of prev.split(/[;\n]/)) {
      if (!CRLF_TR_SANITIZE_RE.test(stmt)) continue;
      const m = stmt.trim().match(ASSIGN_LHS_RE);
      if (m) sanitizedVars.add(m[1]);
    }
    const refs = [...afterMask.matchAll(SHELL_VAR_REF_RE)].map((m) => m[1]);
    if (refs.some((v) => /^\d+$/.test(v) || !sanitizedVars.has(v))) return true;
    if (/\$\(/.test(afterMask) && !CRLF_TR_SANITIZE_RE.test(afterMask)) return true;
    return false;
  });
  if (hasUnsafeMask) {
    errors.push(`${label}:${block.startLine}: ::add-mask:: step must strip CR/LF via tr -d '\\r\\n' before masking values.`);
  }
}

function findForbiddenTriggers(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const found = new Set();
  let inOn = false;
  for (const line of lines) {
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
    const cleanVal = unquoteScalar(val).toLowerCase();
    if (cleanVal === 'write' && FORBIDDEN_PERM_WRITE_SCOPES.has(scope)) {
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
      const cleanVal = unquoteScalar(val).toLowerCase();
      if (cleanVal === 'write' && FORBIDDEN_PERM_WRITE_SCOPES.has(scope)) {
        errors.push(`${fileName} [job:${jobId}]: forbidden job-level write permission "${scope}: write".`);
      }
    }
  }
}

function checkEnvEntriesForDispatchLeaseLeak(label, envEntries, errors) {
  for (const [k, v] of envEntries) {
    if (k === 'DISPATCH_LEASE_TOKEN' || DISPATCH_LEASE_INPUT_RE.test(v)) {
      errors.push(`${label}: [Gate G4] forbidden DISPATCH_LEASE_TOKEN / inputs.dispatch_lease_token in env: (exposes token in step header) — read from $GITHUB_EVENT_PATH via jq and mask via _mask.`);
      return;
    }
  }
}

export function checkActionManifestSecurity(label, actionYml, errors) {
  const text = String(actionYml || '');
  if (!text.trim()) return;
  for (const { line, ref } of collectNonRunUsesRefs(text)) {
    if (!ref.startsWith('./') && !SHA_PINNED_USES_RE.test(ref)) {
      errors.push(`${label}:${line}: unpinned third-party uses "${ref}" — must pin a 40-char lowercase hex commit SHA.`);
    }
  }
  for (const block of extractRunBlocks(text)) {
    if (hasGhaExpression(block.text)) {
      errors.push(`${label}:${block.startLine}: forbidden \${{ ... }} interpolation inside run: block — pass via step env:.`);
    }
    checkRunBlockCurlSecrets(label, block, errors);
    checkRunBlockAddMask(label, block, errors);
  }
}

export function checkWorkflowSecurityHardening(fileName, yamlText, jobs, wfHeaderLines, errors) {
  const text = String(yamlText || '');
  for (const { line, ref } of collectNonRunUsesRefs(text)) {
    if (!ref.startsWith('./') && !SHA_PINNED_USES_RE.test(ref)) {
      errors.push(`${fileName}:${line}: unpinned third-party uses "${ref}" — must pin a 40-char lowercase hex commit SHA.`);
    }
  }
  for (const trig of findForbiddenTriggers(text)) {
    errors.push(`${fileName}: forbidden workflow trigger "${trig}" (pull_request_target and workflow_run are banned).`);
  }
  checkWorkflowPermissions(fileName, wfHeaderLines, jobs, errors);
  checkEnvEntriesForDispatchLeaseLeak(fileName, scanYamlSectionEntries(wfHeaderLines, 0, 'env'), errors);

  for (const block of extractRunBlocks(text)) {
    if (hasGhaExpression(block.text)) {
      errors.push(`${fileName}:${block.startLine}: forbidden \${{ ... }} interpolation inside run: block — pass via step env:.`);
    }
    checkRunBlockCurlSecrets(fileName, block, errors);
    checkRunBlockAddMask(fileName, block, errors);
  }

  for (const [jobId, jobLines] of jobs.entries()) {
    const { headerLines, steps } = splitJobSteps(jobLines);
    checkEnvEntriesForDispatchLeaseLeak(`${fileName} [job:${jobId}]`, scanYamlSectionEntries(headerLines, 4, 'env'), errors);
    for (const stepLines of steps) {
      const stepText = stepLines.join('\n');
      const norm = normalizeStepLines(stepLines);
      const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      checkEnvEntriesForDispatchLeaseLeak(`${fileName} [job:${jobId}]`, scanYamlSectionEntries(norm, secIndent, 'env'), errors);
      if (/^\s*(?:-\s*)?uses:\s*['"]?actions\/checkout@/m.test(stepText)) {
        if (!hasYamlKeyInSection(norm, secIndent, 'with', 'persist-credentials', /^['"]?false['"]?$/)) {
          errors.push(`${fileName} [job:${jobId}]: actions/checkout step must set with.persist-credentials: false.`);
        }
      }
    }
  }

  const concEntries = scanYamlSectionEntries(wfHeaderLines, 0, 'concurrency');
  const concGroup = concEntries.find(([k]) => k === 'group')?.[1] || '';
  const concCancel = concEntries.find(([k]) => k === 'cancel-in-progress')?.[1] || '';
  if (fileName === 'newborn-hunter.yml') {
    if (/inputs\.run_id\b|github\.run_id\b/.test(concGroup)) {
      errors.push('newborn-hunter.yml: concurrency.group must NOT key on inputs.run_id or github.run_id.');
    }
    if (/inputs\.run_mode\b/.test(concGroup)) {
      errors.push('newborn-hunter.yml: concurrency.group must NOT reference undeclared inputs.run_mode (use inputs.concurrency_scope).');
    }
    if (!/\binputs\.workspace_id\b/.test(concGroup)) {
      errors.push('newborn-hunter.yml: concurrency.group must scope per workspace via inputs.workspace_id.');
    }
    if (!/\binputs\.concurrency_scope\s*==\s*'scheduled_rehunt'\s*&&\s*'rehunt'\s*\|\|\s*'manual'/.test(concGroup)) {
      errors.push("newborn-hunter.yml: concurrency.group must separate bounded manual vs rehunt lanes via inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual'.");
    }
    if (unquoteScalar(concCancel) !== 'false') {
      errors.push('newborn-hunter.yml: concurrency must set cancel-in-progress: false.');
    }
    const fleetLines = jobs.get('hunter-fleet');
    if (fleetLines) {
      for (const stepLines of splitJobSteps(fleetLines).steps) {
        const norm = normalizeStepLines(stepLines);
        const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
        if (scanYamlSectionEntries(norm, secIndent, 'env').some(([k]) => k === 'NEWBORN_PIN_IDS')) {
          const runText = extractRunBlocks(norm.join('\n')).map((b) => b.text).join('\n');
          if (!/_mask\s+"?\$\{?NEWBORN_PIN_IDS\}?"?/.test(runText)) {
            errors.push('newborn-hunter.yml [job:hunter-fleet]: [Gate G4] NEWBORN_PIN_IDS must be masked via _mask before executing scripts/newborn-fleet.mjs.');
          }
        }
      }
    }
  }
  if (UNIFIED_CONCURRENCY_WORKFLOWS.has(fileName)) {
    if (!concGroup || DISJOINT_CONCURRENCY_TOKEN_RE.test(concGroup)) {
      errors.push(`${fileName}: concurrency.group must be unified per workflow+ref (no disjoint global-all or per-input splits).`);
    }
    if (unquoteScalar(concCancel) !== 'false') {
      errors.push(`${fileName}: concurrency must set cancel-in-progress: false.`);
    }
  }

  if (fileName === 'related-pins-crawler.yml') {
    for (const jobId of ['crawl-seeds', 'consolidate']) {
      const jLines = jobs.get(jobId);
      if (!jLines) continue;
      const runBlock = extractRunBlocks(jLines.join('\n')).find((b) => /scripts\/cluster-intelligence\.mjs/.test(b.text));
      if (!runBlock) continue;
      const hasEventRead = /DISPATCH_LEASE_TOKEN="\$\(jq -r '\.inputs\.dispatch_lease_token \/\/ ""' "\$GITHUB_EVENT_PATH"/.test(runBlock.text) && CRLF_TR_SANITIZE_RE.test(runBlock.text);
      const hasMaskCall = /_mask\s+"?\$\{?DISPATCH_LEASE_TOKEN\}?"?/.test(runBlock.text);
      const hasExport = /\bexport\s+DISPATCH_LEASE_TOKEN\b/.test(runBlock.text);
      if (!hasEventRead || !hasMaskCall || !hasExport) {
        errors.push(`related-pins-crawler.yml [job:${jobId}]: [Gate G4] must read DISPATCH_LEASE_TOKEN from $GITHUB_EVENT_PATH via jq, mask via _mask, and export it.`);
      }
    }
  }
  if (fileName === 'keyword-intelligence-velocity.yml') {
    const consRun = extractRunBlocks((jobs.get('consolidate') || []).join('\n')).find((b) => b.text.includes('::add-mask::'));
    if (consRun && !/IFS=','/.test(consRun.text)) {
      errors.push('keyword-intelligence-velocity.yml [job:consolidate]: ::add-mask:: must also mask individual CSV tokens (IFS=\',\').');
    }
  }
  if (fileName === 'taxonomy-harvester.yml') {
    const finText = (jobs.get('finalize-and-notify') || []).join('\n');
    if (/event:\s*['"]mode=\$\{\{/.test(finText)) {
      errors.push('taxonomy-harvester.yml [job:finalize-and-notify]: raw event query string interpolation is forbidden — encode via URLSearchParams.');
    }
    if (finText.includes('taxonomy_auto_resume') && !finText.includes('URLSearchParams')) {
      errors.push('taxonomy-harvester.yml [job:finalize-and-notify]: taxonomy_auto_resume event must be URL-encoded via URLSearchParams.');
    }
  }
}

function walkTextFilesRecursive(dirPath, extRe, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') walkTextFilesRecursive(full, extRe, out);
    } else if (entry.isFile() && extRe.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function checkInstaboxHardcodedMachineId(rootDir, errors) {
  const absRoot = path.resolve(rootDir);
  const scanFile = (fullPath, tag) => {
    if (!fs.existsSync(fullPath)) return;
    const rel = path.relative(absRoot, fullPath).replace(/\\/g, '/');
    if (HARDCODED_MACHINE_ID_RE.test(fs.readFileSync(fullPath, 'utf8'))) {
      errors.push(`${rel}: hardcoded production machine ID is forbidden (${tag}).`);
    }
  };
  const instaboxDir = path.join(absRoot, 'scripts', 'instabox');
  if (fs.existsSync(instaboxDir)) {
    for (const entry of fs.readdirSync(instaboxDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|sh)$/.test(entry.name)) scanFile(path.join(instaboxDir, entry.name), 'P3-10');
    }
  }
  for (const filePath of walkTextFilesRecursive(path.join(absRoot, 'workers', 'wake-shield'), /\.(?:mjs|js|ts|toml|json)$/i)) {
    scanFile(filePath, 'PR38-P4');
  }
}
