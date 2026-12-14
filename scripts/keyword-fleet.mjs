#!/usr/bin/env node

/**
 * scripts/keyword-fleet.mjs
 *
 * Unified Keyword Intelligence & Velocity Fleet Orchestrator:
 *   --stage=dispatch    -> Stage 0 Dynamic 20-Runner Matrix Dispatcher (Modes A / B / C)
 *   --stage=consolidate -> Stage 2 Velocity, Rolling Window Gains & Executive Report Consolidator
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactText } from '../src/lib/ci-redaction.mjs';
import {
  parseFleetStageArgs,
  runTwoStageFleetCli
} from './lib/fleet-runner.mjs';
import { runKeywordFleetDispatch } from './lib/keyword-fleet-dispatch.mjs';
import {
  refreshRollingWindowGainsBatch,
  runKeywordFleetConsolidate
} from './lib/keyword-fleet-consolidate.mjs';

export const VALID_KEYWORD_FLEET_STAGES = Object.freeze(['dispatch', 'consolidate']);

export {
  refreshRollingWindowGainsBatch,
  runKeywordFleetConsolidate
};

/**
 * Parses and validates `--stage=dispatch|consolidate` CLI arguments.
 */
export function parseKeywordFleetArgs(argv = process.argv.slice(2), env = process.env) {
  return parseFleetStageArgs(argv, env, {
    validStages: VALID_KEYWORD_FLEET_STAGES,
    scriptName: 'keyword-fleet.mjs'
  });
}

async function runKeywordFleet(argv = process.argv.slice(2), options = {}) {
  return runTwoStageFleetCli({
    prefix: 'keyword-fleet',
    parseArgsFn: parseKeywordFleetArgs,
    dispatchFn: runKeywordFleetDispatch,
    consolidateFn: runKeywordFleetConsolidate,
    argv,
    options
  });
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runKeywordFleet().catch((err) => {
    console.error('[-] Fatal Keyword Fleet Error:', redactSecrets(redactText(err?.message || String(err))));
    process.exit(1);
  });
}
