/**
 * scripts/lib/migrate-jit.mjs
 *
 * Runtime connection defaults and best-effort PostgreSQL JIT disablement helpers
 * for `scripts/migrate.mjs`.
 */

export const MIGRATION_CLIENT_OPTIONS = Object.freeze({
  max: 1,
  max_lifetime: false,
  applicationName: 'pae-migrate',
  connection: {
    TimeZone: 'UTC',
    jit: 'off',
    statement_timeout: 300000,
    lock_timeout: 30000
  }
});

/**
 * Best-effort disables PostgreSQL JIT at both session and database scope
 * outside any user DDL transaction. Safely ignores permission errors (`42501`)
 * so non-superuser test/CI roles never abort.
 */
export async function ensureDatabaseJitOff(sql) {
  if (typeof sql !== 'function') {
    return { sessionOff: false, databaseOff: false };
  }
  let sessionOff = false;
  let databaseOff = false;
  try {
    await sql`SET jit = off`;
    sessionOff = true;
  } catch (_) {}
  try {
    const rows = await sql`SELECT current_database() AS db_name`;
    const dbName = String(rows?.[0]?.db_name || '').trim();
    if (dbName && typeof sql.unsafe === 'function') {
      const escaped = dbName.replace(/"/g, '""');
      await sql.unsafe(`ALTER DATABASE "${escaped}" SET jit = off`);
      databaseOff = true;
    }
  } catch (_) {
    // Best-effort: swallow SQLSTATE 42501 (insufficient_privilege) and non-superuser errors
  }
  return { sessionOff, databaseOff };
}
