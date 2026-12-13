/**
 * Native Fastify Health Check Route (`/api/health`)
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPoolStats } from '../db/client.mjs';
import { getWorkspaceCacheRegistryStats } from '../lib/cache-registry.mjs';
import { isLoopbackIp } from '../lib/validators.mjs';
import { HEALTH_RESPONSE_200_SCHEMA, API_ERROR_RESPONSES } from '../routes/schemas/hot-responses.mjs';
import { appendVaryHeader } from './compression.mjs';
import { redactSecrets } from './security-and-response.mjs';

let cachedGitCommitSha = null;

function getGitCommitSha(forceRefresh = false, envObj = null) {
  const envOverride = envObj?.APP_COMMIT_SHA || envObj?.COMMIT_SHA || envObj?.GITHUB_SHA;
  if (typeof envOverride === 'string' && envOverride.trim()) return envOverride.trim();
  if (cachedGitCommitSha && !forceRefresh) return cachedGitCommitSha;
  if (process.env.COMMIT_SHA && !forceRefresh) {
    cachedGitCommitSha = process.env.COMMIT_SHA.trim();
    return cachedGitCommitSha;
  }
  if (process.env.GITHUB_SHA && !forceRefresh) {
    cachedGitCommitSha = process.env.GITHUB_SHA.trim();
    return cachedGitCommitSha;
  }
  try {
    let gitDir = path.resolve(process.cwd(), '.git');
    if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
      const m = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/im);
      if (m) gitDir = path.resolve(process.cwd(), m[1].trim());
    }
    const gitHeadPath = path.resolve(gitDir, 'HEAD');
    if (fs.existsSync(gitHeadPath)) {
      const headRef = fs.readFileSync(gitHeadPath, 'utf8').trim();
      if (headRef.startsWith('ref: ')) {
        const refRel = headRef.slice(5);
        const refPath = path.resolve(gitDir, refRel);
        if (fs.existsSync(refPath)) {
          cachedGitCommitSha = fs.readFileSync(refPath, 'utf8').trim();
          return cachedGitCommitSha;
        }
        const commonDirFile = path.resolve(gitDir, 'commondir');
        const commonDir = fs.existsSync(commonDirFile)
          ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
          : gitDir;
        const commonRefPath = path.resolve(commonDir, refRel);
        if (fs.existsSync(commonRefPath)) {
          cachedGitCommitSha = fs.readFileSync(commonRefPath, 'utf8').trim();
          return cachedGitCommitSha;
        }
        const packedRefsPath = path.resolve(commonDir, 'packed-refs');
        if (fs.existsSync(packedRefsPath)) {
          const lines = fs.readFileSync(packedRefsPath, 'utf8').split('\n');
          for (const line of lines) {
            if (line.endsWith(refRel)) {
              const [sha] = line.split(' ');
              if (sha) {
                cachedGitCommitSha = sha.trim();
                return cachedGitCommitSha;
              }
            }
          }
        }
      }
      cachedGitCommitSha = headRef;
      return cachedGitCommitSha;
    }
  } catch (_) {}
  return 'unknown';
}

/**
 * Registers `/api/health` on the Fastify app.
 */
export function registerInternalServerRoutes(app, { env, taskQueue, getServerSqlClient, getHttpActivityStats } = {}) {
  // Native Fastify GET /api/health (minimal unauth; full diagnostics only when authenticated)
  app.get('/api/health', {
    schema: {
      response: {
        200: HEALTH_RESPONSE_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request, reply) => {
    const currentSql = env.SQL_CLIENT || getServerSqlClient(env.DATABASE_URL);
    let dbStatus = 'disconnected';
    let dbError = null;

    if (currentSql) {
      const probeSql = currentSql.noRetry || currentSql;
      try {
        await probeSql`SELECT 1 as alive;`;
        dbStatus = 'connected';
      } catch (err) {
        dbError = err?.message || String(err);
      }
    }

    const isHealthy = dbStatus === 'connected' || !env.DATABASE_URL;
    const isAuthenticated = request.authMode === 'api_key' || request.authMode === 'session';
    const rawActivity = typeof getHttpActivityStats === 'function' ? getHttpActivityStats() : null;
    const activeHttpRequests = Math.max(0, Math.trunc(Number(rawActivity?.active_http_requests) || 0));
    const secondsSinceLastRequest = Math.max(0, Math.trunc(Number(rawActivity?.seconds_since_last_request) || 0));

    if (!isAuthenticated) {
      const unauthPayload = {
        success: isHealthy,
        status: isHealthy ? 'healthy' : 'degraded',
        ...(!isHealthy ? { error: 'DB_UNAVAILABLE', message: 'Database connection unavailable.' } : {})
      };
      const rawPeerIp = request.raw?.socket?.remoteAddress || request.socket?.remoteAddress || '';
      const hdrs = request.headers || {};
      const hasProxyHeader = Boolean(
        hdrs['cf-ray'] ||
        hdrs['cf-connecting-ip'] ||
        hdrs['x-forwarded-for']
      );
      if (isLoopbackIp(rawPeerIp) && isLoopbackIp(request.ip) && !hasProxyHeader) {
        unauthPayload.commit = getGitCommitSha(false, env);
        unauthPayload.active_http_requests = activeHttpRequests;
        unauthPayload.seconds_since_last_request = secondsSinceLastRequest;
      }
      appendVaryHeader(reply, 'Cookie, Authorization, x-api-key');
      return reply
        .code(isHealthy ? 200 : 503)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
        .header('Pragma', 'no-cache')
        .send(unauthPayload);
    }

    const poolStats = getPoolStats(currentSql);
    const payload = {
      success: isHealthy,
      status: isHealthy ? 'healthy' : 'degraded',
      server: 'node_native_pae_server',
      database: dbStatus,
      database_pool: poolStats,
      pool: poolStats,
      topology: 'unified_postgres',
      commit: getGitCommitSha(false, env),
      uptime_seconds: Math.floor(process.uptime()),
      active_http_requests: activeHttpRequests,
      seconds_since_last_request: secondsSinceLastRequest,
      background_queue: {
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      },
      cache_registry: getWorkspaceCacheRegistryStats(),
      timestamp: new Date().toISOString()
    };

    if (dbError) {
      payload.error = 'DB_UNAVAILABLE';
      payload.message = redactSecrets(dbError);
    } else if (!isHealthy) {
      payload.error = 'DB_UNAVAILABLE';
      payload.message = 'Database connection unavailable.';
    }

    appendVaryHeader(reply, 'Cookie, Authorization, x-api-key');
    return reply
      .code(isHealthy ? 200 : 503)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
      .header('Pragma', 'no-cache')
      .send(payload);
  });
}
