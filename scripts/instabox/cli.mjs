#!/usr/bin/env node

/**
 * scripts/instabox/cli.mjs
 *
 * Unified self-contained ESM CLI entrypoint for the InstaBox Operational Capsule (100% Node core).
 * Supports exact 6 subcommands:
 *   - `wake-and-lease`  Wake machine (Free-Tier compliant) + PG16 readiness + job activity lease
 *   - `acquire-lease`   Lightweight best-effort activity lease (`1 PUT`, 0 machine/exec calls, fail-open)
 *   - `release-lease`   Release job activity lease (`DELETE /activity-leases/{leaseId}`)
 *   - `recover`         Shard-staggered cold-boot / mid-run recovery + fresh lease (22m cooldown cap)
 *   - `deploy`          Wake + pre-flight `.env` guard + atomic boot-hook + deploy + SHA verify
 *   - `verify-live`     Optional read-only VM log, `BEGIN READ ONLY` PG16 & Edge rev diagnostics
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCliArgs, redactCapsuleSecrets } from './http-client.mjs';
import { wakeAndLease, acquireLeaseBestEffort, releaseActivityLease, recoverMachine } from './lease.mjs';
import { deployToInstaBox, verifyInstaBoxLiveReadOnly } from './deploy-and-verify.mjs';

export const VALID_SUBCOMMANDS = Object.freeze([
  'wake-and-lease',
  'acquire-lease',
  'release-lease',
  'recover',
  'deploy',
  'verify-live'
]);

function collectKnownCliSecrets(cfg, env) {
  const src = env && typeof env === 'object' ? env : {};
  return [
    cfg?.apiKey,
    cfg?.apiSecretKey,
    cfg?.cookieEncryptionKey,
    cfg?.cookieEncryptionKeyPrev,
    src.INSTABOX_API_KEY,
    src.IB_API_KEY,
    src.API_SECRET_KEY,
    src.COOKIE_ENCRYPTION_KEY,
    src.COOKIE_ENCRYPTION_KEY_PREV,
    src.DATABASE_URL
  ];
}

/**
 * Formats a redacted fatal CLI error line for the top-level main `.catch(...)` handler.
 */
export function formatFatalCliError(err, env = process.env) {
  const safeMsg = redactCapsuleSecrets(
    String(err?.message || err || 'unknown_error'),
    collectKnownCliSecrets(null, env)
  );
  return `[instabox] Fatal CLI error: ${safeMsg}\n`;
}

/**
 * Executes an InstaBox capsule CLI command cleanly without terminating the host process.
 */
export async function runInstaboxCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const cfg = parseCliArgs(argv, env);
  const knownSecrets = collectKnownCliSecrets(cfg, env);
  const writeOut = typeof deps.writeOut === 'function' ? deps.writeOut : (s) => process.stdout.write(s);
  const writeErr = typeof deps.writeErr === 'function' ? deps.writeErr : (s) => process.stderr.write(s);
  const redactLine = (...a) => `${redactCapsuleSecrets(a.join(' '), knownSecrets)}\n`;
  const logger = cfg.json
    ? { log: (...a) => writeErr(redactLine(...a)), warn: (...a) => writeErr(redactLine(...a)) }
    : (deps.logger || { log: (...a) => writeOut(redactLine(...a)), warn: (...a) => writeErr(redactLine(...a)) });

  if (!VALID_SUBCOMMANDS.includes(cfg.subcommand)) {
    const safeSub = redactCapsuleSecrets(cfg.subcommand || '', knownSecrets);
    const errObj = {
      ok: false,
      subcommand: safeSub || null,
      machineId: null,
      state: null,
      leaseId: null,
      ttlSeconds: null,
      error: `Invalid or missing subcommand "${safeSub}". Expected one of: ${VALID_SUBCOMMANDS.join(', ')}.`
    };
    if (cfg.json) writeOut(`${JSON.stringify(errObj)}\n`);
    else writeErr(`[instabox] ${errObj.error}\n`);
    return { exitCode: 2, result: errObj };
  }

  const sharedOpts = {
    env,
    apiKey: cfg.apiKey,
    machineId: cfg.machineId,
    apiBaseUrl: cfg.apiBaseUrl,
    ttlSeconds: cfg.ttlSeconds,
    leaseId: cfg.leaseId,
    label: cfg.label,
    maxCooldownWaitSec: cfg.maxCooldownWaitSec,
    pgContainerName: cfg.pgContainerName,
    pgUser: cfg.pgUser,
    pgDatabase: cfg.pgDatabase,
    expectedCommitSha: cfg.expectedCommitSha,
    appDir: cfg.appDir,
    originUrl: cfg.originUrl,
    appPublicUrl: cfg.appPublicUrl,
    apiSecretKey: cfg.apiSecretKey,
    cookieEncryptionKey: cfg.cookieEncryptionKey,
    cookieEncryptionKeyPrev: cfg.cookieEncryptionKeyPrev,
    skipPgProbe: cfg.skipPgProbe,
    noHealthPulse: cfg.noHealthPulse,
    githubRunId: cfg.githubRunId,
    shardIndex: cfg.shardIndex,
    logger,
    ...(typeof deps.fetchImpl === 'function' ? { fetchImpl: deps.fetchImpl } : {}),
    ...(typeof deps.sleepFn === 'function' ? { sleepFn: deps.sleepFn } : {}),
    ...(typeof deps.nowFn === 'function' ? { nowFn: deps.nowFn } : {}),
    ...(typeof deps.randomFn === 'function' ? { randomFn: deps.randomFn } : {}),
    ...(deps.extraOpts && typeof deps.extraOpts === 'object' ? deps.extraOpts : {})
  };

  try {
    let result;
    if (cfg.subcommand === 'wake-and-lease') {
      result = await wakeAndLease(sharedOpts);
    } else if (cfg.subcommand === 'acquire-lease') {
      result = await acquireLeaseBestEffort(sharedOpts);
    } else if (cfg.subcommand === 'release-lease') {
      result = await releaseActivityLease(sharedOpts);
    } else if (cfg.subcommand === 'recover') {
      result = await recoverMachine(sharedOpts);
    } else if (cfg.subcommand === 'deploy') {
      result = await deployToInstaBox(sharedOpts);
    } else {
      result = await verifyInstaBoxLiveReadOnly(sharedOpts);
    }

    if (cfg.json) {
      writeOut(`${JSON.stringify(result)}\n`);
    } else {
      const statusTag = result.skipped ? 'skipped' : (result.ok ? 'ok' : 'failed');
      writeOut(
        `[instabox:${cfg.subcommand}] ${statusTag} ` +
        `(machine=${result.machineId || 'none'}, state=${result.state || 'n/a'}` +
        `${result.leaseId ? `, leaseId=${result.leaseId}, ttl=${result.ttlSeconds}s` : ''}` +
        `${result.leaseError ? `, leaseError=${redactCapsuleSecrets(result.leaseError, knownSecrets)}` : ''})\n`
      );
    }
    return { exitCode: result.ok ? 0 : 1, result };
  } catch (err) {
    const safeErr = redactCapsuleSecrets(
      String(err?.message || err || 'unknown_error'),
      knownSecrets
    );
    const errObj = {
      ok: false,
      subcommand: cfg.subcommand,
      machineId: cfg.apiKey ? (cfg.machineId || null) : null,
      state: null,
      leaseId: cfg.leaseId || null,
      ttlSeconds: cfg.ttlSeconds,
      error: safeErr
    };
    if (cfg.json) writeOut(`${JSON.stringify(errObj)}\n`);
    else writeErr(`[instabox:${cfg.subcommand}] ERROR: ${errObj.error}\n`);
    return { exitCode: 1, result: errObj };
  }
}

const isDirectMain = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);
if (isDirectMain) {
  runInstaboxCli(process.argv.slice(2), process.env)
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      process.stderr.write(formatFatalCliError(err, process.env));
      process.exitCode = 1;
    });
}
