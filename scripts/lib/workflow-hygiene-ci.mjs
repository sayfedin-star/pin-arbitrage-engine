/**
 * scripts/lib/workflow-hygiene-ci.mjs
 *
 * CI deploy & Overnight Orchestrator static workflow hygiene gates (`<= 415 NL`, 0 SCCs):
 *   - `checkCiWorkflow`: Step 3 OpenSSH + bare-Node `scripts/ci-deploy-webhook.mjs` (0 curl argv secrets),
 *     Step 3 trailing fail-closed `else exit 1`, Step 3b semver-pinned Wake-Shield deploy, Step 4/5 SHA parity.
 *   - `checkCiSecurityGates`: `deploy_and_verify` main-ref lock (push + dispatch), `environment: production`,
 *     PG16 `@sha256` digest pin, and zero `StrictHostKeyChecking=accept-new|no`.
 *   - `checkOvernightOrchestratorWorkflow`: 8-stage Overnight Turbo Train wiring & backup cron lock.
 */

import {
  COOKIE_SECRET_REF_RE,
  FORBIDDEN_TOJSON_EXPR_RE,
  SSH_PRIVATE_KEY_REF_RE,
  SETUP_PAE_NODE_ACTION_RE,
  NOTIFY_FANOUT_ACTION_RE,
  splitJobSteps,
  normalizeStepLines,
  hasYamlKeyInSection,
  collectMultilineKeyEntries,
  hasScheduleTrigger,
  unwrapParens,
  splitTopLevelOp
} from './workflow-hygiene-rules.mjs';
import { verifyWakeShieldRuntimeHygiene } from './workflow-hygiene-wake-shield.mjs';

const PG16_DIGEST_RE = /^postgres:16-alpine@sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const MAIN_REF_EQ_RE = /^(?:github\.ref\s*==\s*['"]refs\/heads\/main['"]|['"]refs\/heads\/main['"]\s*==\s*github\.ref)$/;
const FORBIDDEN_SSH_TOFU_RE = /StrictHostKeyChecking\s*=\s*(?:accept-new|no)\b/i;

const OVERNIGHT_CALLER_STAGES = Object.freeze([
  ['daily-pulse', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1a-pass2', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1a-pass3', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1b-pass2', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['phase1b-pass3', './.github/workflows/keyword-intelligence-velocity.yml'],
  ['creator-sync', './.github/workflows/crawler-pipeline.yml'],
  ['taxonomy-harvester', './.github/workflows/taxonomy-harvester.yml'],
  ['taxonomy-harvester-pass2', './.github/workflows/taxonomy-harvester.yml'],
  ['creator-profile-metrics', './.github/workflows/creator-profile-metrics.yml'],
  ['domain-intelligence', './.github/workflows/domain-intelligence.yml']
]);

function isGuardedByMainRef(expr, depth = 0) {
  if (depth > 16) return false;
  const s = unwrapParens(expr);
  if (!s) return false;
  const orClauses = splitTopLevelOp(s, '|');
  if (orClauses.length > 1) return orClauses.every((c) => isGuardedByMainRef(c, depth + 1));
  const andClauses = splitTopLevelOp(s, '&');
  if (andClauses.length > 1) return andClauses.some((c) => isGuardedByMainRef(c, depth + 1));
  return MAIN_REF_EQ_RE.test(s);
}

export function checkCiSecurityGates(jobs, yamlText, errors) {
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

export function checkCiWorkflow(jobs, fullText, errors, { strictHardening = false, rootDir = process.cwd() } = {}) {
  const deployLines = jobs.get('deploy_and_verify') || [];
  const deployJob = deployLines.join('\n');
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
  if (step4Idx !== -1 && /\bVPS_DEPLOY_HOOK_URL\b/.test(step4Plus)) errors.push('ci.yml: Step 4+ read-only verification must not expose VPS_DEPLOY_HOOK_URL secret.');
  if (step4Idx !== -1 && FORBIDDEN_TOJSON_EXPR_RE.test(step4Plus)) errors.push('ci.yml: Step 4+ read-only verification must not serialize secrets via toJSON().');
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
    if (/^\s*(?:-\s*)?uses:/m.test(step3Win)) errors.push('ci.yml: Step 3 deploy must use built-in OpenSSH/Node only (0 third-party actions).');
    const sshOk = /\bVPS_SSH_HOST\b/.test(step3) && /\bVPS_SSH_PRIVATE_KEY\b/.test(step3) && /RUNNER_TEMP/.test(step3) &&
      /0600/.test(step3) && /trap\s+(?:'[^']*\brm\b[^']*'|"[^"]*\brm\b[^"]*")\s+EXIT/.test(step3) &&
      /StrictHostKeyChecking=yes\b/.test(step3) && /UserKnownHostsFile=/.test(step3) &&
      /\[\s*-z\s+["']?\$\{?VPS_SSH_KNOWN_HOSTS\}?["']?\s*\][^\n]*\n(?:[^\n]*\n){0,2}\s*exit\s+1\b/.test(step3) &&
      !/StrictHostKeyChecking=(?:accept-new|no)\b/i.test(step3);
    if (!sshOk) errors.push('ci.yml: Step 3 SSH deploy branch must require non-empty VPS_SSH_KNOWN_HOSTS (fail-closed exit 1), 0600 ephemeral key in RUNNER_TEMP with EXIT trap cleanup, and StrictHostKeyChecking=yes (zero accept-new/no).');
    if (!/git\b.*fetch\b/.test(step3) || !/scripts\/encrypt-workspace-cookies\.mjs/.test(step3) || !/scripts\/migrate\.mjs/.test(step3) || !/systemctl\s+restart/.test(step3)) errors.push('ci.yml: Step 3 SSH deploy branch must run atomic git fetch/checkout, cookie encryption check, migrations, and service restart.');
    const hookBranchIdx = step3.indexOf('elif [ -n "${VPS_DEPLOY_HOOK_URL}" ]');
    const hookElseIdx = hookBranchIdx !== -1 ? step3.indexOf('\n          else', hookBranchIdx) : -1;
    const hookBranch = hookBranchIdx !== -1 ? step3.slice(hookBranchIdx, hookElseIdx !== -1 ? hookElseIdx : step3.length) : '';
    const hookOk = Boolean(hookBranch) &&
      /VPS_DEPLOY_HOOK_URL:\s*\$\{\{\s*secrets\.VPS_DEPLOY_HOOK_URL\s*\}\}/.test(step3) &&
      /API_SECRET_KEY:\s*\$\{\{\s*secrets\.API_SECRET_KEY\s*\}\}/.test(step3) &&
      /\bnode\s+scripts\/ci-deploy-webhook\.mjs\b/.test(hookBranch) &&
      !/\bcurl\b/.test(hookBranch);
    if (!hookOk) {
      errors.push('ci.yml: Step 3 must delegate VPS_DEPLOY_HOOK_URL deploy via bare-Node `node scripts/ci-deploy-webhook.mjs` (forbidding curl argv secrets/headers).');
    }
    if (!/\belse\b[\s\S]*\bexit\s+1\b/.test(step3.slice(hookBranchIdx !== -1 ? hookBranchIdx : 0)) || /skipping optional capsule deploy \(no-op\)/i.test(step3)) {
      errors.push('ci.yml: Step 3 must fail closed (else exit 1) when no deployment provider is configured.');
    }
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
  const step4Lines = splitJobSteps(deployLines).steps.find((s) => s.join('\n').includes('4. Post-Deploy Live Read-Only Verification'));
  const step4Norm = step4Lines ? normalizeStepLines(step4Lines) : [];
  const step4Indent = step4Lines ? (step4Lines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2 : 8;
  if (!step4Lines || !hasYamlKeyInSection(step4Norm, step4Indent, 'env', 'REQUIRE_WAKE_SHIELD_CRON_READY', /^['"]?(?:1|true)['"]?$/i)) {
    errors.push("ci.yml: Step 4 must set REQUIRE_WAKE_SHIELD_CRON_READY: '1' (or 'true') in env: for fail-closed Wake-Shield cron readiness.");
  }
  verifyWakeShieldRuntimeHygiene({ rootDir, errors });
  if (!/APP_PUBLIC_URL:.*vars\.APP_PUBLIC_URL\s*\|\|\s*secrets\.APP_PUBLIC_URL\s*\|\|\s*'https:\/\/app\.hymum\.com'/.test(step5) || !/verify-live[^\n]*--app-public-url/.test(step5)) errors.push('ci.yml: Step 5 verify-live must inject canonical APP_PUBLIC_URL for live Wake-Shield revision drift detection.');
  if (!/EXPECTED_COMMIT_SHA:.*inputs\.mode\s*==\s*'deploy_and_verify'/.test(step5)) errors.push('ci.yml: Step 5 EXPECTED_COMMIT_SHA must bind github.sha on both push and deploy_and_verify dispatch.');
}

export function checkOvernightOrchestratorWorkflow(jobs, fullText, errors) {
  const txt = String(fullText || '');
  const lines = txt.split('\n');
  const jobsIdx = lines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  const headerLines = jobsIdx === -1 ? lines : lines.slice(0, jobsIdx);
  if (!hasScheduleTrigger(txt) || !/cron:\s*['"]?17 3 \* \* \*['"]?/.test(txt)) errors.push("overnight-orchestrator.yml: must declare backup off-peak schedule cron '17 3 * * *'.");
  if (
    !hasYamlKeyInSection(headerLines, 0, 'concurrency', 'group', /^['"]?overnight-turbo-train['"]?$/) ||
    !hasYamlKeyInSection(headerLines, 0, 'concurrency', 'cancel-in-progress', /^['"]?false['"]?$/) ||
    !hasYamlKeyInSection(headerLines, 0, 'concurrency', 'queue', /^['"]?max['"]?$/)
  ) {
    errors.push('overnight-orchestrator.yml: concurrency must use static group "overnight-turbo-train" with cancel-in-progress: false and queue: max.');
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
  for (const jobId of ['phase1a-pass2', 'phase1a-pass3', 'phase1b-pass2', 'phase1b-pass3', 'creator-sync', 'taxonomy-harvester', 'taxonomy-harvester-pass2', 'creator-profile-metrics', 'domain-intelligence', 'maintenance-retention', 'kickoff-tail']) {
    const jLines = jobs.get(jobId);
    if (!jLines) continue;
    const { headerLines: jHead } = splitJobSteps(jLines);
    const ifVals = collectMultilineKeyEntries(jHead, new Set(['if']));
    if (!ifVals.some((e) => /always\(\)\s*&&\s*!cancelled\(\)/.test(e.value))) errors.push(`overnight-orchestrator.yml [job:${jobId}]: downstream stage must declare if: always() && !cancelled().`);
    if (!/^\s*needs:\s*\[[^\]]*\bpreflight-guard\b[^\]]*\]/m.test(jHead.join('\n')) || !ifVals.some((e) => e.value.includes("needs.preflight-guard.outputs.should_run == 'true'"))) {
      errors.push(`overnight-orchestrator.yml [job:${jobId}]: downstream stage must depend on preflight-guard and gate on needs.preflight-guard.outputs.should_run == 'true'.`);
    }
  }
  for (const [jid, up] of [['phase1a-pass2', 'daily-pulse'], ['phase1a-pass3', 'phase1a-pass2']]) {
    const pLines = jobs.get(jid) || [];
    const pTxt = pLines.join('\n');
    const pIfNorm = (collectMultilineKeyEntries(splitJobSteps(pLines).headerLines, new Set(['if']))[0]?.value || '').replace(/\s+/g, ' ');
    const pass2CrashFallbackOk = jid !== 'phase1a-pass2' || (
      pIfNorm.includes("needs.daily-pulse.result == 'failure' && needs.daily-pulse.outputs.needs_phase1a_resume == ''")
    );
    const pass3NoCascadeOk = jid !== 'phase1a-pass3' || !pIfNorm.includes("needs.phase1a-pass2.result == 'failure'");
    if (
      pLines.length > 0 &&
      (!new RegExp(`^\\s*needs:\\s*\\[[^\\]]*\\b${up}\\b[^\\]]*\\]`, 'm').test(pTxt) ||
        !pIfNorm.includes(`needs.${up}.outputs.needs_phase1a_resume == 'true'`) ||
        !pass2CrashFallbackOk || !pass3NoCascadeOk ||
        !hasYamlKeyInSection(pLines, 4, 'with', 'enable_serp_harvest', /^['"]?true['"]?$/))
    ) {
      errors.push(`overnight-orchestrator.yml [job:${jid}]: must depend on ${up}, gate on needs.${up}.outputs.needs_phase1a_resume == 'true'${jid === 'phase1a-pass2' ? ' (with single-retry pre-output failure fallback)' : ' (without cascading pre-output failure retry)'}, and set enable_serp_harvest: 'true'.`);
    }
  }
  const p1b2Lines = jobs.get('phase1b-pass2') || [];
  if (p1b2Lines.length > 0) {
    const p1b2Head = splitJobSteps(p1b2Lines).headerLines;
    const p1b2HeadTxt = p1b2Head.join('\n');
    const p1b2If = (collectMultilineKeyEntries(p1b2Head, new Set(['if']))[0]?.value || '').replace(/\s+/g, ' ');
    for (const reqDep of ['daily-pulse', 'phase1a-pass2', 'phase1a-pass3']) {
      if (!new RegExp(`^\\s*needs:\\s*\\[[^\\]]*\\b${reqDep}\\b[^\\]]*\\]`, 'm').test(p1b2HeadTxt)) {
        errors.push(`overnight-orchestrator.yml [job:phase1b-pass2]: needs must include "${reqDep}".`);
      }
    }
    const lastExecutedGateOk =
      p1b2If.includes("needs.phase1a-pass3.outputs.needs_resume == 'true'") &&
      p1b2If.includes("needs.phase1a-pass2.outputs.needs_resume == 'true'") &&
      p1b2If.includes("needs.daily-pulse.outputs.needs_resume == 'true'") &&
      p1b2If.includes("needs.phase1a-pass3.result == 'skipped'") &&
      p1b2If.includes("needs.phase1a-pass2.result == 'skipped'") &&
      p1b2If.includes("needs.phase1a-pass3.result == 'failure' && needs.phase1a-pass3.outputs.needs_resume == '' && !(needs.daily-pulse.result == 'failure' && needs.daily-pulse.outputs.needs_phase1a_resume == '')") &&
      p1b2If.includes("needs.phase1a-pass2.result == 'failure' && needs.phase1a-pass2.outputs.needs_resume == '' && !(needs.daily-pulse.result == 'failure' && needs.daily-pulse.outputs.needs_phase1a_resume == '')");
    if (!lastExecutedGateOk || !hasYamlKeyInSection(p1b2Lines, 4, 'with', 'enable_serp_harvest', /^['"]?false['"]?$/)) {
      errors.push("overnight-orchestrator.yml [job:phase1b-pass2]: must gate strictly on the last executed Stage-1 pass's outputs.needs_resume == 'true' (with single-retry pre-output failure fallback guarded by !(daily-pulse pre-output failure)) and set enable_serp_harvest: 'false'.");
    }
  }
  const p1b3Lines = jobs.get('phase1b-pass3') || [];
  if (p1b3Lines.length > 0 && (!p1b3Lines.join('\n').includes("needs.phase1b-pass2.outputs.needs_resume == 'true'") || !hasYamlKeyInSection(p1b3Lines, 4, 'with', 'enable_serp_harvest', /^['"]?false['"]?$/))) {
    errors.push("overnight-orchestrator.yml [job:phase1b-pass3]: must gate on needs.phase1b-pass2.outputs.needs_resume == 'true' and set enable_serp_harvest: 'false'.");
  }
  const tp2Txt = (jobs.get('taxonomy-harvester-pass2') || []).join('\n');
  if (tp2Txt && (!tp2Txt.includes("needs.taxonomy-harvester.outputs.needs_resume == 'true'") || !/^\s*needs:\s*\[[^\]]*\btaxonomy-harvester\b[^\]]*\]/m.test(tp2Txt))) {
    errors.push("overnight-orchestrator.yml [job:taxonomy-harvester-pass2]: must depend on taxonomy-harvester and gate on needs.taxonomy-harvester.outputs.needs_resume == 'true'.");
  }
  const cpmTxt = (jobs.get('creator-profile-metrics') || []).join('\n');
  if (cpmTxt && !/^\s*needs:\s*\[[^\]]*\btaxonomy-harvester-pass2\b[^\]]*\]/m.test(cpmTxt)) errors.push('overnight-orchestrator.yml [job:creator-profile-metrics]: must declare needs including taxonomy-harvester-pass2.');
  const csLines = jobs.get('creator-sync') || [];
  if (csLines.length > 0) {
    const csTxt = csLines.join('\n');
    for (const dep of ['phase1a-pass2', 'phase1a-pass3', 'phase1b-pass2', 'phase1b-pass3']) {
      if (!new RegExp(`^\\s*needs:\\s*\\[[^\\]]*\\b${dep}\\b[^\\]]*\\]`, 'm').test(csTxt)) {
        errors.push(`overnight-orchestrator.yml [job:creator-sync]: must declare needs including ${dep}.`);
      }
    }
    if (!hasYamlKeyInSection(csLines, 4, 'with', 'force_refresh', /^['"]?false['"]?$/)) errors.push("overnight-orchestrator.yml [job:creator-sync]: must pass explicit force_refresh: false.");
  }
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
    if (!NOTIFY_FANOUT_ACTION_RE.test(tTxt) || !tTxt.includes('/api/overnight/tail-drain/start') || !tTxt.includes('overnight_tail') || !tTxt.includes('github_run_id=${{ github.run_id }}')) {
      errors.push("overnight-orchestrator.yml [job:kickoff-tail]: must invoke notify-fanout against /api/overnight/tail-drain/start with trigger_source/source 'overnight_tail' and github_run_id=${{ github.run_id }}.");
    }
    for (const outKey of ['http_status', 'tail_stage', 'error_count']) {
      if (!hasYamlKeyInSection(tHead, 4, 'outputs', outKey, new RegExp(`steps\\.kickoff\\.outputs\\.${outKey}`))) {
        errors.push(`overnight-orchestrator.yml [job:kickoff-tail]: must expose ${outKey} output from kickoff step.`);
      }
    }
  }
  if (/\b(?:stage7_)?cutoff[_-]reached\b/i.test(txt)) {
    errors.push('overnight-orchestrator.yml: retired Stage 7 morning cutoff output/env is forbidden.');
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
    const dHeadTxt = dHead.join('\n');
    if (
      !/^\s*needs:\s*\[[^\]]*\bpreflight-guard\b[^\]]*\bkickoff-tail\b[^\]]*\]/m.test(dHeadTxt) ||
      !/^\s*needs:\s*\[[^\]]*\bphase1a-pass2\b[^\]]*\bphase1a-pass3\b[^\]]*\]/m.test(dHeadTxt)
    ) {
      errors.push('overnight-orchestrator.yml [job:overnight-digest]: needs must include preflight-guard, phase1a-pass2, phase1a-pass3 through kickoff-tail.');
    }
  }
}
