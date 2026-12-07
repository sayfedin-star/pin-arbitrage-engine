/**
 * Native Fastify Health & Internal Administration Routes
 * (`/api/health`, `/api/internal/ingest`, `/api/internal/queue`)
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPoolStats } from '../db/client.mjs';
import { isLoopbackIp } from '../lib/validators.mjs';
import { HEALTH_RESPONSE_200_SCHEMA } from '../routes/schemas/hot-responses.mjs';
import { redactSecrets, verifyApiAuthentication } from './security-and-response.mjs';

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
 * Registers `/api/health`, `/api/internal/ingest`, and `/api/internal/queue` on the Fastify app.
 */
export function registerInternalServerRoutes(app, { env, taskQueue, getServerSqlClient }) {
  // Native Fastify GET /api/health (minimal unauth; full diagnostics only when authenticated)
  app.get('/api/health', {
    schema: {
      response: {
        200: HEALTH_RESPONSE_200_SCHEMA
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

    if (!isAuthenticated) {
      const unauthPayload = {
        ok: isHealthy,
        status: isHealthy ? 'healthy' : 'degraded'
      };
      if (isLoopbackIp(request.ip)) {
        unauthPayload.commit = getGitCommitSha(false, env);
      }
      return reply
        .code(isHealthy ? 200 : 503)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate')
        .send(unauthPayload);
    }

    const poolStats = getPoolStats(currentSql);
    const payload = {
      ok: isHealthy,
      status: isHealthy ? 'healthy' : 'degraded',
      server: 'node_native_pae_server',
      database: dbStatus,
      database_pool: poolStats,
      pool: poolStats,
      topology: 'unified_postgres',
      commit: getGitCommitSha(false, env),
      uptime_seconds: Math.floor(process.uptime()),
      background_queue: {
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      },
      timestamp: new Date().toISOString()
    };

    if (dbError) payload.error = redactSecrets(dbError);

    return reply
      .code(isHealthy ? 200 : 503)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate')
      .send(payload);
  });

  function enforceInternalAdminAuth(request, reply) {
    const auth = verifyApiAuthentication(request, env);
    if (!auth.authorized) {
      reply
        .code(auth.status || 401)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .send(auth.payload || {
          success: false,
          error: 'UNAUTHORIZED',
          message: auth.reason || 'Unauthorized.'
        });
      return false;
    }
    return true;
  }

  function sendQueueSaturatedReply(reply) {
    return reply
      .code(503)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .header('Retry-After', '5')
      .send({
        success: false,
        queued: false,
        error: 'QUEUE_SATURATED',
        message: `Ingestion queue saturated (pending=${taskQueue.pending}, maxPending=${taskQueue.maxPending}). Please retry shortly.`
      });
  }

  // Native Fastify POST /api/internal/ingest
  app.post('/api/internal/ingest', async (request, reply) => {
    if (!enforceInternalAdminAuth(request, reply)) {
      return;
    }

    if (taskQueue.isSaturated) {
      return sendQueueSaturatedReply(reply);
    }

    const currentSql = env.SQL_CLIENT || getServerSqlClient(env.DATABASE_URL);
    if (!currentSql) {
      return reply
        .code(503)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .header('Retry-After', '3')
        .send({
          success: false,
          queued: false,
          error: 'DB_UNAVAILABLE',
          message: 'Database connection unavailable. Internal ingestion rejected.'
        });
    }

    const payload = request.body || {};
    const items = Array.isArray(payload.pins) ? payload.pins : (Array.isArray(payload.items) ? payload.items : []);
    const creator = payload.creator || payload.account_username || null;
    const ingestType = payload.type || (creator ? 'creator_pins' : 'pins');

    if (items.length > 0) {
      taskQueue.add(async () => {
        try {
          const { ingestPinsBatch } = await import('../modules/pins/repository.mjs');
          if (creator) {
            await ingestPinsBatch(currentSql, items, creator, {
              pillar: 'creator_hub',
              filterQualified: Boolean(payload.filterQualified)
            });
          } else {
            await ingestPinsBatch(currentSql, items, { pillar: 'internal_ingest' });
          }
        } catch (ingestErr) {
          console.error('[POST /api/internal/ingest background note]:', redactSecrets(ingestErr?.message || String(ingestErr)));
        }
      }).catch((qErr) => {
        console.warn('[POST /api/internal/ingest queue note]:', qErr?.message || qErr);
      });
    }

    return reply
      .code(202)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .send({
        success: true,
        queued: true,
        type: ingestType,
        received: items.length,
        creator: creator || null,
        message: `Successfully accepted and queued ${items.length} items for background ingestion.`
      });
  });

  // Native Fastify GET /api/internal/queue
  app.get('/api/internal/queue', async (request, reply) => {
    if (!enforceInternalAdminAuth(request, reply)) {
      return;
    }

    return reply
      .code(200)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .send({
        success: true,
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      });
  });
}
