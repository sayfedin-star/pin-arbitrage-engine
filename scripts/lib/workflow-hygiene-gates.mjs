/**
 * scripts/lib/workflow-hygiene-gates.mjs
 *
 * PR #40 Pillar 2 static CI workflow hygiene locks (`<= 180 NL`, 0 SCCs):
 *  1. Fail-closed zero-checkout `ubuntu-slim` `finalize-gate` across Stages 1-5.
 *  2. Zero inline `exit 1` in Stage 1 `consolidate` (preserves `outputs.needs_resume`).
 *  3. Stage 1 & 2 Cache-vs-Fan-Out split with cheap `/api/cache/invalidate` fallback.
 */

import {
  SETUP_BRIDGE_ACTION_RE, SETUP_PAE_NODE_ACTION_RE, NOTIFY_FANOUT_ACTION_RE,
  extractGhaExpressions, splitJobSteps, normalizeStepLines, scanYamlSectionEntries,
  hasYamlKeyInSection, collectMultilineKeyEntries, unquoteScalar, splitTopLevelOp
} from './workflow-hygiene-rules.mjs';

const STAGE_FINALIZE_GATE_SPECS = Object.freeze({
  'keyword-intelligence-velocity.yml': ['dispatch', 'phase1a-serp', 'phase1b-velocity', 'consolidate'],
  'crawler-pipeline.yml': ['dispatch', 'crawl-fleet', 'consolidate'],
  'taxonomy-harvester.yml': ['plan-fleet', 'harvest-shard', 'finalize-and-notify'],
  'creator-profile-metrics.yml': ['plan-metrics', 'sync-metrics', 'finalize-and-notify'],
  'domain-intelligence.yml': ['plan-domains', 'enrich-domains', 'notify-cache'],
  'newborn-hunter.yml': ['dispatch', 'hunter-fleet', 'consolidate'],
  'related-pins-crawler.yml': ['check-seeds', 'crawl-seeds', 'plan-enrich', 'enrich-candidates', 'consolidate']
});
const OVERNIGHT_TOGGLE_OUTPUTS = Object.freeze([
  'run_stage2_creator_sync', 'stage2_has_due', 'run_stage3_taxonomy', 'run_stage4_creator_metrics', 'run_stage5_domain_intel'
]);
const OVERNIGHT_STAGE_TOGGLE_GATES = Object.freeze([
  ['creator-sync', 'run_stage2_creator_sync'],
  ['creator-sync', 'stage2_has_due'],
  ['taxonomy-harvester', 'run_stage3_taxonomy'],
  ['taxonomy-harvester-pass2', 'run_stage3_taxonomy'],
  ['creator-profile-metrics', 'run_stage4_creator_metrics'],
  ['domain-intelligence', 'run_stage5_domain_intel']
]);
const OVERNIGHT_DIGEST_ENABLED_ENVS = Object.freeze([
  ['STAGE2_ENABLED', 'run_stage2_creator_sync'],
  ['STAGE2_HAS_DUE', 'stage2_has_due'],
  ['STAGE3_ENABLED', 'run_stage3_taxonomy'],
  ['STAGE4_ENABLED', 'run_stage4_creator_metrics'],
  ['STAGE5_ENABLED', 'run_stage5_domain_intel']
]);
const FORBIDDEN_STAGE0_DUE_SKIP_RE = /\bstage[345]_has_due\b/;
const FANOUT_SPLIT_SPECS = Object.freeze({
  'keyword-intelligence-velocity.yml': {
    upstreamJobs: ['phase1a-serp', 'phase1b-velocity'], requireNoResume: true,
    allowZeroTaskIntakeSkip: true, marker: 'scripts/keyword-fleet.mjs --stage=consolidate'
  },
  'crawler-pipeline.yml': {
    upstreamJobs: ['crawl-fleet'], requireNoResume: false,
    allowZeroTaskIntakeSkip: false, marker: 'scripts/creator-fleet.mjs --stage=consolidate'
  }
});
const IF_KEY_SET = new Set(['if']);
const GATE_BANS = Object.freeze([
  [/^\s*(?:-\s*)?uses:\s*['"]?actions\/checkout@/m, 'zero-checkout gate must not invoke actions/checkout.'],
  [SETUP_BRIDGE_ACTION_RE, 'zero-DB gate must not invoke setup-db-bridge.'],
  [SETUP_PAE_NODE_ACTION_RE, 'ubuntu-slim gate must not invoke setup-pae-node.'],
  [NOTIFY_FANOUT_ACTION_RE, 'zero-secret gate must not invoke notify-fanout.'],
  [/\bsecrets\s*(?:\.|\[)/, 'zero-secret gate must not reference secrets.*.']
]);
const NONZERO_EXIT_RE = /\bexit\s+[1-9]\d*\b/;
const isEqStr = (c, l, r) => c === `${l} == '${r}'` || c === `${l} == "${r}"`;
const isNeqStr = (c, l, r) => c === `${l} != '${r}'` || c === `${l} != "${r}"`;

function isMaintFallbackIfValid(ifVal) {
  if (splitTopLevelOp(ifVal, '|').length !== 1) return false;
  const andClauses = splitTopLevelOp(ifVal, '&');
  if (!andClauses.includes('success()')) return false;
  return andClauses.some((clause) => {
    const orBranches = splitTopLevelOp(clause, '|');
    if (orBranches.length !== 2) return false;
    const hasRollup = orBranches.some((b) => isEqStr(b, 'steps.maint.outputs.rollup_refreshed', 'true'));
    const hasDeleted = orBranches.some((b) => {
      if (splitTopLevelOp(b, '|').length !== 1) return false;
      const subAnd = splitTopLevelOp(b, '&');
      return subAnd.length === 2 &&
        subAnd.some((c) => isNeqStr(c, 'steps.maint.outputs.total_deleted', '')) &&
        subAnd.some((c) => isNeqStr(c, 'steps.maint.outputs.total_deleted', '0'));
    });
    return hasRollup && hasDeleted;
  });
}

function extractNeedsSet(headerLines) {
  const out = new Set();
  for (let i = 0; i < headerLines.length; i++) {
    const m = headerLines[i].match(/^    needs:(.*)$/);
    if (!m) continue;
    const inline = m[1].replace(/\s+#.*$/, '').trim();
    if (inline.startsWith('[') && inline.endsWith(']')) {
      for (const tok of inline.slice(1, -1).split(',')) { const c = unquoteScalar(tok); if (c) out.add(c); }
    } else if (inline) { const c = unquoteScalar(inline); if (c) out.add(c); }
    else for (let j = i + 1; j < headerLines.length; j++) {
      if (!headerLines[j].trim() || /^\s*#/.test(headerLines[j])) continue;
      const item = headerLines[j].match(/^ {6,}-\s+(\S.*)$/);
      if (!item) break;
      const c = unquoteScalar(item[1]); if (c) out.add(c);
    }
  }
  return out;
}

function extractStepRunBody(stepLines) {
  const norm = normalizeStepLines(stepLines);
  for (let i = 0; i < norm.length; i++) {
    const m = norm[i].match(/^( +)run:(.*)$/);
    if (!m) continue;
    const indent = m[1].length, inline = m[2].replace(/\s+#.*$/, '').trim();
    if (inline && !/^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(inline)) return inline;
    const body = [];
    for (let j = i + 1; j < norm.length; j++) {
      if (!norm[j].trim()) { body.push(''); continue; }
      if ((norm[j].match(/^( *)/)?.[1]?.length ?? 0) <= indent) break;
      body.push(norm[j]);
    }
    return body.join('\n');
  }
  return null;
}

function checkFinalizeGateJob(fileName, reqNeeds, jobs, errors) {
  const gateLines = jobs.get('finalize-gate');
  if (!gateLines) { errors.push(`${fileName}: missing fail-closed terminal job "finalize-gate".`); return; }
  const gateText = gateLines.join('\n'), { headerLines, steps } = splitJobSteps(gateLines), headText = headerLines.join('\n');
  if (!/^\s*runs-on:\s*['"]?ubuntu-slim['"]?\s*(?:#.*)?$/m.test(headText)) errors.push(`${fileName} [job:finalize-gate]: must use runs-on: ubuntu-slim.`);
  const tmVal = Number(headText.match(/^\s*timeout-minutes:\s*(\d+)\s*(?:#.*)?$/m)?.[1] || 0);
  if (tmVal < 1 || tmVal > 5) errors.push(`${fileName} [job:finalize-gate]: timeout-minutes must be 1..5 (got ${tmVal || 'unset'}).`);
  for (const [re, msg] of GATE_BANS) if (re.test(gateText)) errors.push(`${fileName} [job:finalize-gate]: ${msg}`);
  const hasBareSecretsExpr =
    extractGhaExpressions(gateText).some((expr) => /\bsecrets\b/i.test(expr)) ||
    collectMultilineKeyEntries(gateLines, IF_KEY_SET).some((entry) => /\bsecrets\b/i.test(entry.value));
  if (hasBareSecretsExpr) errors.push(`${fileName} [job:finalize-gate]: zero-secret gate must not reference secrets (including bare secrets / toJSON(secrets)).`);
  const actualNeeds = extractNeedsSet(headerLines);
  for (const dep of reqNeeds) if (!actualNeeds.has(dep)) errors.push(`${fileName} [job:finalize-gate]: needs must include "${dep}".`);
  const andClauses = splitTopLevelOp(collectMultilineKeyEntries(headerLines, IF_KEY_SET)[0]?.value || '', '&');
  if (!andClauses.includes('always()') || !andClauses.includes('!cancelled()')) errors.push(`${fileName} [job:finalize-gate]: if: must gate on always() && !cancelled().`);
  const orBranches = splitTopLevelOp(andClauses.find((c) => c !== 'always()' && c !== '!cancelled()') || '', '|');
  for (const dep of reqNeeds) {
    const lhs = `needs.${dep}.result`;
    if (!orBranches.some((br) => { const p = splitTopLevelOp(br, '&'); return p.length === 2 && p.some((c) => isNeqStr(c, lhs, 'success')) && p.some((c) => isNeqStr(c, lhs, 'skipped')); })) errors.push(`${fileName} [job:finalize-gate]: if: must fail-closed on "${dep}" while allowing 'success' and 'skipped'.`);
  }
  const runBodies = steps.map(extractStepRunBody).filter((b) => b !== null);
  if (!runBodies.some((b) => /\bexit\s+1\b/.test(b))) errors.push(`${fileName} [job:finalize-gate]: must execute exit 1 in a run: step.`);
  if (runBodies.some((b) => b.includes('${{') && b.includes('}}'))) errors.push(`${fileName} [job:finalize-gate]: forbidden \${{ ... }} interpolation inside run: block.`);
}

function isConsolidateOutcomeClause(clause, allowZeroTaskIntakeSkip) {
  if (isEqStr(clause, 'steps.consolidate.outcome', 'success')) return true;
  if (!allowZeroTaskIntakeSkip) return false;
  const orParts = splitTopLevelOp(clause, '|');
  if (orParts.length !== 2 || !orParts.some((p) => isEqStr(p, 'steps.consolidate.outcome', 'success'))) return false;
  const skipAnd = splitTopLevelOp(orParts.find((p) => !isEqStr(p, 'steps.consolidate.outcome', 'success')) || '', '&');
  return skipAnd.some((c) => isEqStr(c, 'steps.consolidate.outcome', 'skipped')) && skipAnd.some((c) => isEqStr(c, 'needs.dispatch.outputs.task_count', '0')) && skipAnd.some((c) => isNeqStr(c, 'inputs.intake_batch_id', ''));
}

function checkStageFanoutSplit(fileName, spec, jobs, errors) {
  const consLines = jobs.get('consolidate');
  if (!consLines) return;
  let hasConsolidateId = false;
  const [fanoutSteps, invalidateSteps] = [[], []];
  for (const stepLines of splitJobSteps(consLines).steps) {
    const norm = normalizeStepLines(stepLines), runBody = extractStepRunBody(stepLines);
    if (fileName === 'keyword-intelligence-velocity.yml' && runBody && NONZERO_EXIT_RE.test(runBody)) errors.push('keyword-intelligence-velocity.yml [job:consolidate]: inline exit 1 is forbidden (breaks outputs.needs_resume — use finalize-gate).');
    if (runBody?.includes(spec.marker) && norm.some((l) => /^\s*id:\s*['"]?consolidate['"]?\s*(?:#.*)?$/.test(l))) hasConsolidateId = true;
    if (!NOTIFY_FANOUT_ACTION_RE.test(stepLines.join('\n'))) continue;
    const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    const endpoint = scanYamlSectionEntries(norm, secIndent, 'with').find(([k]) => k === 'endpoint')?.[1] || '';
    const ifVal = collectMultilineKeyEntries(norm, IF_KEY_SET)[0]?.value || '';
    const [hasF, hasI] = [endpoint.includes('/api/cache/post-crawl-fanout'), endpoint.includes('/api/cache/invalidate')];
    if (hasF && hasI) errors.push(`${fileName} [job:consolidate]: must split /api/cache/post-crawl-fanout and /api/cache/invalidate into separate notify-fanout steps.`);
    else if (hasF) fanoutSteps.push(ifVal); else if (hasI) invalidateSteps.push(ifVal);
  }
  if (!hasConsolidateId) errors.push(`${fileName} [job:consolidate]: consolidation run step must declare id: consolidate.`);
  if (fanoutSteps.length === 0) errors.push(`${fileName} [job:consolidate]: missing gated /api/cache/post-crawl-fanout notify-fanout step.`);
  for (const ifVal of fanoutSteps) {
    const andClauses = splitTopLevelOp(ifVal, '&');
    if (!andClauses.some((c) => isNeqStr(c, 'inputs.trigger_source', 'overnight'))) errors.push(`${fileName} [job:consolidate]: /api/cache/post-crawl-fanout must require inputs.trigger_source != 'overnight'.`);
    if (!andClauses.some((c) => isConsolidateOutcomeClause(c, spec.allowZeroTaskIntakeSkip))) errors.push(`${fileName} [job:consolidate]: /api/cache/post-crawl-fanout must require steps.consolidate.outcome == 'success'.`);
    for (const up of spec.upstreamJobs) {
      const lhs = `needs.${up}.result`;
      if (!andClauses.some((c) => { const p = splitTopLevelOp(c, '|'); return p.length === 2 && p.some((x) => isEqStr(x, lhs, 'success')) && p.some((x) => isEqStr(x, lhs, 'skipped')); })) errors.push(`${fileName} [job:consolidate]: /api/cache/post-crawl-fanout must gate on ${up} success/skipped.`);
    }
    if (spec.requireNoResume && !andClauses.some((c) => isNeqStr(c, 'steps.consolidate.outputs.resume_dispatched', 'true'))) errors.push(`${fileName} [job:consolidate]: /api/cache/post-crawl-fanout must require steps.consolidate.outputs.resume_dispatched != 'true'.`);
    if (fileName === 'keyword-intelligence-velocity.yml' && !andClauses.some((c) => isNeqStr(c, 'steps.consolidate.outputs.phase1b_incomplete_terminal', 'true'))) errors.push(`${fileName} [job:consolidate]: /api/cache/post-crawl-fanout must require steps.consolidate.outputs.phase1b_incomplete_terminal != 'true'.`);
  }
  if (!invalidateSteps.some((v) => { const a = splitTopLevelOp(v, '&'); return a.includes('always()') && a.includes('!cancelled()') && a.some((c) => (c.startsWith('!(') && (c.includes('trigger_source') || c.includes('consolidate.outcome'))) || /\.outcome\s*==\s*['"]skipped['"]/.test(c)); })) errors.push(`${fileName} [job:consolidate]: missing cheap /api/cache/invalidate fallback gated on always() && !cancelled() when fan-out did not run.`);
  if (fileName === 'keyword-intelligence-velocity.yml' && !invalidateSteps.some((v) => v.includes("steps.consolidate.outputs.phase1b_incomplete_terminal != 'true'"))) {
    errors.push('keyword-intelligence-velocity.yml [job:consolidate]: Step 6b /api/cache/invalidate negation must mirror steps.consolidate.outputs.phase1b_incomplete_terminal != \'true\'.');
  }
}

function checkStage5RollupFirstContract(jobs, errors) {
  const planLines = jobs.get('plan-domains');
  if (planLines) {
    const { headerLines } = splitJobSteps(planLines);
    if (!hasYamlKeyInSection(headerLines, 4, 'outputs', 'rollup_ran', /steps\.plan\.outputs\.rollup_ran/)) {
      errors.push('domain-intelligence.yml [job:plan-domains]: must expose rollup_ran output from steps.plan.outputs.rollup_ran.');
    }
    if (!hasYamlKeyInSection(headerLines, 4, 'outputs', 'rollup_mutated', /steps\.plan\.outputs\.rollup_mutated/)) {
      errors.push('domain-intelligence.yml [job:plan-domains]: must expose rollup_mutated output from steps.plan.outputs.rollup_mutated.');
    }
    if (hasYamlKeyInSection(headerLines, 4, 'outputs', 'needs_rollup', /.+/)) {
      errors.push('domain-intelligence.yml [job:plan-domains]: stale needs_rollup output must be replaced by rollup_ran.');
    }
  }
  const notifyLines = jobs.get('notify-cache');
  if (notifyLines) {
    const { headerLines } = splitJobSteps(notifyLines);
    const ifVal = collectMultilineKeyEntries(headerLines, IF_KEY_SET)[0]?.value || '';
    if (!ifVal.includes("needs.plan-domains.outputs.rollup_ran == 'true'")) {
      errors.push("domain-intelligence.yml [job:notify-cache]: if: must gate on needs.plan-domains.outputs.rollup_ran == 'true'.");
    }
    if (!ifVal.includes("needs.plan-domains.outputs.rollup_mutated == 'true'")) {
      errors.push("domain-intelligence.yml [job:notify-cache]: if: must gate on needs.plan-domains.outputs.rollup_mutated == 'true'.");
    }
    if (/\bneeds_rollup\b/.test(ifVal)) {
      errors.push('domain-intelligence.yml [job:notify-cache]: stale needs_rollup reference in if: must use rollup_ran.');
    }
  }
}

function checkOvernightStageTogglesAndFallback(jobs, errors) {
  const preLines = jobs.get('preflight-guard');
  if (preLines) {
    const { headerLines } = splitJobSteps(preLines);
    for (const outKey of OVERNIGHT_TOGGLE_OUTPUTS) {
      if (!hasYamlKeyInSection(headerLines, 4, 'outputs', outKey, new RegExp(`steps\\.preflight\\.outputs\\.${outKey}`))) {
        errors.push(`overnight-orchestrator.yml [job:preflight-guard]: must expose ${outKey} output.`);
      }
    }
    if (FORBIDDEN_STAGE0_DUE_SKIP_RE.test(headerLines.join('\n'))) {
      errors.push('overnight-orchestrator.yml [job:preflight-guard]: must NOT skip Stages 3/4/5 at Stage 0 (only stage2_has_due is permitted).');
    }
  }
  for (const [jobId, outKey] of OVERNIGHT_STAGE_TOGGLE_GATES) {
    const jLines = jobs.get(jobId);
    if (!jLines) continue;
    const { headerLines } = splitJobSteps(jLines);
    const ifVal = collectMultilineKeyEntries(headerLines, IF_KEY_SET)[0]?.value || '';
    const andClauses = splitTopLevelOp(ifVal, '&');
    if (!andClauses.some((c) => isEqStr(c, `needs.preflight-guard.outputs.${outKey}`, 'true'))) {
      errors.push(`overnight-orchestrator.yml [job:${jobId}]: if: must gate on needs.preflight-guard.outputs.${outKey} == 'true'.`);
    }
    if (jobId !== 'creator-sync' && FORBIDDEN_STAGE0_DUE_SKIP_RE.test(ifVal)) {
      errors.push(`overnight-orchestrator.yml [job:${jobId}]: must NOT skip Stages 3/4/5 via Stage 0 due probes.`);
    }
  }
  const maintLines = jobs.get('maintenance-retention');
  if (maintLines) {
    let hasMaintStep = false;
    let hasFallbackNotify = false;
    for (const stepLines of splitJobSteps(maintLines).steps) {
      const norm = normalizeStepLines(stepLines);
      const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      const runBody = extractStepRunBody(stepLines);
      if (runBody?.includes('scripts/maintenance-retention.mjs')) {
        hasMaintStep = true;
        if (!norm.some((l) => /^\s*id:\s*['"]?maint['"]?\s*(?:#.*)?$/.test(l))) {
          errors.push('overnight-orchestrator.yml [job:maintenance-retention]: maintenance-retention step must declare id: maint.');
        }
        const envEntries = new Map(scanYamlSectionEntries(norm, secIndent, 'env'));
        if (!/needs\.domain-intelligence\.result/.test(envEntries.get('STAGE5_RESULT') || '')) {
          errors.push('overnight-orchestrator.yml [job:maintenance-retention]: must pass STAGE5_RESULT from needs.domain-intelligence.result.');
        }
        if (!/needs\.preflight-guard\.outputs\.run_stage5_domain_intel/.test(envEntries.get('STAGE5_ENABLED') || '')) {
          errors.push('overnight-orchestrator.yml [job:maintenance-retention]: must pass STAGE5_ENABLED from needs.preflight-guard.outputs.run_stage5_domain_intel.');
        }
        if (!/needs\.domain-intelligence\.outputs\.rollup_ran/.test(envEntries.get('STAGE5_ROLLUP_RAN') || '')) {
          errors.push('overnight-orchestrator.yml [job:maintenance-retention]: must pass STAGE5_ROLLUP_RAN from needs.domain-intelligence.outputs.rollup_ran.');
        }
      }
      if (NOTIFY_FANOUT_ACTION_RE.test(stepLines.join('\n'))) {
        const ifVal = collectMultilineKeyEntries(norm, IF_KEY_SET)[0]?.value || '';
        const withMap = new Map(scanYamlSectionEntries(norm, secIndent, 'with'));
        const ep = withMap.get('endpoint') || '';
        const scopes = withMap.get('scopes') || '';
        const hasAllScopes = ['domains', 'pins', 'folders', 'pulse'].every((s) => new RegExp(`\\b${s}\\b`).test(scopes));
        if (
          isMaintFallbackIfValid(ifVal) &&
          ep.includes('/api/cache/invalidate') &&
          !withMap.has('workspace-id') &&
          hasAllScopes
        ) {
          hasFallbackNotify = true;
        }
      }
    }
    if (hasMaintStep && !hasFallbackNotify) {
      errors.push("overnight-orchestrator.yml [job:maintenance-retention]: missing Step 5 global /api/cache/invalidate fallback gated on success() && (steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0')).");
    }
  }
  const digLines = jobs.get('overnight-digest');
  if (digLines) {
    const digStep = splitJobSteps(digLines).steps.find((st) => extractStepRunBody(st)?.includes('scripts/overnight-digest.mjs'));
    if (digStep) {
      const norm = normalizeStepLines(digStep);
      const secIndent = (digStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      const envEntries = new Map(scanYamlSectionEntries(norm, secIndent, 'env'));
      for (const [envKey, outKey] of OVERNIGHT_DIGEST_ENABLED_ENVS) {
        if (!new RegExp(`needs\\.preflight-guard\\.outputs\\.${outKey}`).test(envEntries.get(envKey) || '')) {
          errors.push(`overnight-orchestrator.yml [job:overnight-digest]: must pass ${envKey} from needs.preflight-guard.outputs.${outKey}.`);
        }
      }
    }
  }
}

function checkDailyPulsePhase1AResumeOutputs(jobs, wfHeaderLines, errors) {
  const consLines = jobs.get('consolidate');
  if (consLines) {
    const { headerLines } = splitJobSteps(consLines);
    for (const outKey of ['needs_phase1a_resume', 'remaining_phase1a_due', 'phase1b_incomplete_terminal']) {
      if (!hasYamlKeyInSection(headerLines, 4, 'outputs', outKey, new RegExp(`steps\\.consolidate\\.outputs\\.${outKey}`))) {
        errors.push(`keyword-intelligence-velocity.yml [job:consolidate]: must expose ${outKey} output.`);
      }
    }
  }
  const gateLines = jobs.get('finalize-gate');
  if (gateLines) {
    const gateIf = collectMultilineKeyEntries(splitJobSteps(gateLines).headerLines, IF_KEY_SET)[0]?.value || '';
    if (!gateIf.includes("inputs.trigger_source != 'overnight'") || !gateIf.includes("needs.consolidate.outputs.phase1b_incomplete_terminal == 'true'")) {
      errors.push("keyword-intelligence-velocity.yml [job:finalize-gate]: must trip on daytime (inputs.trigger_source != 'overnight' && needs.consolidate.outputs.phase1b_incomplete_terminal == 'true').");
    }
  }
  if (Array.isArray(wfHeaderLines) && wfHeaderLines.length > 0) {
    const headerTxt = wfHeaderLines.join('\n');
    for (const outKey of ['needs_phase1a_resume', 'remaining_phase1a_due']) {
      if (!new RegExp(`\\b${outKey}:[\\s\\S]*?\\bvalue:\\s*\\$\\{\\{\\s*jobs\\.consolidate\\.outputs\\.${outKey}\\s*\\}\\}`).test(headerTxt)) {
        errors.push(`keyword-intelligence-velocity.yml: workflow_call must expose ${outKey} output from jobs.consolidate.outputs.${outKey}.`);
      }
    }
  }
}

function checkStage4FinalizeAndSkipAutolink(jobs, errors) {
  const syncJob = (jobs.get('sync-metrics') || []).join('\n');
  if (syncJob && !/scripts\/creator-profile-metrics\.mjs\s+--skip-autolink\b/.test(syncJob)) {
    errors.push('creator-profile-metrics.yml [job:sync-metrics]: shard workers must pass --skip-autolink.');
  }
  const finJob = (jobs.get('finalize-and-notify') || []).join('\n');
  if (finJob && !/scripts\/creator-profile-metrics\.mjs\s+--finalize\b/.test(finJob)) {
    errors.push('creator-profile-metrics.yml [job:finalize-and-notify]: must invoke node scripts/creator-profile-metrics.mjs --finalize.');
  }
}

export function checkStageFailClosedGatesAndFanoutSplit(fileName, jobs, errors, wfHeaderLines = null) {
  if (STAGE_FINALIZE_GATE_SPECS[fileName]) checkFinalizeGateJob(fileName, STAGE_FINALIZE_GATE_SPECS[fileName], jobs, errors);
  if (FANOUT_SPLIT_SPECS[fileName]) checkStageFanoutSplit(fileName, FANOUT_SPLIT_SPECS[fileName], jobs, errors);
  if (fileName === 'keyword-intelligence-velocity.yml') checkDailyPulsePhase1AResumeOutputs(jobs, wfHeaderLines, errors);
  if (fileName === 'creator-profile-metrics.yml') checkStage4FinalizeAndSkipAutolink(jobs, errors);
  if (fileName === 'domain-intelligence.yml') checkStage5RollupFirstContract(jobs, errors);
  if (fileName === 'overnight-orchestrator.yml') checkOvernightStageTogglesAndFallback(jobs, errors);
}
