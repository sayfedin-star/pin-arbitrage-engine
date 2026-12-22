/**
 * scripts/lib/db-cloudflared-binary.mjs
 *
 * Rootless SHA-256 verified `cloudflared` binary resolver & CI-only downloader (`< 150 LOC`).
 * Strictly avoids mutating developer machines outside CI unless `installDir` or `allowAutoDownload` is set.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cancelResponseBody } from '../../src/lib/bounded-response.mjs';

const CLOUDFLARED_PINNED_RELEASE = Object.freeze({
  version: '2026.3.0',
  assets: Object.freeze({
    'linux:x64': Object.freeze({
      filename: 'cloudflared-linux-amd64',
      sha256: '4a9e50e6d6d798e90fcd01933151a90bf7edd99a0a55c28ad18f2e16263a5c30'
    }),
    'linux:arm64': Object.freeze({
      filename: 'cloudflared-linux-arm64',
      sha256: '0755ba4cbab59980e6148367fcf53a8f3ec85a97deefd63c2420cf7850769bee'
    })
  })
});

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const isCiEnvironment = (env) => Boolean(
  env && typeof env === 'object' &&
  (String(env.CI || '').trim().toLowerCase() === 'true' || String(env.GITHUB_ACTIONS || '').trim().toLowerCase() === 'true')
);

function isExecutableFile(candidatePath, platform) {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    return (platform === 'win32' || process.platform === 'win32') ? true : (st.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function findExecutableOnPath(binName, env, platform) {
  if (!binName || binName.includes('/') || binName.includes('\\')) return null;
  const rawPath = String(env?.PATH ?? env?.Path ?? '');
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const names = platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(binName) ? [binName, `${binName}.exe`, `${binName}.cmd`] : [binName];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutableFile(full, platform)) return full;
    }
  }
  return null;
}

const sha256BufferHex = (buf) => createHash('sha256').update(buf).digest('hex');

export async function ensureCloudflaredBinary({
  env = process.env, binary = undefined, installDir = undefined, allowAutoDownload = false,
  platform = process.platform, arch = process.arch, fetchImpl = globalThis.fetch,
  downloadUrl = undefined, expectedSha256 = undefined, timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS, logger = console
} = {}) {
  const srcEnv = env && typeof env === 'object' ? env : {};
  const rawBin = String(binary ?? srcEnv.CLOUDFLARED_BIN ?? 'cloudflared').trim() || 'cloudflared';

  if ((path.isAbsolute(rawBin) || rawBin.includes('/') || rawBin.includes('\\')) && isExecutableFile(rawBin, platform)) {
    return { binaryPath: rawBin, provisioned: false, cached: false, skipped: false, source: 'explicit' };
  }
  const foundOnPath = findExecutableOnPath(rawBin, srcEnv, platform);
  if (foundOnPath) {
    return { binaryPath: foundOnPath, provisioned: false, cached: false, skipped: false, source: 'path' };
  }
  if (!isCiEnvironment(srcEnv) && !installDir && allowAutoDownload !== true) {
    return { binaryPath: rawBin, provisioned: false, cached: false, skipped: true, source: 'non_ci_skip', reason: 'non_ci_no_mutation' };
  }

  const asset = CLOUDFLARED_PINNED_RELEASE.assets[`${platform}:${arch}`] || null;
  const resolvedSha = String(expectedSha256 ?? srcEnv.CLOUDFLARED_SHA256 ?? asset?.sha256 ?? '').trim().toLowerCase();
  const resolvedUrl = String(
    downloadUrl ?? srcEnv.CLOUDFLARED_DOWNLOAD_URL ??
    (asset ? `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_PINNED_RELEASE.version}/${asset.filename}` : '')
  ).trim();
  if (!resolvedUrl || !SHA256_HEX_RE.test(resolvedSha)) {
    throw new Error(`Unsupported platform/arch (${platform}/${arch}) or missing pinned SHA-256 digest for rootless cloudflared provisioning.`);
  }

  const targetDir = installDir ? path.resolve(String(installDir)) : path.join(String(srcEnv.RUNNER_TEMP || os.tmpdir()), 'pae-cloudflared-bin');
  const targetPath = path.join(targetDir, platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  if (fs.existsSync(targetPath)) {
    try {
      const existingSha = sha256BufferHex(fs.readFileSync(targetPath));
      if (existingSha === resolvedSha) {
        if (platform !== 'win32') fs.chmodSync(targetPath, 0o755);
        return { binaryPath: targetPath, provisioned: false, cached: true, skipped: false, source: 'cache', sha256: existingSha, installDir: targetDir };
      }
    } catch (_) {}
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is required for rootless cloudflared binary provisioning.');
  }
  logger?.log?.(`[db-tunnel] Provisioning SHA-256 verified cloudflared into ${targetDir}...`);
  const init = { redirect: 'follow' };
  if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
  const res = await fetchImpl(resolvedUrl, init);
  if (!res || !res.ok) {
    await cancelResponseBody(res);
    throw new Error(`Failed to download cloudflared binary (HTTP ${res?.status || 0}).`);
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(targetDir, `.cloudflared.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
    const actualSha = sha256BufferHex(bytes);
    if (actualSha !== resolvedSha) throw new Error(`cloudflared SHA-256 verification failed: expected ${resolvedSha}, got ${actualSha}.`);
    if (platform !== 'win32') fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, targetPath);
    return { binaryPath: targetPath, provisioned: true, cached: false, skipped: false, source: 'downloaded', sha256: actualSha, installDir: targetDir };
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    throw err;
  }
}
