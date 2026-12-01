# InstaBox Free-Tier Lifecycle, Privilege-Split Boot & PostgreSQL 16 Playbook

> **Scope:** Pin Arbitrage Engine (PAE) VPS Infrastructure (`m_agq2t32m5xv5joj67rqoze5h4u`), Post-Wave 6 Privilege-Split Systemd Boot, Turnkey `enc:v1:` Cookie Cutover, Official InstaBox Activity Lease Lifecycle (`scripts/lib/fleet-runner.mjs`), Dedicated PostgreSQL 16 Tuning, and Fail-Closed Production Verification.

---

## 1. Production Topology Overview

Pin Arbitrage Engine runs on an InstaBox sandbox VM (`m_agq2t32m5xv5joj67rqoze5h4u`) with strict separation between root container boot and unprivileged application execution:

- **Dedicated PostgreSQL 16 Container (`pae-postgres`):** Persistent 20 GiB volume at `/data/postgres`, `postgres:16-alpine -c max_connections=250`, `--shm-size=1g`, and `-v /data/tmp:/data/tmp` (`TMPDIR=/data/tmp`).
- **Fastify v5 Origin Server (`pae-server.service`):** Listens on `http://127.0.0.1:3000` running as the unprivileged `user` service account (`User=user`, matching `APP_OWNER` of `/data/app`).
- **Cloudflare Zero Trust Tunnel (`cloudflared`) + Edge Wake-Shield (`workers/wake-shield/src/index.mjs`):** Exposes `https://app.hymum.com` and `db.hymum.com` without open inbound firewall ports, enforcing HMAC-SHA256 expiring cookies (`SameSite=Strict`), same-origin CSRF checks before `x-api-key` injection, and automated InstaBox VM wakeup.
- **Privilege-Split Systemd Boot Hooks:**
  1. `ExecStartPre=+/usr/local/sbin/pae-boot-postgres.sh` (root-owned `0755 root:root`, installed once via `--install-hook`): boots/ensures `pae-postgres` and applies idempotent `ALTER DATABASE` tuning.
  2. `ExecStartPre=/bin/bash /data/app/scripts/instabox-boot-sync.sh --boot` (unprivileged `user` / `APP_OWNER`): validates a strict 32-byte `COOKIE_ENCRYPTION_KEY` **before** `git fetch origin main` + `git reset --hard origin/main`, runs `npm ci --no-audit --no-fund`, waits for PostgreSQL TCP readiness, executes turnkey pre-migration `node scripts/encrypt-workspace-cookies.mjs --allow-duplicates`, and runs idempotent `node scripts/migrate.mjs` (`001..029`).

---

## 2. Official InstaBox Free-Plan Lifecycle Mechanics

### A. Fixed 30-Minute Idle Auto-Pause (`0s` Cooldown)
- InstaBox free-plan machines auto-pause after **`30 minutes` (`1800s`)** of inactivity (`autoSuspendAfterSeconds: 1800`).
- Clean idle auto-pause incurs **`0 seconds` cooldown** (`cooldownUntil: null`) AND **resets max-run cooldown escalation steps**.
- Releasing activity leases immediately upon fleet completion ensures the VM sleeps cleanly between scheduled runs with zero penalty.

### B. Dynamic `maxRunMinutes` (`120m` -> `480m`) & Escalating Max-Run Cooldowns
- After resuming from suspended/stopped state, `maxRunMinutes` starts at **`120 minutes` (2 hours)** and grows automatically with active guest execution up to a hard ceiling of **`480 minutes` (8 hours)**.
- Hitting the hard `480m` wall triggers a forced suspension with an escalating mandatory cooldown (`5–20m` -> `60–75m` -> `120–135m`).

### C. Smart CI Stage 0 Preemptive Reset (`410m` Guard with Active-Lease Protection)
In `.github/actions/setup-instabox-db/action.yml` (when `skip-wakeup` is `false` and `IB_API_KEY` is configured):
1. Queries `GET https://api.instabox.sh/v1/machines/${IB_MACHINE_ID}` to inspect `state`, `runStartedAt`, `maxRunMinutes`, and `cooldownUntil`.
2. Checks for active activity leases or running crawler workers before considering any power transition (`scripts/instabox-boot-sync.sh --check-uptime` is strictly informational in-VM and never kills active jobs).
3. If the machine is idle and continuous runtime exceeds **`410 minutes`** (approaching the `480m` hard ceiling), Stage 0 executes an idempotent external reset (`POST /suspend` -> wait `suspended` -> `POST /start`).
4. Dispatches a lightweight guest `POST /exec` (`["echo", "pae-stage0-active"]`) readiness probe so InstaBox registers active execution for clean `120m -> 240m -> 480m` extension across consecutive pipelines.

---

## 3. Official Activity Lease API (`scripts/lib/fleet-runner.mjs`)

> **Important:** Passive `GET /v1/machines/{id}` polls do **NOT** count as machine activity and do **NOT** prevent the 30-minute idle auto-pause.

All long-running CLI fleets and consolidation scripts run inside `runFleetLifecycle()` / `startInstaBoxActivityLease()` in `scripts/lib/fleet-runner.mjs`:

- **Acquire & Renew (`PUT`):** Immediately on startup and every **`240,000 ms` (4 minutes)** thereafter:
  ```http
  PUT https://api.instabox.sh/v1/machines/{machineId}/activity-leases/{taskId}
  Authorization: Bearer <INSTABOX_API_KEY>
  X-API-Key: <INSTABOX_API_KEY>
  Content-Type: application/json

  {"ttlSeconds": 600}
  ```
- **Deterministic Cleanup (`DELETE` + `sql.end()` in `finally`):**
  Every canonical crawler/rollup script (`scripts/keyword-fleet.mjs`, `scripts/keyword-velocity-crawler.mjs`, `scripts/creator-fleet.mjs`, `scripts/creator-velocity-crawler.mjs`, `scripts/newborn-fleet.mjs`, `scripts/cluster-intelligence.mjs`, `scripts/domain-enrich.mjs`, `scripts/refresh-domain-rollup.mjs`, `scripts/backfill_rolling_window_gains.mjs`) releases its lease via `DELETE /v1/machines/{machineId}/activity-leases/{taskId}` and closes its PostgreSQL pool in `finally`.

---

## 4. Privilege-Split Boot & PostgreSQL 16 Tuning (`scripts/instabox-boot-sync.sh`)

1. **Strict Privilege Split & Secret Hygiene:**
   - `MODE` is validated against an explicit allowlist (`--sync|--boot|--force|--install-hook|--check-uptime|--reset-epoch`).
   - `/data/app/.env` is locked to `chmod 600`.
   - Root helper `/usr/local/sbin/pae-boot-postgres.sh` passes `POSTGRES_PASSWORD` to `docker run` exclusively via a temporary `0600` `--env-file` deleted immediately after container creation (zero password exposure in `ps aux` argv).
   - Unprivileged `--boot` runs as `user` (`APP_OWNER` of `/data/app`) without root privileges, fails closed (`exit 1` with a clear diagnostic to `stderr`) if a strict 32-byte `COOKIE_ENCRYPTION_KEY` (64-hex or 32-byte base64/base64url) is missing or malformed **before** `git fetch`/`git reset --hard origin/main`, waits up to `60s` for PostgreSQL TCP readiness, unconditionally executes `node scripts/encrypt-workspace-cookies.mjs --allow-duplicates`, and runs `node scripts/migrate.mjs` fail-closed (halting systemd startup on migration failure).
2. **Database-Level PostgreSQL 16 Tuning (`pin_arbitrage`):**
   ```sql
   ALTER DATABASE pin_arbitrage SET statement_timeout = '60s';
   ALTER DATABASE pin_arbitrage SET lock_timeout = '15s';
   ALTER DATABASE pin_arbitrage SET idle_in_transaction_session_timeout = '60s';
   ALTER DATABASE pin_arbitrage SET random_page_cost = 1.1;
   ALTER DATABASE pin_arbitrage SET work_mem = '32MB';
   ALTER DATABASE pin_arbitrage SET max_parallel_workers_per_gather = 2;
   ```

---

## 5. Turnkey Wave 6 Production Cutover & Fail-Closed CI Verification

### A. CI Quality & Ephemeral PG16 Gates (`.github/workflows/ci.yml`)
Every push / pull request runs two mandatory pre-deploy jobs:
1. **`verify`:** Runs `npm run check` (`check-syntax-and-templates.mjs` + `check-module-dag.mjs` + `eslint --max-warnings=0`) and `DATABASE_URL="" npm test` (all 10 pure-behavioral offline suites `tests/01..10-*.test.mjs`).
2. **`pg16-integration`:** Provisions an ephemeral `postgres:16-alpine` service container and runs `PAE_REQUIRE_PG16=1 npm run test:pg16` (`tests/pg16/real-db-integration.mjs`), verifying all `001..029` migrations from scratch (and idempotent second pass), `newborn_daily_anchors` drop (`028b`), `chk_ws_settings_cookie_enc_v1` constraint (`029`), composite `(folder_id, workspace_id)` FKs and cascade deletes, `encrypt-workspace-cookies.mjs` backfill & `COOKIE_ENCRYPTION_KEY_PREV` key rotation, and `ingestPinsBatch` symmetric positive `save_count`/`repin_count` + `NULL` preservation + monotonic `GREATEST` engagement counters.

### B. Turnkey Production Cutover (`deploy_and_verify`)
Before Migration `029` enforces `chk_ws_settings_cookie_enc_v1` on live `pae-postgres`:
1. Ensure a valid 32-byte `COOKIE_ENCRYPTION_KEY` (64-char hex or 32-byte base64) is present in `/data/app/.env` (and optional `COOKIE_ENCRYPTION_KEY_PREV` during key rotation).
2. In `.github/workflows/ci.yml` (`deploy_and_verify`), `DEPLOY_PAYLOAD` dispatches with `"noHistory": true` and forwards `COOKIE_ENCRYPTION_KEY` (plus optional `COOKIE_ENCRYPTION_KEY_PREV`) in `env`. A Node pre-flight gate validates strict 32-byte key format (`64`-hex or strict 32-byte base64/base64url matching `src/lib/secret-crypto.mjs`) **before** `git fetch`, `systemctl stop pae-server`, `git reset`, or `migrate.mjs` — atomically seeding `/data/app/.env` (`0600`) from `secrets.COOKIE_ENCRYPTION_KEY` if absent on the VM, supporting rotation when `COOKIE_ENCRYPTION_KEY_PREV` matches the current VM key, and failing closed without mutating VM state if missing, malformed, or mismatched. It then stops `pae-server` so legacy code never runs against post-`028`/`028b`/`029` schema, resets to `origin/main`, runs `npm ci`, and executes in exact order:
   ```bash
   node scripts/encrypt-workspace-cookies.mjs --allow-duplicates
   node scripts/migrate.mjs
   ```
   - `encrypt-workspace-cookies.mjs` checks `to_regclass('public.workspace_settings')`, transactionally encrypts any legacy plaintext rows to `enc:v1:`, re-encrypts any `COOKIE_ENCRYPTION_KEY_PREV` rows to the active key, and flags duplicate workspace cookies.
   - `migrate.mjs` applies `028b_drop_newborn_daily_anchors.sql` (permanently dropping `newborn_daily_anchors`) and `029_enforce_encrypted_cookies.sql` (adding `chk_ws_settings_cookie_enc_v1`).
   - Re-installs the systemd boot hook (`--install-hook`) and starts `pae-server`.
3. **Fail-Closed Live Verification (`scripts/verify-live-readonly.mjs`):**
   - `deploy_and_verify` fails closed (`exit 1`) if `API_SECRET_KEY` is unavailable rather than skipping live checks.
   - `scripts/verify-live-readonly.mjs` verifies:
     - Active git SHA match, `ActiveEnterTimestamp`-scoped `journalctl` (`pae-server`) AND `docker logs --since` (`pae-postgres`) zero runtime/SQL errors, clean SSR HTML responses (`/radar`, `/discover`, `/folders`, `/folders/:id`, `/folders/:id/newborn`, `/watchlist`, `/settings`), and `302 -> /watchlist?tab=creators` redirect on `/creators`.
     - Live `/api/creators`, `/api/domains` JSON (preserving 100% of external domains while excluding only Pinterest internal hosts), dynamic Workspace 1/2 settings/folder isolation, and write-only `/api/workspaces/cookie` redaction.
     - Fail-closed read-only PostgreSQL assertions (`PG_RO`, piped over stdin inside `BEGIN READ ONLY; SELECT json_build_object(...); ROLLBACK;`) confirming `unencrypted_cookies = 0` and `to_regclass('public.newborn_daily_anchors') IS NULL` (`anchors_dropped = true`).
