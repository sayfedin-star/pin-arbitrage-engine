#!/usr/bin/env node

/**
 * scripts/patch-postgres.mjs
 *
 * Fail-closed, idempotent postinstall patcher & Iron Gate G3 verifier for postgres@3.4.9:
 * 1. Guards connection.js nextWrite() against null/destroyed sockets so race-condition
 *    writes after socket close reject queries cleanly instead of throwing uncaught TypeErrors.
 * 2. Guards connection.js closed(hadError) against null sockets and clears stale chunk/timer refs.
 * 3. Wraps transaction scope() rollback in index.js with try/catch so rollback on a closed
 *    socket never masks the original root-cause error.
 * 4. Prevents connection.js Bind() from mutating parameters[i] in-place so prepared-statement
 *    retries never double-serialize JSONB parameters.
 *
 * Modes:
 * - Default (apply): applies missing patches and exits 1 (fail-closed) on `missing_files`,
 *   `corrupted_patch`, `skipped_upstream_changed`, or unexpected errors.
 * - `--check` (strict read-only): never modifies files; exits 0 ONLY when all 4 full patched
 *   bodies (`nextWrite`, `closed`, `bindNonMutating`, `rollback`) verify `'already_patched'`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NEXT_WRITE_MARKER = '// [pae-postgres-patch:nextWrite-null-socket]';
const CLOSED_MARKER = '// [pae-postgres-patch:closed-null-socket]';
const BIND_NON_MUTATING_MARKER = '// [pae-postgres-patch:bind-non-mutating]';
const ROLLBACK_MARKER = '// [pae-postgres-patch:rollback-catch]';

const TARGET_NEXT_WRITE = `  function nextWrite(fn) {
    const x = socket.write(chunk, fn)
    nextWriteTimer !== null && clearImmediate(nextWriteTimer)
    chunk = nextWriteTimer = null
    return x
  }`;

const PATCHED_NEXT_WRITE = `  function nextWrite(fn) {
    ${NEXT_WRITE_MARKER}
    if (!socket || socket.destroyed) {
      nextWriteTimer !== null && clearImmediate(nextWriteTimer)
      chunk = nextWriteTimer = null
      const closedErr = Errors.connection('CONNECTION_CLOSED', options, socket)
      if (typeof fn === 'function') fn(closedErr)
      error(closedErr)
      return false
    }
    const x = socket.write(chunk, fn)
    nextWriteTimer !== null && clearImmediate(nextWriteTimer)
    chunk = nextWriteTimer = null
    return x
  }`;

const TARGET_CLOSED = `  async function closed(hadError) {
    incoming = Buffer.alloc(0)
    remaining = 0
    incomings = null
    clearImmediate(nextWriteTimer)
    socket.removeListener('data', data)
    socket.removeListener('connect', connected)
    idleTimer.cancel()
    lifeTimer.cancel()
    connectTimer.cancel()

    socket.removeAllListeners()
    socket = null`;

const PATCHED_CLOSED = `  async function closed(hadError) {
    ${CLOSED_MARKER}
    incoming = Buffer.alloc(0)
    remaining = 0
    incomings = null
    nextWriteTimer !== null && clearImmediate(nextWriteTimer)
    chunk = nextWriteTimer = null
    if (socket) {
      socket.removeListener('data', data)
      socket.removeListener('connect', connected)
    }
    idleTimer.cancel()
    lifeTimer.cancel()
    connectTimer.cancel()

    if (socket) {
      socket.removeAllListeners()
      socket = null
    }`;

const TARGET_BIND_NON_MUTATING = `      type = types[i]
      parameters[i] = x = type in options.serializers
        ? options.serializers[type](x)
        : '' + x`;

const PATCHED_BIND_NON_MUTATING = `      type = types[i]
      ${BIND_NON_MUTATING_MARKER}
      x = type in options.serializers
        ? options.serializers[type](x)
        : '' + x`;

const TARGET_ROLLBACK = `      } catch (e) {
        await (name
          ? sql\`rollback to \${ sql(name) }\`
          : sql\`rollback\`
        )
        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e
      }`;

const PATCHED_ROLLBACK = `      } catch (e) {
        ${ROLLBACK_MARKER}
        try {
          await (name
            ? sql\`rollback to \${ sql(name) }\`
            : sql\`rollback\`
          )
        } catch (_) {}
        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e
      }`;

function normalizeLf(str) {
  return String(str || '').replace(/\r\n/g, '\n');
}

function readInstalledPostgresVersion(rootDir) {
  try {
    const pkgPath = path.join(rootDir, 'node_modules', 'postgres', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return parsed?.version || 'unknown';
    }
  } catch (_) {}
  return 'unknown';
}

function inspectOrApplyPatch(source, target, replacement, marker, label, installedVersion, { checkOnly = false } = {}) {
  const normalized = normalizeLf(source);
  const normReplacement = normalizeLf(replacement);
  const normTarget = normalizeLf(target);
  if (normalized.includes(normReplacement)) {
    return { content: normalized, status: 'already_patched' };
  }
  if (normalized.includes(marker)) {
    console.error(
      `[patch-postgres] ERROR: Patch marker found without intact patched body for "${label}" (postgres@${installedVersion}). Corrupted patch.`
    );
    return { content: normalized, status: 'corrupted_patch' };
  }
  if (!normalized.includes(normTarget)) {
    console.error(
      `[patch-postgres] ERROR: Expected snippet not found for "${label}" (postgres@${installedVersion}). Upstream source changed.`
    );
    return { content: normalized, status: 'skipped_upstream_changed' };
  }
  if (checkOnly) {
    return { content: normalized, status: 'unpatched' };
  }
  const updated = normalized.replace(normTarget, () => normReplacement);
  if (!updated.includes(normReplacement)) {
    console.error(
      `[patch-postgres] ERROR: Replacement body check did not match for "${label}" (postgres@${installedVersion}). Preserving original file.`
    );
    return { content: normalized, status: 'corrupted_patch' };
  }
  return { content: updated, status: 'patched' };
}

function computePatchOutcomeOk(statuses, checkOnly) {
  return statuses.every((s) => (checkOnly ? s === 'already_patched' : (s === 'patched' || s === 'already_patched')));
}

export function patchPostgresFiles(rootDir = process.cwd(), { check = false } = {}) {
  const checkOnly = Boolean(check);
  const postgresSrcDir = path.join(rootDir, 'node_modules', 'postgres', 'src');
  const connectionPath = path.join(postgresSrcDir, 'connection.js');
  const indexPath = path.join(postgresSrcDir, 'index.js');
  const installedVersion = readInstalledPostgresVersion(rootDir);

  if (!fs.existsSync(connectionPath) || !fs.existsSync(indexPath)) {
    console.error(`[patch-postgres] ERROR: postgres source files not found at ${postgresSrcDir}.`);
    return {
      ok: false,
      version: installedVersion,
      nextWrite: 'missing_files',
      closed: 'missing_files',
      bindNonMutating: 'missing_files',
      rollback: 'missing_files'
    };
  }

  let connectionSrc = fs.readFileSync(connectionPath, 'utf8');
  const resNextWrite = inspectOrApplyPatch(
    connectionSrc,
    TARGET_NEXT_WRITE,
    PATCHED_NEXT_WRITE,
    NEXT_WRITE_MARKER,
    'connection.js:nextWrite',
    installedVersion,
    { checkOnly }
  );
  connectionSrc = resNextWrite.content;

  const resClosed = inspectOrApplyPatch(
    connectionSrc,
    TARGET_CLOSED,
    PATCHED_CLOSED,
    CLOSED_MARKER,
    'connection.js:closed',
    installedVersion,
    { checkOnly }
  );
  connectionSrc = resClosed.content;

  const resBindNonMutating = inspectOrApplyPatch(
    connectionSrc,
    TARGET_BIND_NON_MUTATING,
    PATCHED_BIND_NON_MUTATING,
    BIND_NON_MUTATING_MARKER,
    'connection.js:Bind',
    installedVersion,
    { checkOnly }
  );
  connectionSrc = resBindNonMutating.content;

  const indexSrc = fs.readFileSync(indexPath, 'utf8');
  const resRollback = inspectOrApplyPatch(
    indexSrc,
    TARGET_ROLLBACK,
    PATCHED_ROLLBACK,
    ROLLBACK_MARKER,
    'index.js:rollback',
    installedVersion,
    { checkOnly }
  );

  const statuses = [resNextWrite.status, resClosed.status, resBindNonMutating.status, resRollback.status];
  const hasCorrupted = statuses.includes('corrupted_patch');
  if (!checkOnly && !hasCorrupted) {
    if (
      resNextWrite.status === 'patched' ||
      resClosed.status === 'patched' ||
      resBindNonMutating.status === 'patched'
    ) {
      fs.writeFileSync(connectionPath, connectionSrc, 'utf8');
    }
    if (resRollback.status === 'patched') {
      fs.writeFileSync(indexPath, resRollback.content, 'utf8');
    }
  }

  return {
    ok: computePatchOutcomeOk(statuses, checkOnly),
    version: installedVersion,
    nextWrite: resNextWrite.status,
    closed: resClosed.status,
    bindNonMutating: resBindNonMutating.status,
    rollback: resRollback.status
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const checkMode = process.argv.slice(2).includes('--check');
  try {
    const result = patchPostgresFiles(process.cwd(), { check: checkMode });
    const summary = `postgres@${result.version} (nextWrite=${result.nextWrite}, closed=${result.closed}, bindNonMutating=${result.bindNonMutating}, rollback=${result.rollback})`;
    if (!result.ok) {
      console.error(`[patch-postgres] FAIL (${checkMode ? '--check' : 'apply'}): ${summary}`);
      process.exit(1);
    }
    console.log(`[patch-postgres] ${checkMode ? 'CHECK OK' : 'processed'}: ${summary}`);
    process.exit(0);
  } catch (err) {
    console.error('[patch-postgres] FATAL: Unexpected error during postgres patch operation:', err?.message || err);
    process.exit(1);
  }
}
