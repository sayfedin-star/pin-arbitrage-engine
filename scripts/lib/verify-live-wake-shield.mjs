/**
 * scripts/lib/verify-live-wake-shield.mjs
 *
 * Pure zero-dependency Wake-Shield cron-readiness evaluator for bare-Node live verification
 * (`<= 110 NL`, 0 third-party transitive imports, 0 dead runtime exports).
 */

const STRICT_TRUTHY_VALUES = new Set(['1', 'true', 'yes']);

function readHeaderValue(responseHeaders, name) {
  if (!responseHeaders) return '';
  if (typeof responseHeaders.get === 'function') return String(responseHeaders.get(name) ?? '').trim();
  const lower = name.toLowerCase();
  const hit = Object.entries(responseHeaders).find(([k]) => String(k).toLowerCase() === lower);
  return hit ? String(hit[1] ?? '').trim() : '';
}

export function evaluateWakeShieldCronReadiness({
  cfRayHeader = '',
  wakeShieldRevHeader = '',
  wakeShieldCronReadyHeader = '',
  responseHeaders = null,
  strict = false
} = {}) {
  const cfRay = String(cfRayHeader || readHeaderValue(responseHeaders, 'cf-ray') || '').trim();
  const wakeShieldRev = String(wakeShieldRevHeader || readHeaderValue(responseHeaders, 'x-pae-wake-shield-rev') || '').trim();
  const cronReady = String(wakeShieldCronReadyHeader || readHeaderValue(responseHeaders, 'x-pae-wake-shield-cron-ready') || '').trim();
  const viaEdge = Boolean(cfRay || wakeShieldRev || cronReady);
  const strictMode = Boolean(strict);

  if (!viaEdge) {
    return {
      pass: true,
      nonFatal: true,
      state: 'bypassed_direct_origin',
      viaEdge: false,
      cronReady: null,
      warning: null,
      detail: 'Direct/loopback target (no Wake-Shield edge headers observed; cron readiness bypassed) [non-fatal]'
    };
  }
  if (cronReady === '1') {
    return {
      pass: true,
      nonFatal: false,
      state: 'ready',
      viaEdge: true,
      cronReady: '1',
      warning: null,
      detail: `x-pae-wake-shield-cron-ready=1 (GITHUB_TOKEN/GITHUB_PAT configured on Wake-Shield edge${cfRay ? `, cf-ray=${cfRay}` : ''})`
    };
  }

  const code = cronReady === '0' ? 'wake_shield_cron_secret_missing' : 'wake_shield_cron_header_missing';
  const normalizedCronReady = cronReady || null;
  const desc = cronReady === '0'
    ? `x-pae-wake-shield-cron-ready=0 (GITHUB_TOKEN/GITHUB_PAT missing or invalid on Wake-Shield edge; 01:17 UTC cron will miss${cfRay ? `, cf-ray=${cfRay}` : ''})`
    : `x-pae-wake-shield-cron-ready=${normalizedCronReady ?? 'missing'} on Wake-Shield edge response${cfRay ? ` (cf-ray=${cfRay})` : ''}`;

  if (strictMode) {
    return {
      pass: false,
      nonFatal: false,
      state: 'not_ready',
      viaEdge: true,
      cronReady: normalizedCronReady,
      warning: code,
      error: code,
      detail: `FAIL: ${desc} [fail-closed]`
    };
  }
  return {
    pass: true,
    nonFatal: true,
    state: 'not_ready',
    viaEdge: true,
    cronReady: normalizedCronReady,
    warning: code,
    detail: `WARNING: ${desc} [non-fatal]`
  };
}

export function recordWakeShieldCronCheck({ health, env, addCheck, evaluateFn = evaluateWakeShieldCronReadiness }) {
  const strict = STRICT_TRUTHY_VALUES.has(String(env?.REQUIRE_WAKE_SHIELD_CRON_READY || '').trim().toLowerCase());
  const wsCronEval = evaluateFn({
    cfRayHeader: health?.cfRay,
    wakeShieldRevHeader: health?.wakeShieldRev,
    wakeShieldCronReadyHeader: health?.wakeShieldCronReady,
    strict
  });
  if (wsCronEval.viaEdge) {
    const label = strict
      ? 'Cloudflare Wake-Shield Cron Readiness (Fail-Closed)'
      : 'Cloudflare Wake-Shield Cron Readiness (Diagnostic Telemetry)';
    addCheck(label, wsCronEval.pass, wsCronEval.detail, {
      state: wsCronEval.state,
      cronReady: wsCronEval.cronReady,
      warning: wsCronEval.warning,
      strict,
      ...(wsCronEval.error ? { error: wsCronEval.error } : {})
    });
  }
  return wsCronEval;
}
