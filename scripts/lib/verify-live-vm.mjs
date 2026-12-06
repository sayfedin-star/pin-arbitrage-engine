/**
 * scripts/lib/verify-live-vm.mjs
 *
 * Optional InstaBox VM read-only diagnostics runner (HEAD, systemd, journalctl,
 * pae-postgres logs, and BEGIN READ ONLY sanity query).
 * Extracted from `scripts/verify-live-readonly.mjs`.
 */

import { shaMatches, evaluatePgReadOnlyPayload } from './verify-live-evaluators.mjs';

async function runInstaboxReadOnlyExec({ instaboxKey, machineId, cmd, timeoutSeconds = 30 }) {
  const res = await fetch(`https://api.instabox.sh/v1/machines/${machineId}/exec`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${instaboxKey}`,
      'X-API-Key': instaboxKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      cmd,
      cwd: '/data/app',
      noHistory: true,
      timeoutSeconds
    }),
    signal: AbortSignal.timeout((timeoutSeconds + 15) * 1000)
  });
  const body = await res.json().catch(() => ({}));
  return {
    httpStatus: res.status,
    exitCode: body?.exitCode ?? -1,
    timedOut: Boolean(body?.timedOut),
    stdout: String(body?.stdout || ''),
    stderr: String(body?.stderr || '')
  };
}

/**
 * Runs optional InstaBox VM read-only checks and appends results via `addCheck`.
 */
export async function runInstaboxReadOnlyChecks({
  instaboxKey,
  machineId,
  expectedSha,
  deployedCommit,
  addCheck
}) {
  if (!instaboxKey) {
    addCheck('InstaBox VM Logs (optional)', true, 'Skipped (INSTABOX_API_KEY not set in env)');
    return;
  }

  const vmCmd = [
    'set -e',
    'echo "HEAD=$(git -c safe.directory=/data/app rev-parse --short HEAD)"',
    'echo "SERVICE=$(systemctl is-active pae-server || true)"',
    'SINCE_TS=$(systemctl show -p ActiveEnterTimestamp --value pae-server 2>/dev/null || true)',
    'if [ -z "${SINCE_TS}" ] || [ "${SINCE_TS}" = "n/a" ]; then SINCE_TS="15 min ago"; fi',
    'DOCKER_SINCE=$(date -u -d "${SINCE_TS}" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "15m")',
    'ERR_500=$(journalctl -u pae-server --since "${SINCE_TS}" --no-pager 2>/dev/null | grep -Ec "statusCode\\\":500|HTTP 500|\\b500 Internal Server Error\\b" || true)',
    'ERR_PG_APP=$(journalctl -u pae-server --since "${SINCE_TS}" --no-pager 2>/dev/null | grep -Ec "PostgresError|SQLSTATE|ERROR:[[:space:]]+column|ERROR:[[:space:]]+relation|integer out of range" || true)',
    'ERR_PG_SVC=$(docker logs --since "${DOCKER_SINCE}" pae-postgres 2>&1 | grep -Ec "ERROR:|FATAL:" || true)',
    'echo "ERR_500=${ERR_500}"',
    'echo "ERR_PG_APP=${ERR_PG_APP}"',
    'echo "ERR_PG_SVC=${ERR_PG_SVC}"',
    'PG_JSON=""',
    'if command -v docker >/dev/null 2>&1 && docker ps --format "{{.Names}}" | grep -Eq "^pae-postgres$"; then',
    "  PG_JSON=$(docker exec -i pae-postgres psql -U postgres -d pin_arbitrage -v ON_ERROR_STOP=1 -Atq <<'PAE_RO_SQL' 2>/dev/null | grep -E '^\\{' | tail -n 1 || true",
    'BEGIN READ ONLY;',
    'SELECT json_build_object(',
    "  'workspace_ids', (SELECT COALESCE(json_agg(id ORDER BY id), '[]'::json) FROM workspaces),",
    "  'ws1_min_repin_count', (SELECT COALESCE(min_repin_count, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'ws1_max_boards', (SELECT COALESCE((extraction_targets->'boards'->>'max_boards')::int, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'unencrypted_cookies', (SELECT COUNT(*)::int FROM workspace_settings WHERE pinterest_cookie_enc IS NOT NULL AND BTRIM(pinterest_cookie_enc) <> '' AND pinterest_cookie_enc NOT LIKE 'enc:v1:%'),",
    "  'anchors_dropped', (to_regclass('public.newborn_daily_anchors') IS NULL),",
    "  'rule_profiles_dropped', (to_regclass('public.newborn_rule_profiles') IS NULL)",
    ');',
    'ROLLBACK;',
    'PAE_RO_SQL',
    '  )',
    'fi',
    'echo "PG_RO=${PG_JSON}"'
  ].join('\n');

  const execRes = await runInstaboxReadOnlyExec({
    instaboxKey,
    machineId,
    cmd: vmCmd,
    timeoutSeconds: 30
  });

  const parsed = {};
  for (const line of execRes.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      parsed[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }

  const headMatches = shaMatches(parsed.HEAD, expectedSha || deployedCommit);
  const serviceActive = parsed.SERVICE === 'active';
  const err500 = Number(parsed.ERR_500 || 0);
  const errPgApp = Number(parsed.ERR_PG_APP || 0);
  const errPgSvc = Number(parsed.ERR_PG_SVC || 0);

  addCheck(
    'InstaBox VM HEAD & pae-server status',
    execRes.httpStatus === 200 && execRes.exitCode === 0 && headMatches && serviceActive,
    `HEAD=${parsed.HEAD || 'unknown'}, service=${parsed.SERVICE || 'unknown'}, exit=${execRes.exitCode}`
  );
  addCheck(
    'InstaBox Logs (0 HTTP 500 & 0 pae-postgres errors since boot)',
    execRes.httpStatus === 200 && execRes.exitCode === 0 && err500 === 0 && errPgApp === 0 && errPgSvc === 0,
    `http500=${err500}, pgAppErrors=${errPgApp}, paePostgresErrors=${errPgSvc}`
  );
  const pgEval = evaluatePgReadOnlyPayload(parsed.PG_RO);
  addCheck(
    'PostgreSQL BEGIN READ ONLY Sanity Check (0 plaintext cookies & anchors dropped)',
    execRes.httpStatus === 200 && execRes.exitCode === 0 && pgEval.pass,
    parsed.PG_RO || pgEval.reason
  );
}
