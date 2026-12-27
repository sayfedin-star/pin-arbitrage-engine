/**
 * tests/248-pr07-wakeshield-and-formatter.test.mjs
 *
 * PR-07 Wave 1 Track 3 Offline Behavioral Regression Suite (<= 490 NL, LF-only, 0 node:fs, 0 public IPs):
 *   1. P1-3 Wake-Shield Cron Observability & Structured Config Failure Logging:
 *      - `workers/wake-shield/wrangler.toml` enables native `[observability]` (`enabled = true`),
 *        preserves `[triggers]` (`crons = ["17 1 * * *"]`), stays LF-only/BOM-free, and passes hygiene.
 *      - `handleScheduledOvernightTrigger` logs redacted single-line JSON (`event: 'scheduled_config_invalid'`,
 *        `has_github_token`, `has_instabox_creds`) before rethrowing config errors with zero secret leaks.
 *      - Successful cron runs log `scheduled_trigger_started` and `github_dispatch_succeeded` diagnostics.
 *   2. P2-1 Unclamped Follower Metrics (`cap: 0`) & Nullish Coalescing (`??`) in Pinterest Parsers:
 *      - `formatPin` preserves `>10M` follower & board pin counts unclamped while keeping exact `10M`/`10M+`
 *        clamp sentinels at `10_000_001`, and preserves explicit `0` via `??` without secondary fallthrough.
 *      - `extractPinFromHtml` preserves `>10M` creator followers (SSR + Relay v3), explicit `0` followers,
 *        and `>10M` meta / JSON-LD interaction counts unclamped.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import wakeShieldWorker, { _resetWakeShieldState } from '../workers/wake-shield/src/index.mjs';
import { handleScheduledOvernightTrigger } from '../workers/wake-shield/src/scheduled-cron.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { extractPinFromHtml } from '../src/core/pinterest/pin-html-extractor.mjs';
import { PINTEREST_CEILING_VALUE, parseCleanMetric } from '../src/core/pinterest/pin-metrics.mjs';
import { checkInstaboxHardcodedMachineId } from '../scripts/lib/workflow-hygiene-security.mjs';
import { withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function resolveBashExecutable() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
    : ['bash', '/bin/bash'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return bin;
  }
  return null;
}

function inspectWranglerTomlSections(relPath) {
  const bashBin = resolveBashExecutable();
  assert.ok(bashBin, 'Bash executable must be available to inspect wrangler.toml');
  const script = [
    'set -euo pipefail',
    'file="$1"',
    'has_cr=0; has_bom=0; line_no=0; section=""; obs_enabled=0; cron_ok=0; has_name=0; has_main=0',
    'while IFS= read -r raw || [ -n "$raw" ]; do',
    '  line_no=$((line_no + 1))',
    '  case "$raw" in *$\'\\r\'*) has_cr=1 ;; esac',
    '  if [ "$line_no" -eq 1 ]; then',
    '    case "$raw" in $\'\\xef\\xbb\\xbf\'*) has_bom=1 ;; esac',
    '  fi',
    '  line="${raw%%#*}"',
    '  line="${line#"${line%%[![:space:]]*}"}"',
    '  line="${line%"${line##*[![:space:]]}"}"',
    '  [ -z "$line" ] && continue',
    '  case "$line" in',
    '    \\[*\\]) section="$line"; continue ;;',
    '  esac',
    '  if [ -z "$section" ] && [[ "$line" =~ ^name[[:space:]]*=[[:space:]]*\\"pae-wake-shield\\"$ ]]; then has_name=1; fi',
    '  if [ -z "$section" ] && [[ "$line" =~ ^main[[:space:]]*=[[:space:]]*\\"src/index\\.mjs\\"$ ]]; then has_main=1; fi',
    '  if [ "$section" = "[observability]" ] && [[ "$line" =~ ^enabled[[:space:]]*=[[:space:]]*true$ ]]; then obs_enabled=1; fi',
    '  if [ "$section" = "[triggers]" ] && [[ "$line" =~ ^crons[[:space:]]*=[[:space:]]*\\[[[:space:]]*\\"17[[:space:]]1[[:space:]]\\*[[:space:]]\\*[[:space:]]\\*\\"[[:space:]]*\\]$ ]]; then cron_ok=1; fi',
    'done < "$file"',
    'printf \'{"hasCr":%d,"hasBom":%d,"hasName":%d,"hasMain":%d,"obsEnabled":%d,"cronOk":%d}\' "$has_cr" "$has_bom" "$has_name" "$has_main" "$obs_enabled" "$cron_ok"'
  ].join('\n');
  const run = spawnSync(bashBin, ['-c', script, 'inspect-wrangler', relPath], {
    encoding: 'utf8',
    cwd: process.cwd()
  });
  assert.equal(run.status, 0, `wrangler.toml inspector failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

async function captureConsoleAll(fn) {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const logs = [];
  const warns = [];
  const errors = [];
  const fmt = (args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log = (...args) => { logs.push(fmt(args)); };
  console.warn = (...args) => { warns.push(fmt(args)); };
  console.error = (...args) => { errors.push(fmt(args)); };
  try {
    const value = await fn();
    return { value, logs, warns, errors };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

describe('248A. P1-3 Wake-Shield Cron Observability & Structured Config Failure Logging', () => {
  it('1. enables [observability] (enabled = true) in workers/wake-shield/wrangler.toml while preserving cron trigger & file hygiene', () => {
    const parsed = inspectWranglerTomlSections('workers/wake-shield/wrangler.toml');
    assert.deepEqual(parsed, {
      hasCr: 0,
      hasBom: 0,
      hasName: 1,
      hasMain: 1,
      obsEnabled: 1,
      cronOk: 1
    });

    const secErrors = [];
    checkInstaboxHardcodedMachineId(process.cwd(), secErrors);
    assert.deepEqual(secErrors, [], 'workers/wake-shield/wrangler.toml must stay free of hardcoded machine IDs');
  });

  it('2. logs secret-redacted scheduled_config_invalid JSON before rethrowing on missing GITHUB_TOKEN or invalid config', async () => {
    const fixedNow = Date.UTC(2026, 11, 27, 1, 17, 0);
    const fakeSecrets = {
      INSTABOX_MACHINE_ID: 'm_fake_secret_vm_248_9911',
      INSTABOX_API_KEY: 'ibk_FakeSecretInstaboxKey2488822',
      SHIELD_PIN: 'pin-fake-secret-248-7733',
      API_SECRET_KEY: 'pae_fake_origin_secret_248_6644'
    };

    let outboundFetches = 0;
    await withMockedGlobalFetch(async () => {
      outboundFetches += 1;
      return new Response(null, { status: 204 });
    }, async () => {
      // (a) Missing GITHUB_TOKEN with InstaBox & Shield secrets present -> logs redacted JSON, rethrows, 0 leaks, 0 fetches
      let missingErr = null;
      const { errors: missingErrors, logs: missingLogs } = await captureConsoleAll(async () => {
        try {
          await handleScheduledOvernightTrigger({ scheduledTime: fixedNow, cron: '17 1 * * *' }, { ...fakeSecrets }, {}, { nowMs: fixedNow });
        } catch (err) {
          missingErr = err;
        }
      });

      assert.ok(missingErr instanceof Error, 'Missing GITHUB_TOKEN must reject deterministically');
      assert.match(missingErr.message, /GITHUB_TOKEN/);
      assert.equal(missingLogs.length, 0, 'Invalid config must not emit started/succeeded logs');
      assert.equal(missingErrors.length, 1, 'Expected exactly one structured console.error entry');
      assert.equal(missingErrors[0].includes('\n') || missingErrors[0].includes('\r'), false, 'Error log must be single-line JSON');

      const missingLog = JSON.parse(missingErrors[0]);
      assert.deepEqual(
        [missingLog.component, missingLog.event, missingLog.has_github_token, missingLog.has_instabox_creds, missingLog.scheduledForUtc],
        ['wake-shield:scheduled-cron', 'scheduled_config_invalid', false, true, '2026-12-27T01:17:00.000Z']
      );
      assert.match(missingLog.message, /GITHUB_TOKEN/);

      const combinedMissing = [missingErr.message, ...missingErrors].join('\n');
      for (const secretVal of Object.values(fakeSecrets)) {
        assert.equal(combinedMissing.includes(secretVal), false, `Config failure output leaked secret: ${secretVal}`);
      }

      // (b) Partial InstaBox creds (no machine ID) + missing GITHUB_TOKEN -> has_instabox_creds: false
      let partialErr = null;
      const { errors: partialErrors } = await captureConsoleAll(async () => {
        try {
          await handleScheduledOvernightTrigger(
            { scheduledTime: fixedNow },
            { INSTABOX_API_KEY: fakeSecrets.INSTABOX_API_KEY, SHIELD_PIN: fakeSecrets.SHIELD_PIN },
            {},
            { nowMs: fixedNow }
          );
        } catch (err) {
          partialErr = err;
        }
      });
      assert.ok(partialErr instanceof Error);
      const partialLog = JSON.parse(partialErrors[0]);
      assert.deepEqual(
        [partialLog.event, partialLog.has_github_token, partialLog.has_instabox_creds],
        ['scheduled_config_invalid', false, false]
      );

      // (c) Valid GITHUB_TOKEN + invalid GITHUB_REPOSITORY -> has_github_token: true, zero token leak
      const ghToken = 'ghp_ValidSecretToken248MustNotLeak';
      let badRepoErr = null;
      const { errors: badRepoErrors } = await captureConsoleAll(async () => {
        try {
          await handleScheduledOvernightTrigger(
            { scheduledTime: fixedNow },
            { GITHUB_TOKEN: ghToken, GITHUB_REPOSITORY: 'org/../evil', SHIELD_PIN: fakeSecrets.SHIELD_PIN },
            {},
            { nowMs: fixedNow }
          );
        } catch (err) {
          badRepoErr = err;
        }
      });
      assert.ok(badRepoErr instanceof Error);
      const badRepoLog = JSON.parse(badRepoErrors[0]);
      assert.deepEqual(
        [badRepoLog.event, badRepoLog.has_github_token, badRepoLog.has_instabox_creds],
        ['scheduled_config_invalid', true, false]
      );
      assert.equal([badRepoErr.message, ...badRepoErrors].join('\n').includes(ghToken), false);

      // (d) Control-character GITHUB_TOKEN -> has_github_token: false, zero token leak
      const badControlToken = 'ghp_ControlCharToken248LeakCheck\r\nX-Evil: 1';
      let ctrlErr = null;
      const { errors: ctrlErrors } = await captureConsoleAll(async () => {
        try {
          await handleScheduledOvernightTrigger({ scheduledTime: fixedNow }, { GITHUB_TOKEN: badControlToken }, {}, { nowMs: fixedNow });
        } catch (err) {
          ctrlErr = err;
        }
      });
      assert.ok(ctrlErr instanceof Error);
      const ctrlLog = JSON.parse(ctrlErrors[0]);
      assert.deepEqual([ctrlLog.event, ctrlLog.has_github_token], ['scheduled_config_invalid', false]);
      assert.equal([ctrlErr.message, ...ctrlErrors].join('\n').includes('ghp_ControlCharToken248LeakCheck'), false);
    });

    assert.equal(outboundFetches, 0, 'Config validation failures must issue zero outbound fetches');
  });

  it('3. emits structured start & completion cron diagnostics on successful trigger without leaking any secrets', async () => {
    _resetWakeShieldState();
    const fixedNow = Date.UTC(2026, 11, 27, 1, 17, 0);
    const env = {
      GITHUB_TOKEN: 'ghp_SuccessCronSecretToken24888',
      INSTABOX_MACHINE_ID: 'm_cron_diag_vm_248',
      INSTABOX_API_KEY: 'ibk_SuccessCronInstaboxSecret248',
      SHIELD_PIN: 'pin-success-cron-248'
    };

    const { value: result, logs, errors } = await captureConsoleAll(() =>
      withMockedGlobalFetch(async (url, init = {}) => {
        const u = String(url);
        if (u.includes('api.instabox.sh')) {
          if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
          return new Response(JSON.stringify({ id: 'op_248', state: 'resuming', phase: 'booting' }), { status: 202 });
        }
        return new Response(null, { status: 204 });
      }, () => wakeShieldWorker.scheduled({ scheduledTime: fixedNow, cron: '17 1 * * *' }, env, {}))
    );

    assert.equal(result.ok, true);
    assert.equal(errors.length, 0);
    assert.equal(logs.length, 2, 'Expected structured start and completion logs');
    const [startLog, doneLog] = logs.map((line) => JSON.parse(line));
    assert.deepEqual(
      [startLog.component, startLog.event, startLog.has_instabox_creds, startLog.scheduledForUtc],
      ['wake-shield:scheduled-cron', 'scheduled_trigger_started', true, '2026-12-27T01:17:00.000Z']
    );
    assert.deepEqual(
      [doneLog.component, doneLog.event, doneLog.status, doneLog.attempts, doneLog.wakeAttempted, doneLog.wakeTriggered, doneLog.wakePhase],
      ['wake-shield:scheduled-cron', 'github_dispatch_succeeded', 204, 1, true, true, 'booting']
    );
    const allLogText = logs.join('\n');
    for (const secret of Object.values(env)) {
      assert.equal(allLogText.includes(secret), false, `Structured cron log leaked secret: ${secret}`);
    }
    _resetWakeShieldState();
  });
});

describe('248B. P2-1 Unclamped Follower Metrics (cap: 0) & Nullish Coalescing (??) in Pinterest Parsers', () => {
  it('1. confirms parseCleanMetric default cap clamps >10M while { preserveCeiling: true, cap: 0 } preserves >10M and exact 10M+ sentinels', () => {
    assert.equal(parseCleanMetric(15_400_000, 0, { preserveCeiling: true }), PINTEREST_CEILING_VALUE);
    assert.equal(parseCleanMetric(15_400_000, 0, { preserveCeiling: true, cap: 0 }), 15_400_000);
    assert.equal(parseCleanMetric('15.4M', 0, { preserveCeiling: true, cap: 0 }), 15_400_000);
    assert.equal(parseCleanMetric(10_000_000, 0, { preserveCeiling: true, cap: 0 }), PINTEREST_CEILING_VALUE);
    assert.equal(parseCleanMetric(10_000_001, 0, { preserveCeiling: true, cap: 0 }), PINTEREST_CEILING_VALUE);
    assert.equal(parseCleanMetric('10M+', 0, { preserveCeiling: true, cap: 0 }), PINTEREST_CEILING_VALUE);
  });

  it('2. preserves 15_400_000 followers and >10M board_pin_count in formatPin without clamping to 10_000_001', () => {
    const megaPin = formatPin({
      id: '24800000000001',
      title: 'Mega Creator Decor',
      pinner: { username: 'megabrand', full_name: 'Mega Brand', follower_count: 15_400_000 },
      origin_pinner: { username: 'origmega', full_name: 'Orig Mega', follower_count: 15_400_000 },
      board: { name: 'Giant Inspiration', pin_count: 12_345_678 }
    });
    assert.equal(megaPin.creator_followers, 15_400_000);
    assert.equal(megaPin.pinner.follower_count, 15_400_000);
    assert.equal(megaPin.origin_pinner.follower_count, 15_400_000);
    assert.equal(megaPin.board_pin_count, 12_345_678);

    // CamelCase Relay v3 / guest attribution fields & string notation preserve >10M unclamped
    const guestMegaPin = formatPin({
      id: '24800000000002',
      title: 'Guest Attribution Mega Creator',
      closeupUnifiedAttribution: { username: 'guestmega', fullName: 'Guest Mega', followerCount: '18.2M' },
      originPinner: { username: 'camelorig', fullName: 'Camel Orig', followerCount: 24_900_000 },
      board: { name: 'Camel Board', pinCount: 11_111_111 }
    });
    assert.equal(guestMegaPin.creator_followers, 18_200_000);
    assert.equal(guestMegaPin.origin_pinner.follower_count, 24_900_000);
    assert.equal(guestMegaPin.board_pin_count, 11_111_111);

    // Exact 10M / "10M+" public clamp sentinel still normalizes to 10_000_001
    const clampedSentinelPin = formatPin({
      id: '24800000000003',
      title: 'Public 10M+ Clamp Sentinel',
      pinner: { username: 'clamped_creator', follower_count: '10M+' },
      origin_pinner: { username: 'clamped_orig', follower_count: 10_000_000 },
      board: { name: 'Clamped Board', pin_count: '10M+' }
    });
    assert.equal(clampedSentinelPin.creator_followers, PINTEREST_CEILING_VALUE);
    assert.equal(clampedSentinelPin.origin_pinner.follower_count, PINTEREST_CEILING_VALUE);
    assert.equal(clampedSentinelPin.board_pin_count, PINTEREST_CEILING_VALUE);
  });

  it('3. preserves explicit 0 on primary follower_count / board.pin_count via ?? instead of falling through to secondary fields', () => {
    const explicitZeroPin = formatPin({
      id: '24800000000010',
      title: 'Brand New Zero-Follower Account',
      pinner: { username: 'new_account', follower_count: 0, followerCount: 777 },
      creator: { username: 'stale_creator', follower_count: 999 },
      closeupUnifiedAttribution: { followerCount: 55_000, follower_count: 66_000 },
      originPinner: { username: 'zero_orig', followerCount: 0 },
      origin_pinner: { username: 'stale_orig', follower_count: 888 },
      board: { name: 'Empty Board', pin_count: 0, pinCount: 450 }
    });

    assert.equal(explicitZeroPin.creator_followers, 0, 'Explicit 0 on pinner.follower_count must not fall through to secondary 999');
    assert.equal(explicitZeroPin.pinner.follower_count, 0);
    assert.equal(explicitZeroPin.origin_pinner.follower_count, 0, 'Explicit 0 on originPinner.followerCount must not fall through to 888');
    assert.equal(explicitZeroPin.board_pin_count, 0, 'Explicit 0 on board.pin_count must not fall through to pinCount 450');

    // Null / undefined primary still falls through cleanly to populated secondary field
    const nullPrimaryPin = formatPin({
      id: '24800000000011',
      title: 'Null Primary Fallthrough',
      pinner: { username: 'null_primary', follower_count: null },
      creator: { follower_count: undefined },
      closeupUnifiedAttribution: { followerCount: 15_400_000 },
      board: { pin_count: null, pinCount: 250 }
    });
    assert.equal(nullPrimaryPin.creator_followers, 15_400_000);
    assert.equal(nullPrimaryPin.board_pin_count, 250);
  });

  it('4. preserves >10M follower counts, explicit 0 followers, and >10M meta/JSON-LD metrics in extractPinFromHtml', () => {
    const pwsHtml = [
      '<html><head>',
      '<meta name="pinterest:saves" content="15,400,000">',
      '<meta name="pinterest:repins" content="11,200,000">',
      '</head><body>',
      '<script id="__PWS_DATA__" type="application/json">',
      JSON.stringify({
        props: {
          initialReduxState: {
            pins: {
              '24800000000020': {
                id: '24800000000020',
                title: 'SSR Mega Creator Pin',
                pinner: { username: 'ssr_mega', full_name: 'SSR Mega', follower_count: 15_400_000 },
                origin_pinner: { username: 'ssr_orig', full_name: 'SSR Orig', follower_count: 22_800_000 },
                board: { name: 'Mega Board', pin_count: 10_500_000 }
              }
            }
          }
        }
      }),
      '</script></body></html>'
    ].join('');

    const ssrPin = extractPinFromHtml(pwsHtml, '24800000000020');
    assert.ok(ssrPin);
    assert.equal(ssrPin.creator_followers, 15_400_000);
    assert.equal(ssrPin.pinner.follower_count, 15_400_000);
    assert.equal(ssrPin.origin_pinner.follower_count, 22_800_000);
    assert.equal(ssrPin.board_pin_count, 10_500_000);
    assert.equal(ssrPin.saves, 15_400_000);
    assert.equal(ssrPin.repins, 11_200_000);

    // Relay v3 closeupUnifiedAttribution >10M followers + JSON-LD >10M interactionStatistic
    const relayHtml = [
      '<html><head>',
      '<script type="application/ld+json">',
      JSON.stringify({
        '@type': 'SocialMediaPosting',
        headline: 'Relay Mega Pin',
        interactionStatistic: [
          { interactionType: 'https://schema.org/SaveAction', userInteractionCount: '14,500,000' },
          { interactionType: 'https://schema.org/LikeAction', userInteractionCount: '12,300,000' }
        ]
      }),
      '</script>',
      '</head><body><script>',
      `window.__PWS_RELAY_REGISTER_COMPLETED_REQUEST__("v3GetPinQueryv2",${JSON.stringify({
        data: {
          v3GetPinQueryv2: {
            data: {
              entityId: '24800000000021',
              title: 'Relay Mega Creator Pin',
              closeupUnifiedAttribution: { username: 'relay_mega', fullName: 'Relay Mega', followerCount: 19_750_000 },
              originPinner: { username: 'relay_orig', fullName: 'Relay Orig', followerCount: 31_000_000 }
            }
          }
        }
      })});`,
      '</script></body></html>'
    ].join('');

    const relayPin = extractPinFromHtml(relayHtml, '24800000000021');
    assert.ok(relayPin);
    assert.equal(relayPin.creator_followers, 19_750_000);
    assert.equal(relayPin.origin_pinner.follower_count, 31_000_000);
    assert.equal(relayPin.saves, 14_500_000);
    assert.equal(relayPin.reaction_count, 12_300_000);

    // Relay v3 explicit 0 followers overrides stale secondary creator.follower_count (no || fallthrough)
    const relayZeroHtml = [
      '<html><body><script>',
      `window.__PWS_RELAY_REGISTER_COMPLETED_REQUEST__("v3GetPinQueryv2",${JSON.stringify({
        data: {
          v3GetPinQueryv2: {
            data: {
              entityId: '24800000000022',
              title: 'Relay Zero Follower Pin',
              creator: { username: 'stale_creator', follower_count: 999 },
              closeupUnifiedAttribution: { username: 'fresh_zero', fullName: 'Fresh Zero', followerCount: 0 }
            }
          }
        }
      })});`,
      '</script></body></html>'
    ].join('');

    const relayZeroPin = extractPinFromHtml(relayZeroHtml, '24800000000022');
    assert.ok(relayZeroPin);
    assert.equal(relayZeroPin.creator_followers, 0);
    assert.equal(relayZeroPin.pinner.follower_count, 0);
  });
});
