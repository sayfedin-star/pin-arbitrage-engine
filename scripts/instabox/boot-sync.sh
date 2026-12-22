#!/usr/bin/env bash
# scripts/instabox/boot-sync.sh — InstaBox VM Boot-Time & Wake-Up Self-Sync Hook
# Root `/usr/local/sbin/pae-boot-postgres.sh` handles Docker/PG16; APP_OWNER runs git sync, npm ci, TCP wait, cookie vault backfill & migrate.
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
export PAE_DISK_PATH="${PAE_DISK_PATH:-/data/postgres}"
APP_DIR="${INSTABOX_APP_DIR:-/data/app}"
PG_BOOT_HELPER="/usr/local/sbin/pae-boot-postgres.sh"
MODE="${1:---sync}"
# Strict allowlist validation for MODE before any privileged execution or user switch
case "${MODE}" in
  --sync|--boot|--force|--install-hook|--check-uptime|--reset-epoch) ;;
  *)
    echo "[instabox-boot-sync] ❌ Invalid mode '${MODE}'. Allowed: --sync|--boot|--force|--install-hook|--check-uptime|--reset-epoch" >&2
    exit 2
    ;;
esac
enforce_env_permissions() {
  local f
  for f in "/data/app/.env" "${APP_DIR}/.env"; do
    if [ -f "${f}" ] && [ ! -L "${f}" ]; then chmod 600 "${f}" 2>/dev/null || true; fi
  done
}
# Informational uptime telemetry (power transitions managed externally by CI Stage 0 / Wake-Shield)
check_and_reset_uptime_epoch() {
  if [ -f "/proc/uptime" ]; then
    local uptime_seconds uptime_minutes
    uptime_seconds=$(awk '{print int($1)}' /proc/uptime 2>/dev/null || echo 0)
    uptime_minutes=$((uptime_seconds / 60))
    echo "[instabox-boot-sync] Kernel /proc/uptime is ${uptime_minutes}m (preserved across pause/resume). InstaBox Free-plan initial continuous max-run baseline is 120m (tracked server-side with 30m idle auto-pause)."
  else
    echo "[instabox-boot-sync] /proc/uptime not present. Non-Linux or container environment (InstaBox Free-plan initial max-run baseline: 120m)."
  fi
}
# Unprivileged PostgreSQL TCP readiness wait (up to 60s, no Docker needed)
wait_for_postgres_tcp() {
  local env_file=""
  if [ -f "${APP_DIR}/.env" ] && [ ! -L "${APP_DIR}/.env" ]; then
    env_file="${APP_DIR}/.env"
  elif [ -f "/data/app/.env" ] && [ ! -L "/data/app/.env" ]; then
    env_file="/data/app/.env"
  fi
  node -e '
    const fs = require("node:fs"), net = require("node:net");
    const envFile = process.argv[1] || "";
    let dsn = process.env.DATABASE_URL || "";
    if (!dsn && envFile) {
      try {
        const m = fs.readFileSync(envFile, "utf8").match(/^DATABASE_URL=["'\'']?([^"'\''\r\n]+)/m);
        if (m) dsn = m[1].trim();
      } catch (_) {}
    }
    let host = "127.0.0.1", port = 5432;
    if (dsn) {
      try {
        const u = new URL(dsn);
        if (u.hostname) host = u.hostname;
        const p = Number(u.port);
        if (u.port && Number.isInteger(p) && p > 0 && p <= 65535) port = p;
      } catch (_) {}
    }
    const deadlineMs = Date.now() + 60_000;
    const probeOnce = () => new Promise((resolve) => {
      const sock = net.connect({ host, port, timeout: 1500 });
      const finish = (ok) => { sock.removeAllListeners(); sock.destroy(); resolve(ok); };
      sock.once("connect", () => finish(true));
      sock.once("timeout", () => finish(false));
      sock.once("error", () => finish(false));
    });
    (async () => {
      console.log(`[instabox-boot-sync] Waiting up to 60s for PostgreSQL TCP readiness at ${host}:${port}...`);
      while (Date.now() <= deadlineMs) {
        if (await probeOnce()) {
          console.log(`[instabox-boot-sync] ✅ PostgreSQL TCP endpoint ${host}:${port} is accepting connections.`);
          process.exit(0);
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      console.error(`[instabox-boot-sync] ❌ FATAL: PostgreSQL TCP endpoint ${host}:${port} did not accept connections within 60s.`);
      process.exit(1);
    })();
  ' "${env_file}"
}

# Mode 1: Install root-owned PG boot helper + split systemd ExecStartPre hook
if [ "${MODE}" = "--install-hook" ]; then
  enforce_env_permissions
  if [ -f "${APP_DIR}/scripts/instabox/boot-sync.sh" ] && [ ! -L "${APP_DIR}/scripts/instabox/boot-sync.sh" ]; then
    chmod +x "${APP_DIR}/scripts/instabox/boot-sync.sh" 2>/dev/null || true
  fi

  echo "[instabox-boot-sync] Installing root-owned PostgreSQL boot helper at ${PG_BOOT_HELPER}..."
  sudo tee "${PG_BOOT_HELPER}" >/dev/null <<'PGBOOT_EOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
APP_DIR="${INSTABOX_APP_DIR:-/data/app}"
for env_candidate in "/data/app/.env" "${APP_DIR}/.env"; do
  if [ -f "${env_candidate}" ] && [ ! -L "${env_candidate}" ]; then
    chmod 600 "${env_candidate}" 2>/dev/null || true
  fi
done
if ! command -v docker >/dev/null 2>&1 || [ ! -d "/data/postgres" ]; then
  echo "[pae-boot-postgres] Docker or /data/postgres not present; skipping container boot."
  exit 0
fi
mkdir -p /data/tmp
chmod 1777 /data/tmp 2>/dev/null || true
pg_env_file=""
cleanup_pg_env() {
  if [ -n "${pg_env_file}" ] && [ -f "${pg_env_file}" ] && [ ! -L "${pg_env_file}" ]; then
    rm -f "${pg_env_file}"
  fi
}
trap cleanup_pg_env EXIT INT TERM
needs_recreate=0
if docker ps -a --format '{{.Names}}' | grep -Eq '^pae-postgres$'; then
  current_shm=$(docker inspect pae-postgres --format '{{.HostConfig.ShmSize}}' 2>/dev/null || echo 0)
  has_tmp_mount=$(docker inspect pae-postgres --format '{{range .Mounts}}{{if eq .Destination "/data/tmp"}}found{{end}}{{end}}' 2>/dev/null || echo "")

  if [ "${current_shm}" -lt 1073741824 ] || [ "${has_tmp_mount}" != "found" ]; then
    echo "[pae-boot-postgres] Upgrading pae-postgres container (shm: ${current_shm}, tmp_mount: ${has_tmp_mount:-none})..."
    docker exec pae-postgres psql -U postgres -d pin_arbitrage -c "CHECKPOINT;" 2>/dev/null || true
    docker stop -t 30 pae-postgres 2>/dev/null || true
    docker rm pae-postgres 2>/dev/null || true
    needs_recreate=1
  elif ! docker ps --format '{{.Names}}' | grep -Eq '^pae-postgres$'; then
    echo "[pae-boot-postgres] Starting stopped pae-postgres container..."
    if ! docker start pae-postgres; then
      echo "[pae-boot-postgres] ❌ Failed starting existing pae-postgres container." >&2
      exit 1
    fi
  fi
else
  needs_recreate=1
fi

if [ "${needs_recreate}" -eq 1 ]; then
  echo "[pae-boot-postgres] Launching pae-postgres with --shm-size=1g, --ulimit nofile=65536:65536, TMPDIR=/data/tmp, and max_connections=250..."
  pg_pass="${POSTGRES_PASSWORD:-}"
  if [ -n "${pg_pass}" ] && command -v node >/dev/null 2>&1; then
    if ! node -e 'if (/[\r\n\0]/.test(process.env.POSTGRES_PASSWORD || "")) process.exit(1);'; then
      echo "[pae-boot-postgres] ❌ Refusing POSTGRES_PASSWORD containing CR, LF, or NUL characters." >&2
      exit 1
    fi
  fi
  if [ -z "${pg_pass}" ] && command -v node >/dev/null 2>&1; then
    env_file=""
    if [ -f "/data/app/.env" ] && [ ! -L "/data/app/.env" ]; then
      env_file="/data/app/.env"
    elif [ -f "${APP_DIR}/.env" ] && [ ! -L "${APP_DIR}/.env" ]; then
      env_file="${APP_DIR}/.env"
    fi
    if [ -n "${env_file}" ]; then
      if ! pg_pass=$(node -e '
        const fs = require("fs");
        try {
          const m = fs.readFileSync(process.argv[1], "utf8").match(/^DATABASE_URL=["'"'"']?([^"'"'"'\r\n]+)/m);
          if (m) {
            const decoded = decodeURIComponent(new URL(m[1].trim()).password || "");
            if (/[\r\n\0]/.test(decoded)) process.exit(2);
            process.stdout.write(decoded);
          }
        } catch (_) {}
      ' "${env_file}"); then
        echo "[pae-boot-postgres] ❌ Refusing DATABASE_URL password containing CR, LF, or NUL characters." >&2
        exit 1
      fi
    fi
  fi
  for f in "/data/app/.env" "${APP_DIR}/.env"; do
    if [ -z "${pg_pass}" ] && [ -f "${f}" ] && [ ! -L "${f}" ]; then
      pg_pass=$(grep -E '^DATABASE_URL=' "${f}" | head -n1 | sed -E 's|^DATABASE_URL=["'\'' ]?||; s|["'\'' ]*$||' | sed -nE 's|^postgres(ql)?://[^:]+:([^@]+)@.*|\2|p' || true)
    fi
  done
  if [ -z "${pg_pass}" ]; then
    echo "[pae-boot-postgres] ❌ Refusing to launch pae-postgres without POSTGRES_PASSWORD or DATABASE_URL password." >&2
    exit 1
  fi

  case "${pg_pass}" in
    *$'\r'*|*$'\n'*)
      echo "[pae-boot-postgres] ❌ Refusing POSTGRES_PASSWORD containing CR or LF characters." >&2
      exit 1
      ;;
  esac
  if command -v node >/dev/null 2>&1; then
    if ! PG_PASS_CHECK="${pg_pass}" node -e 'if (/[\r\n\0]/.test(process.env.PG_PASS_CHECK || "")) process.exit(1);'; then
      echo "[pae-boot-postgres] ❌ Refusing POSTGRES_PASSWORD containing CR, LF, or NUL characters." >&2
      exit 1
    fi
  fi

  umask 077
  pg_env_file=$(mktemp /data/tmp/pae-pg-env.XXXXXX 2>/dev/null || mktemp /tmp/pae-pg-env.XXXXXX)
  chmod 600 "${pg_env_file}"
  printf 'TMPDIR=/data/tmp\nPOSTGRES_DB=pin_arbitrage\nPOSTGRES_PASSWORD=%s\n' "${pg_pass}" > "${pg_env_file}"

  if ! docker run -d --name pae-postgres --restart unless-stopped --shm-size=1g \
    --ulimit nofile=65536:65536 \
    -v /data/postgres:/var/lib/postgresql/data -v /data/tmp:/data/tmp \
    --env-file "${pg_env_file}" -p 127.0.0.1:5432:5432 \
    postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93 -c max_connections=250; then
    echo "[pae-boot-postgres] ❌ Failed launching pae-postgres container." >&2
    exit 1
  fi
  cleanup_pg_env
fi
# Wait for PostgreSQL readiness — FAIL CLOSED if still unavailable after 30s
pg_ready=0
for _ in $(seq 1 30); do
  if docker exec pae-postgres pg_isready -U postgres -d pin_arbitrage >/dev/null 2>&1; then
    pg_ready=1
    break
  fi
  sleep 1
done
if [ "${pg_ready}" -ne 1 ]; then
  echo "[pae-boot-postgres] ❌ FATAL: pae-postgres did not become ready within 30s." >&2
  exit 1
fi
# Apply idempotent PostgreSQL 16 database-level & system-level tuning parameters
docker exec pae-postgres psql -U postgres -d pin_arbitrage \
  -c "ALTER SYSTEM SET shared_buffers = '2GB';" \
  -c "ALTER DATABASE pin_arbitrage SET statement_timeout = '60s';" \
  -c "ALTER DATABASE pin_arbitrage SET lock_timeout = '15s';" \
  -c "ALTER DATABASE pin_arbitrage SET idle_in_transaction_session_timeout = '60s';" \
  -c "ALTER DATABASE pin_arbitrage SET random_page_cost = 1.1;" \
  -c "ALTER DATABASE pin_arbitrage SET work_mem = '64MB';" >/dev/null 2>&1 || true
verified_shm=$(docker inspect pae-postgres --format '{{.HostConfig.ShmSize}}' 2>/dev/null || echo 0)
if [ "${verified_shm}" -ge 1073741824 ]; then
  docker exec pae-postgres psql -U postgres -d pin_arbitrage \
    -c "ALTER DATABASE pin_arbitrage SET max_parallel_workers_per_gather = 2;" \
    -c "ALTER SYSTEM RESET max_parallel_workers_per_gather;" \
    -c "SELECT pg_reload_conf();" >/dev/null 2>&1 || true
  echo "[pae-boot-postgres] ✅ pae-postgres verified with 1G /dev/shm and PG16 tuning parameters."
fi
PGBOOT_EOF

  sudo chown root:root "${PG_BOOT_HELPER}"
  sudo chmod 0755 "${PG_BOOT_HELPER}"

  if command -v systemctl >/dev/null 2>&1; then
    echo "[instabox-boot-sync] Configuring split systemd ExecStartPre hooks for pae-server.service..."
    sudo mkdir -p /etc/systemd/system/pae-server.service.d
    sudo tee /etc/systemd/system/pae-server.service.d/boot-sync.conf >/dev/null <<EOF
[Service]
Environment=PAE_DISK_PATH=/data/postgres
ExecStartPre=+${PG_BOOT_HELPER}
ExecStartPre=/bin/bash ${APP_DIR}/scripts/instabox/boot-sync.sh --boot
EOF
    sudo systemctl daemon-reload
    echo "[instabox-boot-sync] ✅ Split systemd boot-sync hooks installed (root PG helper + unprivileged app sync)."
  fi
  exit 0
fi

if [ "${MODE}" = "--check-uptime" ] || [ "${MODE}" = "--reset-epoch" ]; then
  check_and_reset_uptime_epoch
  exit 0
fi

# Mode 2: Unprivileged Git + Dependencies + TCP Wait + Unconditional Migration
if [ ! -d "${APP_DIR}/.git" ]; then
  echo "[instabox-boot-sync] Skipping: ${APP_DIR}/.git not found."
  exit 0
fi

# If invoked as root, warn if ${PG_BOOT_HELPER} is missing, then drop privileges to APP_OWNER.
APP_OWNER=$(stat -c '%U' "${APP_DIR}" 2>/dev/null || echo "")
if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
  if [ ! -x "${PG_BOOT_HELPER}" ]; then
    echo "[instabox-boot-sync] ⚠️ WARNING: Root PostgreSQL boot helper ${PG_BOOT_HELPER} is not installed/executable yet. Run 'bash ${APP_DIR}/scripts/instabox/boot-sync.sh --install-hook' before the next VM reboot! Continuing with Docker restart policy + TCP readiness wait..." >&2
  fi
  if [ -n "${APP_OWNER}" ] && [ "${APP_OWNER}" != "root" ]; then
    if command -v runuser >/dev/null 2>&1; then
      exec env INSTABOX_APP_DIR="${APP_DIR}" runuser -u "${APP_OWNER}" -- /bin/bash "${APP_DIR}/scripts/instabox/boot-sync.sh" "${MODE}"
    else
      exec sudo -u "${APP_OWNER}" env INSTABOX_APP_DIR="${APP_DIR}" /bin/bash "${APP_DIR}/scripts/instabox/boot-sync.sh" "${MODE}"
    fi
  fi
fi

enforce_env_permissions
cd "${APP_DIR}" || { echo "[instabox-boot-sync] ❌ Failed to cd into ${APP_DIR}." >&2; exit 1; }
check_and_reset_uptime_epoch

# Pre-flight: validate a strict 32-byte COOKIE_ENCRYPTION_KEY BEFORE git fetch / git reset / migrations
verify_cookie_encryption_key() {
  PAE_BOOT_APP_DIR="${APP_DIR}" node -e '
    const fs = require("node:fs"), path = require("node:path");
    const stripQuotes = (s) => {
      let v = String(s || "").trim();
      if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) v = v.slice(1, -1).trim();
      return v;
    };
    const decode32ByteKey = (rawKey) => {
      const t = stripQuotes(rawKey);
      if (!t) return null;
      if (/^[0-9a-fA-F]{64}$/.test(t)) return Buffer.from(t, "hex");
      if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(t)) {
        const norm = t.replace(/-/g, "+").replace(/_/g, "/");
        const decoded = Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64");
        if (decoded.length === 32) return decoded;
      }
      return null;
    };
    const readEnvFile = (filePath) => {
      try {
        if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) return {};
        const out = {};
        for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
          const t = line.trim();
          if (!t || t.startsWith("#") || !t.includes("=")) continue;
          const idx = t.indexOf("="), k = t.slice(0, idx).trim();
          let v = t.slice(idx + 1).trim();
          if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) v = v.slice(1, -1);
          if (k && out[k] === undefined) out[k] = v;
        }
        return out;
      } catch (_) { return {}; }
    };
    const appDir = process.env.PAE_BOOT_APP_DIR || "/data/app";
    let rawKey = stripQuotes(process.env.COOKIE_ENCRYPTION_KEY || "");
    let rawPrev = stripQuotes(process.env.COOKIE_ENCRYPTION_KEY_PREV || "");
    for (const p of new Set([path.join(appDir, ".env"), "/data/app/.env"])) {
      const parsed = readEnvFile(p);
      if (!rawKey && parsed.COOKIE_ENCRYPTION_KEY) rawKey = stripQuotes(parsed.COOKIE_ENCRYPTION_KEY);
      if (!rawPrev && parsed.COOKIE_ENCRYPTION_KEY_PREV) rawPrev = stripQuotes(parsed.COOKIE_ENCRYPTION_KEY_PREV);
    }
    if (!rawKey) {
      console.error("[instabox-boot-sync] ❌ FATAL: COOKIE_ENCRYPTION_KEY is missing (neither set in environment nor in " + appDir + "/.env). Aborting BEFORE git fetch/reset and migrations. Provision a valid 32-byte hex/base64 COOKIE_ENCRYPTION_KEY in " + appDir + "/.env (chmod 600) and retry.");
      process.exit(1);
    }
    if (!decode32ByteKey(rawKey)) {
      console.error("[instabox-boot-sync] ❌ FATAL: COOKIE_ENCRYPTION_KEY is malformed (must be 64-char hex or 32-byte base64/base64url). Aborting BEFORE git fetch/reset and migrations.");
      process.exit(1);
    }
    if (rawPrev && !decode32ByteKey(rawPrev)) {
      console.error("[instabox-boot-sync] ❌ FATAL: COOKIE_ENCRYPTION_KEY_PREV is malformed (must be 64-char hex or 32-byte base64/base64url). Aborting BEFORE git fetch/reset and migrations.");
      process.exit(1);
    }
  '
}

verify_cookie_encryption_key || exit 1

OLD_SHA=$(git -c safe.directory="${APP_DIR}" rev-parse HEAD 2>/dev/null || echo "unknown")
echo "[instabox-boot-sync] Checking origin/main updates (current SHA: ${OLD_SHA})..."

if git -c safe.directory="${APP_DIR}" fetch origin main --quiet 2>/dev/null; then
  REMOTE_SHA=$(git -c safe.directory="${APP_DIR}" rev-parse origin/main 2>/dev/null || echo "${OLD_SHA}")
  if [ "${MODE}" = "--force" ] || ( [ "${OLD_SHA}" != "${REMOTE_SHA}" ] && ! git -c safe.directory="${APP_DIR}" merge-base --is-ancestor "${REMOTE_SHA}" "${OLD_SHA}" 2>/dev/null ); then
    echo "[instabox-boot-sync] 🔄 Updating ${APP_DIR} from ${OLD_SHA} -> ${REMOTE_SHA}..."
    git -c safe.directory="${APP_DIR}" reset --hard HEAD
    git -c safe.directory="${APP_DIR}" clean -fd -e .env -e '.env.*' -e '*.env'
    git -c safe.directory="${APP_DIR}" checkout -f -B main origin/main
    git -c safe.directory="${APP_DIR}" reset --hard origin/main
    if [ -f "${APP_DIR}/scripts/instabox/boot-sync.sh" ] && [ ! -L "${APP_DIR}/scripts/instabox/boot-sync.sh" ]; then
      chmod +x "${APP_DIR}/scripts/instabox/boot-sync.sh" 2>/dev/null || true
    fi
    enforce_env_permissions

    if [ ! -d "${APP_DIR}/node_modules/fastify" ] || git -c safe.directory="${APP_DIR}" diff --name-only "${OLD_SHA}" "${REMOTE_SHA}" 2>/dev/null | grep -qE '^package(-lock)?\.json$'; then
      echo "[instabox-boot-sync] 📦 Synchronizing production dependencies via npm ci..."
      if ! npm ci --omit=dev --no-audit --no-fund; then
        echo "[instabox-boot-sync] ❌ npm ci failed; aborting boot sync." >&2
        exit 1
      fi
    fi
    echo "[instabox-boot-sync] ✅ Code synchronized to ${REMOTE_SHA}."
  else
    if [ ! -d "${APP_DIR}/node_modules/fastify" ]; then
      echo "[instabox-boot-sync] 📦 Installing missing production dependencies via npm ci..."
      if ! npm ci --omit=dev --no-audit --no-fund; then
        echo "[instabox-boot-sync] ❌ npm ci failed; aborting boot sync." >&2
        exit 1
      fi
    fi
    echo "[instabox-boot-sync] ✅ Already at latest commit (${REMOTE_SHA})."
  fi
else
  echo "[instabox-boot-sync] ⚠️ Could not reach origin/main (offline or transient DNS); proceeding with local HEAD (${OLD_SHA})."
  if [ ! -d "${APP_DIR}/node_modules/fastify" ]; then
    echo "[instabox-boot-sync] ❌ node_modules/fastify missing while offline; cannot boot." >&2
    exit 1
  fi
fi

# Unconditionally verify postgres driver patch, TCP readiness, cookie encryption vault, and migrations
echo "[instabox-boot-sync] 🔧 Verifying postgres driver patch..."
if ! node scripts/patch-postgres.mjs; then
  echo "[instabox-boot-sync] ❌ postgres driver patch failed; aborting boot." >&2
  exit 1
fi

wait_for_postgres_tcp || exit 1
echo "[instabox-boot-sync] 🔐 Running idempotent workspace cookie vault encryption check..."
if ! node scripts/encrypt-workspace-cookies.mjs --allow-duplicates; then
  echo "[instabox-boot-sync] ❌ Workspace cookie encryption backfill failed; aborting boot before migrations." >&2
  exit 1
fi
echo "[instabox-boot-sync] 🗄️ Running idempotent database migrations..."
if ! node scripts/migrate.mjs; then
  echo "[instabox-boot-sync] ❌ Database migration failed; aborting boot." >&2
  exit 1
fi
exit 0
