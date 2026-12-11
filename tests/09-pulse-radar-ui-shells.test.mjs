/**
 * tests/09-pulse-radar-ui-shells.test.mjs
 *
 * Pure behavioral test entrypoint (< 100 LOC) orchestrating:
 * - Global 24h Pulse service, normalizers, byte budget, Pin Blueprint & URL sanitizers
 * - Real `node:vm` instantiation & Alpine directive audits across `PAE_SHELL_TEXT`
 *   and ALL 10 extracted client studio bundles
 * - Live Fastify SSR/CSP/ETag/304/404/405/XSS HTTP tests + Static/DAG fail-closed gates
 * - Phase 4B behavioral + Stage 2 UI<->API contract regression suites
 */

import { describe, it } from 'node:test';

import {
  runPulseServiceAndNormalizerTests,
  runPulseWireSanitizerTests
} from './helpers/pulse-radar-behavioral-tests.mjs';
import { runWave2CRadarBehavioralTests } from './helpers/pulse-radar-w2c-tests.mjs';
import { runCoreShellAndPaletteVmTests } from './helpers/ui-shells-vm-core-tests.mjs';
import { runRemainingStudiosVmTests } from './helpers/ui-shells-studios-vm-tests.mjs';
import {
  runFastifySsrAndAssetHttpTests,
  runStaticAndDagGateTests
} from './helpers/ui-shells-ssr-http-tests.mjs';
import { runPhase4BBehavioralAndAlpineAudits } from './helpers/phase4b-ui-behavioral-tests.mjs';
import { runPhase4BContractRegressions } from './helpers/phase4b-contract-regressions.mjs';
import { runPhase4CBundleAndSsrHygieneAudits } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import { runPhase4CDashboardBehavioralTests } from './helpers/phase4c-dashboard-behavioral-tests.mjs';
import { runPhase4CStudiosBehavioralTests } from './helpers/phase4c-studios-behavioral-tests.mjs';
import { runDiscoverUxUpgradeTests } from './helpers/discover-ux-upgrade-tests.mjs';

describe('09. Global 24h Pulse Service, Normalizers, Byte Budget & Pin Blueprint', () => {
  it('surfaces all 25 surging campaign_tracked_pins, marks degraded on tracked error, scopes cache eviction, rejects bad folder_id, and preserves is_hydrated + lowercase organic KPIs', async () => {
    await runPulseServiceAndNormalizerTests();
  });

  it('sanitizes javascript: and entity-encoded &#106;avascript: URLs across Pulse, Watchlist, and Autocomplete while preserving valid https://i.pinimg.com URLs', async () => {
    await runPulseWireSanitizerTests();
  });

  it('enforces Wave 2C Workspace Radar contracts: strict 24h/3d HTTP 400 validation, save-only gains, Day-1 nulls-last, Dual-SERP badges, active campaign/keyword filters, canonical slugs & single-call Rising Pins Studio', async () => {
    await runWave2CRadarBehavioralTests();
  });
});

describe('09. Real Alpine VM Runtime & DOM-Binding Audits Across PAE Shell and All 10 Studios', () => {
  it('verifies pae-shell.js helpers and instantiates all 10 extracted client studio Alpine controllers with behavioral assertions', async () => {
    const { shellWin } = await runCoreShellAndPaletteVmTests();
    await runRemainingStudiosVmTests(shellWin);
  });

  it('serves authenticated SSR studios with strict CSP, returns 404 for retired SSR/API routes, weak W/"<sha256>" ETags, 304 conditional GETs, and 405 Allow headers over Fastify', async () => {
    await runFastifySsrAndAssetHttpTests();
  });

  it('passes live static/DAG gates, renders 17 SSR views with 0 occurrences of x-html, and fails closed on synthetic non-literal dynamic imports, async fs reads, and public IPv4 URLs', async () => {
    await runStaticAndDagGateTests();
  });

  it('audits Phase 4B Alpine mount/Escape/handler bindings, V5 HTML hygiene, shared shell L0 parity, Modular Keyword Intake, Campaign Newborn Inbox, Discovery Studio, and Centralized /settings SSOT', async () => {
    await runPhase4BBehavioralAndAlpineAudits();
    await runPhase4BContractRegressions();
  });

  it('audits Phase 4C 10-bundle + PAE_SHELL AST hygiene (0 dup keys, 0 eaten regexes, 0 x-html/bg-black/Inter/emojis), Calm Creators Radar, Account Studio Power Filter, Watchlist, Domains, Pin Dossier, Radar, and Sidebar activeNav', async () => {
    runPhase4CBundleAndSsrHygieneAudits();
    await runPhase4CDashboardBehavioralTests();
    await runPhase4CStudiosBehavioralTests();
  });

  it('verifies Discovery Studio (/discover) 100-term Trends Feed, Include/Exclude filters, 332-row Cluster Pagination, Sticky Dock Clear Basket, and manual Auto-Run force:true', async () => {
    await runDiscoverUxUpgradeTests();
  });
});
