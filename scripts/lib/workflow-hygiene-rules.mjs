/**
 * scripts/lib/workflow-hygiene-rules.mjs
 *
 * Shared YAML multi-line scalar parser, job/step splitters, and static security/hygiene
 * constants for `scripts/lib/workflow-hygiene-check.mjs` (`<= 418 NL`, closes R2-GT-P1-06
 * multi-line YAML block/folded scalar bypasses).
 */

export const EXPECTED_WORKFLOWS = Object.freeze([
  'ci.yml', 'cookie-probe.yml', 'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'newborn-hunter.yml', 'overnight-orchestrator.yml',
  'related-pins-crawler.yml', 'taxonomy-harvester.yml'
]);

export const WORKER_WORKFLOWS = Object.freeze([
  'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'newborn-hunter.yml', 'related-pins-crawler.yml',
  'taxonomy-harvester.yml'
]);

export const ALLOWED_COOKIE_SECRET_JOBS = Object.freeze({
  'ci.yml': new Set(['deploy_and_verify']), 'cookie-probe.yml': new Set(['probe-cookies']),
  'crawler-pipeline.yml': new Set(), 'creator-profile-metrics.yml': new Set(),
  'domain-intelligence.yml': new Set(), 'keyword-intelligence-velocity.yml': new Set(['phase1a-serp']),
  'newborn-hunter.yml': new Set(['hunter-fleet']), 'overnight-orchestrator.yml': new Set(['daily-pulse', 'phase1a-pass2', 'phase1a-pass3']),
  'related-pins-crawler.yml': new Set(['crawl-seeds']), 'taxonomy-harvester.yml': new Set()
});

export const STAGE0_TIMEOUT_JOBS = Object.freeze({
  'crawler-pipeline.yml': 'dispatch', 'creator-profile-metrics.yml': 'plan-metrics',
  'domain-intelligence.yml': 'plan-domains', 'keyword-intelligence-velocity.yml': 'dispatch',
  'newborn-hunter.yml': 'dispatch', 'related-pins-crawler.yml': 'check-seeds',
  'taxonomy-harvester.yml': 'plan-fleet'
});

export const STAGE1_SHARD_JOBS = Object.freeze({
  'crawler-pipeline.yml': new Set(['crawl-fleet']), 'creator-profile-metrics.yml': new Set(['sync-metrics']),
  'domain-intelligence.yml': new Set(['enrich-domains']), 'keyword-intelligence-velocity.yml': new Set(['phase1a-serp', 'phase1b-velocity']),
  'newborn-hunter.yml': new Set(['hunter-fleet']), 'related-pins-crawler.yml': new Set(['crawl-seeds', 'enrich-candidates']),
  'taxonomy-harvester.yml': new Set(['harvest-shard'])
});

export const DB_COOLDOWN_30M_JOBS = Object.freeze({
  'crawler-pipeline.yml': new Set(['consolidate']),
  'creator-profile-metrics.yml': new Set(['finalize-and-notify']),
  'keyword-intelligence-velocity.yml': new Set(['consolidate']), 'newborn-hunter.yml': new Set(['consolidate']),
  'related-pins-crawler.yml': new Set(['plan-enrich', 'consolidate']), 'taxonomy-harvester.yml': new Set(['finalize-and-notify'])
});

export const HARDCODED_MACHINE_ID_RE = /\bm_agq2t32m5xv5joj67rqoze5h4u\b/;
export const COOKIE_SECRET_REF_RE = /\bsecrets\s*(?:\.\s*COOKIE_ENCRYPTION_KEY(?:_PREV)?\b|\[\s*['"]COOKIE_ENCRYPTION_KEY(?:_PREV)?['"]\s*\])/;
export const SSH_PRIVATE_KEY_REF_RE = /\bsecrets\s*(?:\.\s*(?:VPS_SSH_PRIVATE_KEY|SSH_PRIVATE_KEY)\b|\[\s*['"](?:VPS_SSH_PRIVATE_KEY|SSH_PRIVATE_KEY)['"]\s*\])|\bVPS_SSH_PRIVATE_KEY\b/;
export const CANONICAL_APP_URL_INLINE_RE = /vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/;
export const CANONICAL_APP_URL_EXPR_RE = /^\$\{\{\s*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'\s*\}\}$/;
export const API_SECRET_EXPR_RE = /^\$\{\{\s*secrets\.API_SECRET_KEY\s*\}\}$/;
export const DB_URL_EXPR_RE = /^\$\{\{\s*secrets\.DATABASE_URL\s*\}\}$/;
export const SHARD_INDEX_EXPR_RE = /^\$\{\{\s*strategy\.job-index\s*\}\}$/;
export const SETUP_BRIDGE_ACTION_RE = /^\s*(?:-\s*)?uses:\s*['"]?\.\/\.github\/actions\/setup-db-bridge['"]?(?:\s+#.*)?$/m;
export const SETUP_PAE_NODE_ACTION_RE = /^\s*(?:-\s*)?uses:\s*['"]?\.\/\.github\/actions\/setup-pae-node['"]?(?:\s+#.*)?$/m;
export const NOTIFY_FANOUT_ACTION_RE = /^\s*(?:-\s*)?uses:\s*['"]?\.\/\.github\/actions\/notify-fanout['"]?(?:\s+#.*)?$/m;
export const LEGACY_SETUP_ACTION_RE = /\.\/\.github\/actions\/setup-instabox-db\b/;
export const BUN_LOCK_REF_RE = /\bbun\.lockb?\b/i;
export const MANUAL_PID_CLEANUP_RE = /\/tmp\/pae-cloudflared\.pid|pkill\s+-f\s+["']?cloudflared access tcp/;
export const INLINE_CLOUDFLARED_INSTALL_RE = /cloudflared-linux-amd64\.deb|dpkg\s+-i\s+\/tmp\/cloudflared\.deb|~\/\.cache\/cloudflared/;
export const SECRETS_INHERIT_RE = /^\s*secrets:\s*['"]?inherit['"]?\s*(?:#.*)?$/m;
const REUSABLE_WORKFLOW_USES_RE = /^\s*uses:\s*['"]?\.\/\.github\/workflows\/[a-zA-Z0-9._-]+\.ya?ml['"]?\s*(?:#.*)?$/m;
export const GITHUB_WORKFLOW_EXPR_RE = /\bgithub\.workflow\b/;
export const FORBIDDEN_TOJSON_EXPR_RE = /\btoJSON\s*\(\s*(?:secrets|inputs|github\s*(?:\.\s*event|\[\s*['"]event['"]\s*\])\s*(?:\.\s*inputs|\[\s*['"]inputs['"]\s*\])?)\s*\)/i;

export function extractGhaExpressions(text) {
  const s = String(text || '');
  const exprs = [];
  let pos = 0;
  while (pos < s.length) {
    const start = s.indexOf('${{', pos);
    if (start === -1) break;
    const end = s.indexOf('}}', start + 3);
    if (end === -1) break;
    exprs.push(s.slice(start + 3, end));
    pos = end + 2;
  }
  return exprs;
}

export function isReusableCallerJob(headerLines) { return REUSABLE_WORKFLOW_USES_RE.test((headerLines || []).join('\n')); }

function stripYamlTrailingComment(raw) {
  const str = String(raw || '');
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) return str.slice(0, i).trim();
  }
  return str.trim();
}

export function unquoteScalar(val) {
  const s = stripYamlTrailingComment(val);
  return ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) ? s.slice(1, -1).trim() : s;
}

const isBlockScalarHeader = (val) => /^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(stripYamlTrailingComment(val));

function collectMultilineValue(lines, startIdx, keyIndent, inlineVal) {
  const cleanedInline = stripYamlTrailingComment(inlineVal);
  const isBlock = isBlockScalarHeader(cleanedInline);
  if (cleanedInline && !isBlock) {
    let acc = cleanedInline;
    let j = startIdx + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (!next.trim() || /^\s*#/.test(next)) { j++; continue; }
      const ind = next.match(/^( *)/)?.[1]?.length ?? 0;
      if (ind <= keyIndent || /^ *[A-Za-z0-9_-]+:\s*/.test(next) || /^ *-\s/.test(next)) break;
      acc += ' ' + stripYamlTrailingComment(next);
      j++;
    }
    return { value: acc.trim(), nextIdx: j - 1 };
  }
  const parts = [];
  let j = startIdx + 1;
  while (j < lines.length) {
    const next = lines[j];
    if (!next.trim() || (!isBlock && /^\s*#/.test(next))) { j++; continue; }
    if ((next.match(/^( *)/)?.[1]?.length ?? 0) <= keyIndent) break;
    parts.push(isBlock ? next.trim() : stripYamlTrailingComment(next));
    j++;
  }
  return { value: parts.join(' ').trim(), nextIdx: j - 1 };
}

export function splitWorkflowJobs(yamlText) {
  const jobs = new Map();
  let inJobs = false, currentJob = null;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inJobs) { if (/^jobs:\s*(?:#.*)?$/.test(line)) inJobs = true; continue; }
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) break;
    const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*(?:#.*)?$/);
    if (jobMatch) { currentJob = jobMatch[1]; jobs.set(currentJob, []); continue; }
    if (currentJob) jobs.get(currentJob).push(line);
  }
  return jobs;
}

export function splitJobSteps(jobLines) {
  const headerLines = [], steps = [];
  let inSteps = false, currentStep = null;
  for (const line of jobLines) {
    if (!inSteps) { if (/^    steps:\s*(?:#.*)?$/.test(line)) inSteps = true; else headerLines.push(line); continue; }
    if (/^    [a-zA-Z0-9_-]+:/.test(line)) break;
    if (/^      -\s/.test(line)) { currentStep = [line]; steps.push(currentStep); continue; }
    if (currentStep) currentStep.push(line);
  }
  return { headerLines, steps };
}

export function normalizeStepLines(stepLines) {
  return stepLines.length ? [stepLines[0].replace(/^(\s*)-\s/, (_, sp) => `${sp}  `), ...stepLines.slice(1)] : [];
}

function advanceFlowState(str, i, state) {
  const ch = str[i];
  if (state.quote) {
    if (state.quote === '"' && ch === '\\') return 1;
    if (state.quote === "'" && ch === "'" && str[i + 1] === "'") return 1;
    if (ch === state.quote) state.quote = null;
    return 0;
  }
  if (ch === "'" || ch === '"') state.quote = ch;
  else if (ch === '{') state.br++;
  else if (ch === '}' && state.br > 0) state.br--;
  else if (ch === '[') state.sq++;
  else if (ch === ']' && state.sq > 0) state.sq--;
  return 0;
}

export function parseYamlFlowMappingEntries(flowText) {
  const raw = String(flowText || '').trim();
  const openIdx = raw.indexOf('{');
  if (openIdx === -1) return [];
  const st = { quote: null, br: 0, sq: 0 };
  let closeIdx = -1;
  for (let i = openIdx; i < raw.length; i++) {
    i += advanceFlowState(raw, i, st);
    if (!st.quote && st.br === 0) { closeIdx = i; break; }
  }
  const inner = closeIdx !== -1 ? raw.slice(openIdx + 1, closeIdx) : raw.slice(openIdx + 1);
  const parts = [];
  let segStart = 0;
  Object.assign(st, { quote: null, br: 0, sq: 0 });
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (!st.quote && st.br === 0 && st.sq === 0 && ch === ',') { parts.push(inner.slice(segStart, i)); segStart = i + 1; continue; }
    i += advanceFlowState(inner, i, st);
  }
  parts.push(inner.slice(segStart));
  const out = [];
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    let colonIdx = -1;
    Object.assign(st, { quote: null, br: 0, sq: 0 });
    for (let i = 0; i < seg.length; i++) {
      if (!st.quote && st.br === 0 && st.sq === 0 && seg[i] === ':') { colonIdx = i; break; }
      i += advanceFlowState(seg, i, st);
    }
    if (colonIdx === -1) continue;
    const key = unquoteScalar(seg.slice(0, colonIdx));
    if (key) out.push([key, seg.slice(colonIdx + 1).trim()]);
  }
  return out;
}

export function collectBalancedFlowMapping(lines, startIdx, firstChunk) {
  let acc = firstChunk;
  const st = { quote: null, br: 0, sq: 0 };
  const isClosed = (str) => {
    for (let k = 0; k < str.length; k++) {
      k += advanceFlowState(str, k, st);
      if (!st.quote && st.br === 0) return true;
    }
    return false;
  };
  let nextIdx = startIdx;
  if (!isClosed(firstChunk)) {
    for (let j = startIdx + 1; j < lines.length; j++) {
      acc += ' ' + lines[j].trim();
      nextIdx = j;
      if (isClosed(lines[j])) break;
    }
  }
  return { text: acc, nextIdx };
}

export function scanYamlSectionEntries(lines, sectionIndent, sectionKey) {
  const sectionRe = new RegExp(`^ {${sectionIndent}}${sectionKey}:\\s*(?:#.*)?$`);
  const sectionFlowRe = new RegExp(`^ {${sectionIndent}}${sectionKey}:\\s*(\\{.*)$`);
  const exitRe = new RegExp(`^ {0,${sectionIndent}}\\S`);
  const entryRe = new RegExp(`^( {${sectionIndent + 2},})([A-Za-z0-9_-]+):\\s*(.*)$`);
  const entries = [];
  let inSection = false;
  const consumeFlow = (idx, chunk) => {
    const { text, nextIdx } = collectBalancedFlowMapping(lines, idx, chunk);
    entries.push(...parseYamlFlowMappingEntries(text));
    return nextIdx;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inSection) {
      const fm = line.match(sectionFlowRe);
      if (fm) { i = consumeFlow(i, fm[1]); continue; }
      if (sectionRe.test(line)) inSection = true;
      continue;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (exitRe.test(line)) {
      const fm = line.match(sectionFlowRe);
      if (fm) { inSection = false; i = consumeFlow(i, fm[1]); continue; }
      inSection = sectionRe.test(line);
      continue;
    }
    const m = line.match(entryRe);
    if (m) { const { value, nextIdx } = collectMultilineValue(lines, i, m[1].length, m[3]); entries.push([m[2], value]); i = nextIdx; }
  }
  return entries;
}

export function hasYamlKeyInSection(lines, sectionIndent, sectionKey, keyName, valueRe) {
  return scanYamlSectionEntries(lines, sectionIndent, sectionKey).some(([k, v]) => k === keyName && valueRe.test(v));
}

export function collectMultilineKeyEntries(lines, keyNameSet) {
  const results = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^( *(?:-\s+)?)([A-Za-z0-9_-]+):(.*)$/);
    if (!m || !keyNameSet.has(m[2])) continue;
    const { value, nextIdx } = collectMultilineValue(lines, i, m[1].length, m[3]);
    results.push({ key: m[2], value, unquoted: unquoteScalar(value), line: i + 1 });
    i = nextIdx;
  }
  return results;
}

export function countWorkflowDispatchInputs(yamlText) {
  let inDispatch = false, inInputs = false, count = 0;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inDispatch) { if (/^  workflow_dispatch:\s*(?:#.*)?$/.test(line)) inDispatch = true; continue; }
    if (/^\S/.test(line) || /^  [a-zA-Z0-9_-]+:/.test(line)) break;
    if (!inInputs) { if (/^    inputs:\s*(?:#.*)?$/.test(line)) inInputs = true; continue; }
    if (/^    \S/.test(line)) break;
    if (/^      [a-zA-Z0-9_-]+:\s*(?:#.*)?$/.test(line)) count++;
  }
  return count;
}

export function hasScheduleTrigger(yamlText) {
  let inOn = false;
  for (const line of String(yamlText || '').split('\n')) {
    if (!inOn) {
      if (/^on:\s*\[[^\]]*\bschedule\b/i.test(line) || /^on:\s*\{[^}]*\bschedule\b/i.test(line)) return true;
      if (/^on:\s*(?:#.*)?$/.test(line)) inOn = true;
      continue;
    }
    if (/^\S/.test(line)) break;
    if (/^  schedule:\s*(?:#.*)?$/.test(line) || /^\s*-\s*cron:/.test(line)) return true;
  }
  return false;
}

export function checkSetupDbBridgeActionHygiene(actionYml, errors, { strictHardening = false } = {}) {
  const txt = String(actionYml || '');
  if (!txt.trim()) { errors.push('setup-db-bridge/action.yml: missing or empty Node 24 action manifest.'); return; }
  if (!/^\s*using:\s*['"]?node24['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.using: 'node24'.");
  if (!/^\s*main:\s*['"]?main\.mjs['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.main: 'main.mjs'.");
  if (!/^\s*post:\s*['"]?post\.mjs['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.post: 'post.mjs'.");
  if (!/^\s*post-if:\s*['"]?always\(\)['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-db-bridge/action.yml: must declare runs.post-if: 'always()'.");
  if (!/machine-id:[\s\S]*?default:\s*''/m.test(txt)) errors.push("setup-db-bridge/action.yml: input `machine-id` must default to empty string ''.");
  if (!/db-hostname:[\s\S]*?default:\s*''/m.test(txt)) errors.push("setup-db-bridge/action.yml: input `db-hostname` must default to empty string ''.");
  if (strictHardening && !/shard-index:[\s\S]*?default:\s*''/m.test(txt)) errors.push("setup-db-bridge/action.yml: input `shard-index` must default to empty string ''.");
  if (HARDCODED_MACHINE_ID_RE.test(txt)) errors.push('setup-db-bridge/action.yml: must not hardcode machine ID fallback.');
}

export function checkSetupPaeNodeActionHygiene(actionYml, errors) {
  const txt = String(actionYml || '');
  if (!txt.trim()) { errors.push('setup-pae-node/action.yml: missing or empty composite action manifest.'); return; }
  if (!/^\s*using:\s*['"]?composite['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-pae-node/action.yml: must declare runs.using: 'composite'.");
  if (!/uses:\s*['"]?actions\/setup-node@/.test(txt)) errors.push('setup-pae-node/action.yml: must invoke actions/setup-node.');
  if (/^\s*cache:\s*['"]?npm['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("setup-pae-node/action.yml: redundant cache: 'npm' on actions/setup-node is forbidden.");
  if (!/uses:\s*['"]?actions\/cache@/.test(txt) || !/^\s*path:\s*['"]?node_modules['"]?\s*(?:#.*)?$/m.test(txt)) errors.push('setup-pae-node/action.yml: must restore node_modules via actions/cache.');
  const hashArgs = txt.match(/hashFiles\(([^)]+)\)/)?.[1] || '';
  for (const reqFile of ['package.json', 'package-lock.json', 'scripts/patch-postgres.mjs']) {
    if (!hashArgs.includes(reqFile)) errors.push(`setup-pae-node/action.yml: cache key hashFiles() must include '${reqFile}'.`);
  }
  if (BUN_LOCK_REF_RE.test(txt)) errors.push('setup-pae-node/action.yml: must NEVER hash missing bun.lock.');
  if (!/npm ci\b[^\n]*--omit=dev/.test(txt)) errors.push('setup-pae-node/action.yml: must support npm ci --omit=dev for fleet workflows.');
}

export function checkNotifyFanoutActionHygiene(actionYml, hasMainMjs, errors) {
  const txt = String(actionYml || '');
  if (!txt.trim()) { errors.push('notify-fanout/action.yml: missing or empty action manifest.'); return; }
  if (!/^\s*using:\s*['"]?node24['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("notify-fanout/action.yml: must declare runs.using: 'node24'.");
  if (!/^\s*main:\s*['"]?main\.mjs['"]?\s*(?:#.*)?$/m.test(txt)) errors.push("notify-fanout/action.yml: must declare runs.main: 'main.mjs'.");
  if (!hasMainMjs) errors.push('.github/actions/notify-fanout/main.mjs: missing Node 24 action main entrypoint.');
  for (const reqInput of ['app-public-url', 'api-secret-key', 'scopes']) {
    if (!new RegExp(`^\\s*${reqInput}:`, 'm').test(txt)) errors.push(`notify-fanout/action.yml: missing required input '${reqInput}'.`);
  }
  if (HARDCODED_MACHINE_ID_RE.test(txt)) errors.push('notify-fanout/action.yml: must not hardcode machine ID.');
}

const normExpr = (raw) => String(raw || '').replace(/\s+/g, ' ').trim();

export function unwrapParens(raw) {
  let s = normExpr(raw);
  if (s.startsWith('${{') && s.endsWith('}}')) s = normExpr(s.slice(3, -2));
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0, quote = null, wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === quote) quote = null; } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0 && i < s.length - 1) { wrapsAll = false; break; } }
    }
    if (!wrapsAll || depth !== 0) break;
    s = normExpr(s.slice(1, -1));
  }
  return s;
}

export function splitTopLevelOp(expr, opChar) {
  const s = unwrapParens(expr), parts = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (depth === 0 && ch === opChar && s[i + 1] === opChar) {
      parts.push(unwrapParens(s.slice(start, i)));
      start = i + 2;
      i++;
    }
  }
  parts.push(unwrapParens(s.slice(start)));
  return parts.filter(Boolean);
}
