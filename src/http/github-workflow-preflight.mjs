/**
 * src/http/github-workflow-preflight.mjs
 *
 * Pre-flight GitHub Actions dispatch credential & repository format verifier (< 110 LOC).
 * Executed strictly BEFORE stamping batch metadata, registering keywords, or creating
 * `newborn_runs` rows so misconfigured servers fail fast with 503/400 and 0 partial DB writes.
 */

import { resolveGitHubAuth } from './github-workflow.mjs';
import { createHttpError } from './security-and-response.mjs';

const GITHUB_REPOSITORY_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

function hasValidGitHubAppConfig(env = null) {
  const procEnv = (typeof process !== 'undefined' && process?.env) ? process.env : {};
  const appId = String((env && env.GITHUB_APP_ID) || procEnv.GITHUB_APP_ID || '').trim();
  const installId = String((env && env.GITHUB_APP_INSTALLATION_ID) || procEnv.GITHUB_APP_INSTALLATION_ID || '').trim();
  const privateKey = String((env && env.GITHUB_APP_PRIVATE_KEY) || procEnv.GITHUB_APP_PRIVATE_KEY || '').trim();
  return Boolean(
    appId &&
    installId &&
    privateKey &&
    /^[1-9]\d*$/.test(appId) &&
    /^[1-9]\d*$/.test(installId) &&
    privateKey.length >= 32
  );
}

/**
 * Verifies non-empty `GITHUB_TOKEN` / `GITHUB_PAT` (or complete GitHub App credentials)
 * AND valid `owner/repo` `GITHUB_REPOSITORY` format before any fleet-backed DB mutation.
 */
export function verifyGitHubDispatchPreflight(env = null, { allowPat = true } = {}) {
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat });
  const hasToken = Boolean(githubToken);
  const hasAppConfig = !hasToken && hasValidGitHubAppConfig(env);
  const cleanRepo = String(githubRepo || '').trim();

  if (!hasToken && !hasAppConfig) {
    return {
      ok: false,
      status: 503,
      code: 'GITHUB_TOKEN_MISSING',
      error: 'GITHUB_TOKEN_MISSING',
      missingToken: true,
      hasToken: false,
      githubRepo: cleanRepo,
      message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
    };
  }

  if (!cleanRepo || !GITHUB_REPOSITORY_RE.test(cleanRepo) || cleanRepo.includes('..')) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'BAD_REQUEST',
      missingToken: false,
      hasToken: true,
      githubRepo: cleanRepo,
      message: 'Invalid GITHUB_REPOSITORY format for GitHub dispatch. Expected "owner/repo".'
    };
  }

  return {
    ok: true,
    status: 200,
    code: null,
    error: null,
    missingToken: false,
    hasToken: true,
    authSource: hasToken ? 'token' : 'github_app',
    githubRepo: cleanRepo,
    message: ''
  };
}

/**
 * Throws a structured HTTP 503 (`GITHUB_TOKEN_MISSING`) or HTTP 400 (`BAD_REQUEST`) error
 * when GitHub dispatch pre-flight credentials or repository format are invalid.
 */
export function assertGitHubDispatchPreflight(env = null, options = {}) {
  const check = verifyGitHubDispatchPreflight(env, options);
  if (!check.ok) {
    throw createHttpError(check.status, check.message, { code: check.code });
  }
  return check;
}
