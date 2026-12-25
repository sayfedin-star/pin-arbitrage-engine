/**
 * scripts/lib/workflow-hygiene-rules.mjs
 *
 * Shared YAML multi-line scalar parser, job/step splitters, and static security/hygiene
 * constants for `scripts/lib/workflow-hygiene-check.mjs` (`<= 418 NL`, closes R2-GT-P1-06
 * multi-line YAML block/folded scalar bypasses).
 */

export const EXPECTED_WORKFLOWS = Object.freeze([
  'ci.yml', 'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'newborn-hunter.yml', 'overnight-orchestrator.yml',
  'related-pins-crawler.yml', 'taxonomy-harvester.yml'
]);

export const WORKER_WORKFLOWS = Object.freeze([
  'crawler-pipeline.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
  'keyword-intelligence-velocity.yml', 'newborn-hunter.yml', 'related-pins-crawler.yml',
  'taxonomy-harvester.yml'
]);

export const ALLOWED_COOKIE_SECRET_JOBS = Object.freeze({
  'ci.yml': new Set(['deploy_and_verify']), 'crawler-pipeline.yml': new Set(), 'creator-profile-metrics.yml': new Set(),
  'domain-intelligence.yml': new Set(), 'keyword-intelligence-velocity.yml': new Set(['phase1a-serp']),
  'newborn-hunter.yml': new Set(['hunter-fleet']), 'overnight-orchestrator.yml': new Set(['daily-pulse']),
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

export function scanYamlSectionEntries(lines, sectionIndent, sectionKey) {
  const sectionRe = new RegExp(`^ {${sectionIndent}}${sectionKey}:\\s*(?:#.*)?$`);
  const exitRe = new RegExp(`^ {0,${sectionIndent}}\\S`);
  const entryRe = new RegExp(`^( {${sectionIndent + 2},})([A-Za-z0-9_-]+):\\s*(.*)$`);
  const entries = [];
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inSection) { if (sectionRe.test(line)) inSection = true; continue; }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (exitRe.test(line)) { inSection = sectionRe.test(line); continue; }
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

export function checkCiWorkflow(jobs, fullText, errors, { strictHardening = false } = {}) {
  const deployJob = (jobs.get('deploy_and_verify') || []).join('\n');
  if (!deployJob) { errors.push('ci.yml: missing deploy_and_verify job.'); return; }
  if (/scripts\/instabox-boot-sync\.sh/.test(deployJob)) errors.push('ci.yml: references retired scripts/instabox-boot-sync.sh path.');
  if (/https:\/\/api\.instabox\.sh\/v1/.test(deployJob)) errors.push('ci.yml: inline InstaBox API deploy script must be replaced with file-gated cli.mjs calls.');
  if (!/\[ ! -f scripts\/instabox\/cli\.mjs \]|\[ -f scripts\/instabox\/cli\.mjs \]/.test(deployJob)) errors.push('ci.yml: deploy/verify-live capsule calls must be file-existence gated (-f scripts/instabox/cli.mjs).');
  if (!/node scripts\/instabox\/cli\.mjs deploy/.test(deployJob)) errors.push('ci.yml: deploy step must delegate to file-existence-gated `node scripts/instabox/cli.mjs deploy`.');
  if (!/node scripts\/instabox\/cli\.mjs verify-live/.test(deployJob)) errors.push('ci.yml: optional VM diagnostics step must delegate to file-existence-gated `node scripts/instabox/cli.mjs verify-live`.');
  if (!/node scripts\/verify-live-readonly\.mjs/.test(deployJob)) errors.push('ci.yml: Step 4 must execute host-agnostic `node scripts/verify-live-readonly.mjs`.');
  const step4Idx = deployJob.indexOf('4. Post-Deploy Live Read-Only Verification');
  const step4Plus = step4Idx !== -1 ? deployJob.slice(step4Idx) : '';
  if (step4Idx !== -1 && COOKIE_SECRET_REF_RE.test(step4Plus)) errors.push('ci.yml: Step 4+ read-only verification must not expose COOKIE_ENCRYPTION_KEY* secrets.');
  if (step4Idx !== -1 && SSH_PRIVATE_KEY_REF_RE.test(step4Plus)) errors.push('ci.yml: Step 4+ read-only verification must not expose VPS_SSH_PRIVATE_KEY secrets.');
  if (!strictHardening) return;
  if (step4Idx !== -1 && /\bCLOUDFLARE_API_TOKEN\b/.test(step4Plus)) errors.push('ci.yml: Step 4+ read-only verification must not expose CLOUDFLARE_API_TOKEN secret.');
  if (!/\bverify_only\b/.test(fullText) || !/\bdeploy_and_verify\b/.test(fullText)) errors.push('ci.yml: workflow_dispatch must preserve both verify_only and deploy_and_verify modes.');
  const step3Idx = deployJob.indexOf('3. Automated Deploy');
  const step3bIdx = deployJob.indexOf('3b. Automated Deploy of Cloudflare Wake-Shield Edge Worker');
  const step5Idx = deployJob.indexOf('5. Optional Host VM Read-Only Diagnostics');
  const step3Win = step3Idx !== -1 && step4Idx > step3Idx ? deployJob.slice(step3Idx, step4Idx) : '';
  const hasStep3b = step3bIdx !== -1 && step3Idx !== -1 && step3bIdx > step3Idx && step3bIdx < step4Idx;
  const step3 = hasStep3b ? deployJob.slice(step3Idx, step3bIdx) : step3Win;
  const step3b = hasStep3b ? deployJob.slice(step3bIdx, step4Idx) : '';
  const step4 = step4Idx !== -1 ? deployJob.slice(step4Idx, step5Idx > step4Idx ? step5Idx : deployJob.length) : '';
  const step5 = step5Idx !== -1 ? deployJob.slice(step5Idx) : '';
  if (!step3Win) {
    errors.push('ci.yml: missing Step 3 Automated Deploy block before Step 4.');
  } else {
    if (/^\s*(?:-\s*)?uses:/m.test(step3Win)) errors.push('ci.yml: Step 3 deploy must use built-in OpenSSH/curl only (0 third-party actions).');
    const sshOk = /\bVPS_SSH_HOST\b/.test(step3) && /\bVPS_SSH_PRIVATE_KEY\b/.test(step3) && /RUNNER_TEMP/.test(step3) &&
      /0600/.test(step3) && /trap\s+(?:'[^']*\brm\b[^']*'|"[^"]*\brm\b[^"]*")\s+EXIT/.test(step3) &&
      /StrictHostKeyChecking=yes\b/.test(step3) && /UserKnownHostsFile=/.test(step3) &&
      /\[\s*-z\s+["']?\$\{?VPS_SSH_KNOWN_HOSTS\}?["']?\s*\][^\n]*\n(?:[^\n]*\n){0,2}\s*exit\s+1\b/.test(step3) &&
      !/StrictHostKeyChecking=(?:accept-new|no)\b/i.test(step3);
    if (!sshOk) errors.push('ci.yml: Step 3 SSH deploy branch must require non-empty VPS_SSH_KNOWN_HOSTS (fail-closed exit 1), 0600 ephemeral key in RUNNER_TEMP with EXIT trap cleanup, and StrictHostKeyChecking=yes (zero accept-new/no).');
    if (!/git\b.*fetch\b/.test(step3) || !/scripts\/encrypt-workspace-cookies\.mjs/.test(step3) || !/scripts\/migrate\.mjs/.test(step3) || !/systemctl\s+restart/.test(step3)) errors.push('ci.yml: Step 3 SSH deploy branch must run atomic git fetch/checkout, cookie encryption check, migrations, and service restart.');
    const hookOk = /\bVPS_DEPLOY_HOOK_URL\b/.test(step3) && /Authorization:\s*Bearer\s+\$\{?API_SECRET_KEY\}?/.test(step3) &&
      /curl\s[^\n]*--fail/.test(step3) && /VPS_DEPLOY_HOOK_URL\}?["']?\s*=~\s*\^https:\/\/[^\n]*\n(?:[^\n]*\n){0,2}\s*exit\s+1\b/.test(step3) &&
      /--proto\s+['"]?=https['"]?/.test(step3) && /--proto-redir\s+['"]?=https['"]?/.test(step3);
    if (!hookOk) errors.push("ci.yml: Step 3 must guard VPS_DEPLOY_HOOK_URL with fail-closed ^https:// + Authorization: Bearer + curl --fail --proto '=https' --proto-redir '=https'.");
    const hookBranchIdx = step3.indexOf('elif [ -n "${VPS_DEPLOY_HOOK_URL}" ]');
    if (!/\belse\b[\s\S]*\bexit\s+1\b/.test(step3.slice(hookBranchIdx !== -1 ? hookBranchIdx : 0)) || /skipping optional capsule deploy \(no-op\)/i.test(step3)) errors.push('ci.yml: Step 3 must fail closed (else exit 1) when no deployment provider is configured.');
  }
  if (!hasStep3b) {
    errors.push('ci.yml: missing Step 3b Automated Deploy of Cloudflare Wake-Shield Edge Worker before Step 4.');
  } else {
    const s3bIf = (collectMultilineKeyEntries(step3b.split('\n'), new Set(['if']))[0]?.value || '').replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim();
    const s3bIfOk = /^github\.ref\s*==\s*'refs\/heads\/main'\s*&&\s*\(\s*github\.event_name\s*==\s*'push'\s*\|\|\s*\(\s*github\.event_name\s*==\s*'workflow_dispatch'\s*&&\s*inputs\.mode\s*==\s*'deploy_and_verify'\s*\)\s*\)$/.test(s3bIf);
    if (!s3bIfOk) errors.push("ci.yml: Step 3b if: must lock Wake-Shield deploy to refs/heads/main on push or workflow_dispatch deploy_and_verify.");
    const cfEnvOk = /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/.test(step3b) &&
      /CLOUDFLARE_ACCOUNT_ID:\s*\$\{\{\s*secrets\.CLOUDFLARE_ACCOUNT_ID\s*\}\}/.test(step3b) &&
      /\[\s*-z\s+["']?\$\{?CLOUDFLARE_API_TOKEN\}?["']?\s*\][^\n]*\n(?:[^\n]*\n){0,2}\s*exit\s+1\b/.test(step3b) &&
      /\[\s*-z\s+["']?\$\{?CLOUDFLARE_ACCOUNT_ID\}?["']?\s*\][^\n]*\n(?:[^\n]*\n){0,2}\s*exit\s+1\b/.test(step3b);
    if (!cfEnvOk) errors.push('ci.yml: Step 3b must wire CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID via env and fail closed (exit 1) when empty.');
    const wranglerOk = /\bnpx\s+--yes\s+wrangler@4\.\d+\.\d+\s+deploy\s+--config\s+workers\/wake-shield\/wrangler\.toml\b/.test(step3b) && !/wrangler@latest\b/i.test(step3b) && !/\bgit\s+diff\b/.test(step3b);
    if (!wranglerOk) errors.push('ci.yml: Step 3b must execute semver-pinned `npx --yes wrangler@4.<x>.<y> deploy --config workers/wake-shield/wrangler.toml` (forbidding @latest and git diff).');
  }
  if (!/EXPECTED_SHA:.*inputs\.mode\s*==\s*'deploy_and_verify'/.test(step4)) errors.push('ci.yml: Step 4 EXPECTED_SHA must bind github.sha on both push and deploy_and_verify dispatch.');
  if (!/APP_PUBLIC_URL:.*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/.test(step5) || !/verify-live[^\n]*--app-public-url/.test(step5)) errors.push('ci.yml: Step 5 verify-live must inject canonical APP_PUBLIC_URL for live Wake-Shield revision drift detection.');
  if (!/EXPECTED_COMMIT_SHA:.*inputs\.mode\s*==\s*'deploy_and_verify'/.test(step5)) errors.push('ci.yml: Step 5 EXPECTED_COMMIT_SHA must bind github.sha on both push and deploy_and_verify dispatch.');
}

const OVERNIGHT_CALLER_STAGES = Object.freeze([
  ['daily-pulse', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1b-pass2', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1b-pass3', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['creator-sync', './.github/workflows/crawler-pipeline.yml'],
  ['taxonomy-harvester', './.github/workflows/taxonomy-harvester.yml'],
  ['taxonomy-harvester-pass2', './.github/workflows/taxonomy-harvester.yml'],
  ['creator-profile-metrics', './.github/workflows/creator-profile-metrics.yml'],
  ['domain-intelligence', './.github/workflows/domain-intelligence.yml']
]);

export function checkOvernightOrchestratorWorkflow(jobs, fullText, errors) {
  const txt = String(fullText || '');
  const lines = txt.split('\n');
  const jobsIdx = lines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  const headerLines = jobsIdx === -1 ? lines : lines.slice(0, jobsIdx);
  if (!hasScheduleTrigger(txt) || !/cron:\s*['"]?17 3 \* \* \*['"]?/.test(txt)) errors.push("overnight-orchestrator.yml: must declare backup off-peak schedule cron '17 3 * * *'.");
  if (!hasYamlKeyInSection(headerLines, 0, 'concurrency', 'group', /^['"]?overnight-turbo-train['"]?$/) || !hasYamlKeyInSection(headerLines, 0, 'concurrency', 'cancel-in-progress', /^false$/)) {
    errors.push('overnight-orchestrator.yml: concurrency must use static group "overnight-turbo-train" with cancel-in-progress: false.');
  }
  const preLines = jobs.get('preflight-guard');
  if (!preLines) errors.push('overnight-orchestrator.yml: missing Stage 0 inline job "preflight-guard".');
  else {
    const { headerLines: pHead } = splitJobSteps(preLines);
    const pTxt = preLines.join('\n');
    const pTm = Number(pHead.join('\n').match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
    if (!hasYamlKeyInSection(pHead, 4, 'env', 'PG_POOL_MAX', /^['"]?2['"]?$/)) errors.push("overnight-orchestrator.yml [job:preflight-guard]: must set PG_POOL_MAX: '2'.");
    if (pTm < 30) errors.push(`overnight-orchestrator.yml [job:preflight-guard]: timeout-minutes must be >= 30 (got ${pTm || 'unset'}).`);
    if (!/node scripts\/overnight-preflight\.mjs/.test(pTxt)) errors.push('overnight-orchestrator.yml [job:preflight-guard]: must invoke node scripts/overnight-preflight.mjs.');
    if (!hasYamlKeyInSection(pHead, 4, 'outputs', 'should_run', /steps\.preflight\.outputs\.should_run/)) errors.push('overnight-orchestrator.yml [job:preflight-guard]: must expose should_run output.');
  }
  for (const [jobId, targetWf] of OVERNIGHT_CALLER_STAGES) {
    const jLines = jobs.get(jobId);
    if (!jLines) { errors.push(`overnight-orchestrator.yml: missing required stage job "${jobId}".`); continue; }
    if (!jLines.join('\n').includes(`uses: ${targetWf}`)) errors.push(`overnight-orchestrator.yml [job:${jobId}]: must call ${targetWf}.`);
    if (!hasYamlKeyInSection(jLines, 4, 'with', 'trigger_source', /^['"]?overnight['"]?$/)) errors.push(`overnight-orchestrator.yml [job:${jobId}]: must pass explicit trigger_source: 'overnight'.`);
  }
  const dpLines = jobs.get('daily-pulse');
  if (dpLines && (!/^\s*needs:\s*\[[^\]]*\bpreflight-guard\b[^\]]*\]/m.test(dpLines.join('\n')) || !dpLines.join('\n').includes("needs.preflight-guard.outputs.should_run == 'true'"))) {
    errors.push("overnight-orchestrator.yml [job:daily-pulse]: must depend on preflight-guard and gate on needs.preflight-guard.outputs.should_run == 'true'.");
  }
  for (const jobId of ['phase1b-pass2', 'phase1b-pass3', 'creator-sync', 'taxonomy-harvester', 'taxonomy-harvester-pass2', 'creator-profile-metrics', 'domain-intelligence', 'maintenance-retention', 'kickoff-tail']) {
    const jLines = jobs.get(jobId);
    if (!jLines) continue;
    const { headerLines: jHead } = splitJobSteps(jLines);
    const ifVals = collectMultilineKeyEntries(jHead, new Set(['if']));
    if (!ifVals.some((e) => /always\(\)\s*&&\s*!cancelled\(\)/.test(e.value))) errors.push(`overnight-orchestrator.yml [job:${jobId}]: downstream stage must declare if: always() && !cancelled().`);
    if (!/^\s*needs:\s*\[[^\]]*\bpreflight-guard\b[^\]]*\]/m.test(jHead.join('\n')) || !ifVals.some((e) => e.value.includes("needs.preflight-guard.outputs.should_run == 'true'"))) {
      errors.push(`overnight-orchestrator.yml [job:${jobId}]: downstream stage must depend on preflight-guard and gate on needs.preflight-guard.outputs.should_run == 'true'.`);
    }
  }
  for (const [jid, up] of [['phase1b-pass2', 'daily-pulse'], ['phase1b-pass3', 'phase1b-pass2']]) {
    const pLines = jobs.get(jid) || [];
    if (pLines.length > 0 && (!pLines.join('\n').includes(`needs.${up}.outputs.needs_resume == 'true'`) || !hasYamlKeyInSection(pLines, 4, 'with', 'enable_serp_harvest', /^['"]?false['"]?$/))) {
      errors.push(`overnight-orchestrator.yml [job:${jid}]: must gate on needs.${up}.outputs.needs_resume == 'true' and set enable_serp_harvest: 'false'.`);
    }
  }
  const tp2Txt = (jobs.get('taxonomy-harvester-pass2') || []).join('\n');
  if (tp2Txt && (!tp2Txt.includes("needs.taxonomy-harvester.outputs.needs_resume == 'true'") || !/^\s*needs:\s*\[[^\]]*\btaxonomy-harvester\b[^\]]*\]/m.test(tp2Txt))) {
    errors.push("overnight-orchestrator.yml [job:taxonomy-harvester-pass2]: must depend on taxonomy-harvester and gate on needs.taxonomy-harvester.outputs.needs_resume == 'true'.");
  }
  const cpmTxt = (jobs.get('creator-profile-metrics') || []).join('\n');
  if (cpmTxt && !/^\s*needs:\s*\[[^\]]*\btaxonomy-harvester-pass2\b[^\]]*\]/m.test(cpmTxt)) errors.push('overnight-orchestrator.yml [job:creator-profile-metrics]: must declare needs including taxonomy-harvester-pass2.');
  const csLines = jobs.get('creator-sync') || [];
  if (csLines.length > 0 && !/^\s*needs:\s*\[[^\]]*\bphase1b-pass3\b[^\]]*\]/m.test(csLines.join('\n'))) errors.push('overnight-orchestrator.yml [job:creator-sync]: must declare needs including phase1b-pass3.');
  if (csLines.length > 0 && !hasYamlKeyInSection(csLines, 4, 'with', 'force_refresh', /^['"]?false['"]?$/)) errors.push("overnight-orchestrator.yml [job:creator-sync]: must pass explicit force_refresh: false.");
  const maintLines = jobs.get('maintenance-retention');
  if (!maintLines) errors.push('overnight-orchestrator.yml: missing Stage 6 inline job "maintenance-retention".');
  else {
    const { headerLines: mHead } = splitJobSteps(maintLines);
    const mTm = Number(mHead.join('\n').match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
    if (!hasYamlKeyInSection(mHead, 4, 'env', 'PG_POOL_MAX', /^['"]?4['"]?$/)) errors.push("overnight-orchestrator.yml [job:maintenance-retention]: must set PG_POOL_MAX: '4'.");
    if (mTm < 20) errors.push(`overnight-orchestrator.yml [job:maintenance-retention]: timeout-minutes must be >= 20 (got ${mTm || 'unset'}).`);
    if (!/node scripts\/maintenance-retention\.mjs/.test(maintLines.join('\n'))) errors.push('overnight-orchestrator.yml [job:maintenance-retention]: must invoke node scripts/maintenance-retention.mjs.');
  }
  const tailLines = jobs.get('kickoff-tail');
  if (!tailLines) errors.push('overnight-orchestrator.yml: missing Stage 7 inline job "kickoff-tail".');
  else {
    const tTxt = tailLines.join('\n');
    const { headerLines: tHead } = splitJobSteps(tailLines);
    if (!/^\s*runs-on:\s*ubuntu-slim\s*(?:#.*)?$/m.test(tTxt)) errors.push('overnight-orchestrator.yml [job:kickoff-tail]: must use runs-on: ubuntu-slim.');
    if (SETUP_PAE_NODE_ACTION_RE.test(tTxt)) errors.push('overnight-orchestrator.yml [job:kickoff-tail]: ubuntu-slim kickoff job must not invoke setup-pae-node.');
    if (!NOTIFY_FANOUT_ACTION_RE.test(tTxt) || !tTxt.includes('/api/overnight/tail-drain/start') || !tTxt.includes('overnight_tail')) {
      errors.push("overnight-orchestrator.yml [job:kickoff-tail]: must invoke notify-fanout against /api/overnight/tail-drain/start with trigger_source/source 'overnight_tail'.");
    }
    for (const outKey of ['http_status', 'tail_stage', 'cutoff_reached', 'error_count']) {
      if (!hasYamlKeyInSection(tHead, 4, 'outputs', outKey, new RegExp(`steps\\.kickoff\\.outputs\\.${outKey}`))) {
        errors.push(`overnight-orchestrator.yml [job:kickoff-tail]: must expose ${outKey} output from kickoff step.`);
      }
    }
  }
  const digLines = jobs.get('overnight-digest');
  if (!digLines) errors.push('overnight-orchestrator.yml: missing Stage 8 inline job "overnight-digest".');
  else {
    const { headerLines: dHead } = splitJobSteps(digLines);
    const dTxt = digLines.join('\n');
    const dIfs = collectMultilineKeyEntries(dHead, new Set(['if']));
    if (!dIfs.some((e) => /\balways\(\)/.test(e.value)) || dIfs.some((e) => /!cancelled\(\)/.test(e.value))) {
      errors.push('overnight-orchestrator.yml [job:overnight-digest]: must declare if: always() without !cancelled() so heartbeat cleanup runs even on cancellation.');
    }
    if (!dIfs.some((e) => e.value.includes("needs.preflight-guard.result == 'cancelled'"))) {
      errors.push("overnight-orchestrator.yml [job:overnight-digest]: if: must include needs.preflight-guard.result == 'cancelled' so cancelled preflight runs still clear state.");
    }
    if (!hasYamlKeyInSection(dHead, 4, 'env', 'PG_POOL_MAX', /^['"]?2['"]?$/)) errors.push("overnight-orchestrator.yml [job:overnight-digest]: must set PG_POOL_MAX: '2'.");
    if (!/node scripts\/overnight-digest\.mjs/.test(dTxt)) errors.push('overnight-orchestrator.yml [job:overnight-digest]: must invoke node scripts/overnight-digest.mjs.');
    if (!/^\s*needs:\s*\[[^\]]*\bpreflight-guard\b[^\]]*\bkickoff-tail\b[^\]]*\]/m.test(dHead.join('\n'))) {
      errors.push('overnight-orchestrator.yml [job:overnight-digest]: needs must include preflight-guard through kickoff-tail.');
    }
  }
}
