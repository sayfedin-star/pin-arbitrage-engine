/**
 * scripts/lib/workflow-hygiene-security.mjs
 *
 * PR #35 static CI/CD supply-chain and workflow security invariants (`<= 418 NL`, 0 SCCs):
 *   1. 40-char lowercase SHA pinning on every non-local `uses:` across workflows & actions,
 *      plus 64-char sha256 digest pinning on `ci.yml` PG16 service image.
 *   2. `persist-credentials: false` on every `actions/checkout` step.
 *   3. Explicit top-level `permissions: contents: read` with zero dangerous write scopes.
 *   4. Zero `pull_request_target` / `workflow_run` triggers.
 *   5. Zero `${{ ... }}` interpolation inside `run:` blocks across workflows & actions.
 *   6. `ci.yml` `deploy_and_verify` main-ref lock on both `push` & `workflow_dispatch` +
 *      `environment: production` + zero `StrictHostKeyChecking=accept-new|no`.
 *   7. `::add-mask::` CR/LF sanitization + `keyword-intelligence-velocity.yml` consolidate CSV masking.
 *   8. Unified worker concurrency (zero `inputs.run_id`, zero disjoint `global-all` splits) &
 *      safe `URLSearchParams` event encoding in `taxonomy-harvester.yml`.
 *   9. Zero blacklisted production InstaBox machine ID in `scripts/instabox/*.mjs` & `workers/wake-shield/**`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  HARDCODED_MACHINE_ID_RE,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  hasYamlKeyInSection,
  collectMultilineKeyEntries,
  unquoteScalar
} from './workflow-hygiene-rules.mjs';

const SHA_PINNED_USES_RE = /^[^@\s]+@[0-9a-f]{40}$/;
const PG16_DIGEST_RE = /^postgres:16-alpine@sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const MAIN_REF_EQ_RE = /^(?:github\.ref\s*==\s*['"]refs\/heads\/main['"]|['"]refs\/heads\/main['"]\s*==\s*github\.ref)$/;
const FORBIDDEN_SSH_TOFU_RE = /StrictHostKeyChecking\s*=\s*(?:accept-new|no)\b/i;
const CRLF_TR_SANITIZE_RE = /tr\s+-d\s+['"](?:\\r\\n|\\n\\r)['"]/;
const RAW_ADD_MASK_VAR_RE = /::add-mask::[^\n]*\$\{?(?:TARGET_KEYWORD|TARGET_ACCOUNT|TARGET_BOARDS|NEWBORN_QUERY|NEWBORN_BOARDS|TARGET_PIN_ID)\b/;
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

function unwrapOuterParens(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('${{') && s.endsWith('}}')) s = s.slice(3, -2).trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let quote = null;
    let wrapsEntire = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) { wrapsEntire = false; break; }
      }
    }
    if (!wrapsEntire || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelOp(expr, opChar) {
  const s = String(expr || '').trim();
  const clauses = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')' && depth > 0) { depth--; continue; }
    if (depth === 0 && ch === opChar && s[i + 1] === opChar) {
      clauses.push(s.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  clauses.push(s.slice(start).trim());
  return clauses.filter(Boolean);
}

function isGuardedByMainRef(expr, depth = 0) {
  if (depth > 16) return false;
  const s = unwrapOuterParens(expr);
  if (!s) return false;
  const orClauses = splitTopLevelOp(s, '|');
  if (orClauses.length > 1) return orClauses.every((c) => isGuardedByMainRef(c, depth + 1));
  const andClauses = splitTopLevelOp(s, '&');
  if (andClauses.length > 1) return andClauses.some((c) => isGuardedByMainRef(c, depth + 1));
  return MAIN_REF_EQ_RE.test(s);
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

function checkCiSecurityGates(jobs, yamlText, errors) {
  if (FORBIDDEN_SSH_TOFU_RE.test(yamlText)) {
    errors.push('ci.yml: StrictHostKeyChecking=accept-new and StrictHostKeyChecking=no are forbidden (require StrictHostKeyChecking=yes).');
  }
  const pgLines = jobs.get('pg16-integration') || [];
  if (pgLines.length > 0) {
    const { headerLines } = splitJobSteps(pgLines);
    const images = collectMultilineKeyEntries(headerLines, new Set(['image']));
    const pgImage = images.find((e) => /^postgres:16-alpine\b/.test(e.unquoted));
    if (!pgImage || !PG16_DIGEST_RE.test(pgImage.unquoted)) {
      errors.push('ci.yml [job:pg16-integration]: postgres service image must pin a 64-char sha256 digest (postgres:16-alpine@sha256:[0-9a-f]{64}).');
    }
    for (const img of images) {
      if (!IMAGE_DIGEST_RE.test(img.unquoted)) {
        errors.push(`ci.yml [job:pg16-integration]: unpinned service image "${img.unquoted}" must pin @sha256 digest.`);
      }
    }
  }
  const deployLines = jobs.get('deploy_and_verify') || [];
  if (deployLines.length > 0) {
    const { headerLines, steps } = splitJobSteps(deployLines);
    const ifEntries = collectMultilineKeyEntries(headerLines, new Set(['if']));
    if (!ifEntries.some((e) => isGuardedByMainRef(e.value))) {
      errors.push("ci.yml [job:deploy_and_verify]: job if: must require github.ref == 'refs/heads/main' for BOTH push and workflow_dispatch.");
    }
    const envInline = /^\s{4}environment:\s*['"]?production['"]?\s*(?:#.*)?$/m.test(headerLines.join('\n'));
    const envBlock = hasYamlKeyInSection(headerLines, 4, 'environment', 'name', /^['"]?production['"]?$/);
    if (!envInline && !envBlock) {
      errors.push('ci.yml [job:deploy_and_verify]: must declare environment: production.');
    }
    const step3 = steps.find((s) => s.join('\n').includes('3. Automated Deploy'));
    if (step3) {
      const s3Ifs = collectMultilineKeyEntries(normalizeStepLines(step3), new Set(['if']));
      if (s3Ifs.length === 0 || !s3Ifs.every((e) => isGuardedByMainRef(e.value))) {
        errors.push("ci.yml [job:deploy_and_verify]: Step 3 if: must require github.ref == 'refs/heads/main' across all branches.");
      }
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

  for (const block of extractRunBlocks(text)) {
    if (hasGhaExpression(block.text)) {
      errors.push(`${fileName}:${block.startLine}: forbidden \${{ ... }} interpolation inside run: block — pass via step env:.`);
    }
    if (block.text.includes('::add-mask::')) {
      const bLines = block.text.split('\n');
      const hasUnsafeMask = bLines.some((bl, idx) => {
        if (!bl.includes('::add-mask::')) return false;
        if (RAW_ADD_MASK_VAR_RE.test(bl)) return true;
        const prev = bLines.slice(Math.max(0, idx - 2), idx + 1).join('\n');
        return !CRLF_TR_SANITIZE_RE.test(prev);
      });
      if (hasUnsafeMask) {
        errors.push(`${fileName}:${block.startLine}: ::add-mask:: step must strip CR/LF via tr -d '\\r\\n' before masking values.`);
      }
    }
  }

  for (const [jobId, jobLines] of jobs.entries()) {
    const { steps } = splitJobSteps(jobLines);
    for (const stepLines of steps) {
      const stepText = stepLines.join('\n');
      if (/^\s*(?:-\s*)?uses:\s*['"]?actions\/checkout@/m.test(stepText)) {
        const norm = normalizeStepLines(stepLines);
        const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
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
  }
  if (UNIFIED_CONCURRENCY_WORKFLOWS.has(fileName)) {
    if (!concGroup || DISJOINT_CONCURRENCY_TOKEN_RE.test(concGroup)) {
      errors.push(`${fileName}: concurrency.group must be unified per workflow+ref (no disjoint global-all or per-input splits).`);
    }
    if (unquoteScalar(concCancel) !== 'false') {
      errors.push(`${fileName}: concurrency must set cancel-in-progress: false.`);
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
  if (fileName === 'ci.yml') checkCiSecurityGates(jobs, text, errors);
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
