/**
 * src/ui/settings/settings-cookie-pool-helpers.mjs
 *
 * Pure Alpine.js display, health-badge, >24h stale-verification badge, and per-cookie
 * shard/cooldown formatting helpers injected into `window.settingsApp()` via
 * `src/ui/settings/settings-cookie-pool-client.mjs`.
 */

export function getSettingsCookiePoolHelperMembersJs() {
  return `
    cookieHealthLabel(health) {
      const h = String(health || '').trim().toLowerCase();
      if (h === 'valid') return 'Valid (Verified)';
      if (h === 'untested') return 'Saved — Untested';
      if (h === 'expired') return 'Expired / Rejected';
      if (h === 'decrypt_failed') return 'Decrypt Failed';
      return 'Missing (Guest Mode)';
    },

    cookieHealthBadgeClass(health) {
      const h = String(health || '').trim().toLowerCase();
      if (h === 'valid') return 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400';
      if (h === 'untested') return 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300';
      if (h === 'expired' || h === 'decrypt_failed') return 'bg-slate-900 dark:bg-slate-100 border-slate-900 dark:border-slate-100 text-white dark:text-slate-900';
      return 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400';
    },

    isCookieCheckStale(health, checkedAt, nowMs = Date.now()) {
      if (String(health || '').trim().toLowerCase() !== 'valid' || !checkedAt) return false;
      const checkedMs = Date.parse(String(checkedAt));
      const now = (nowMs !== null && nowMs !== '' && Number.isFinite(Number(nowMs))) ? Number(nowMs) : Date.now();
      return Number.isFinite(checkedMs) && checkedMs > 0 && (now - checkedMs) > 86400000;
    },

    formatCookieStaleBadge(checkedAt, nowMs = Date.now()) {
      if (!checkedAt) return '';
      const checkedMs = Date.parse(String(checkedAt));
      const now = (nowMs !== null && nowMs !== '' && Number.isFinite(Number(nowMs))) ? Number(nowMs) : Date.now();
      const ageMs = now - checkedMs;
      if (!Number.isFinite(checkedMs) || checkedMs <= 0 || ageMs <= 86400000) return '';
      const ageHours = Math.floor(ageMs / 3600000);
      if (ageHours >= 48) return 'Stale check (' + Math.floor(ageHours / 24) + 'd ago)';
      if (ageHours > 24) return 'Stale check (' + ageHours + 'h ago)';
      return 'Stale check (>24h)';
    },

    staleValidCookieCount(nowMs = Date.now()) {
      return (Array.isArray(this.cookiePool) ? this.cookiePool : [])
        .filter((c) => c && c.is_enabled !== false && this.isCookieCheckStale(c.cookie_health, c.cookie_checked_at, nowMs))
        .length;
    },

    isSummaryCookieCheckStale(nowMs = Date.now()) {
      if (this.isCookieCheckStale(this.cookieHealth, this.cookieCheckedAt, nowMs)) return true;
      return this.staleValidCookieCount(nowMs) > 0;
    },

    formatSummaryCookieStaleBadge(nowMs = Date.now()) {
      if (this.isCookieCheckStale(this.cookieHealth, this.cookieCheckedAt, nowMs)) {
        return this.formatCookieStaleBadge(this.cookieCheckedAt, nowMs);
      }
      const cnt = this.staleValidCookieCount(nowMs);
      return cnt > 0 ? (cnt + ' stale (>24h)') : '';
    },

    formatCookieAssignedShards(item) {
      if (!item || item.is_enabled === false) return 'Disabled (0 shards)';
      if (item.cookie_health === 'expired' || item.cookie_health === 'decrypt_failed') return 'Excluded (0 shards)';
      if (item.is_cooling_down) return 'Cooling down (0 shards)';
      const active = this.cookiePoolActiveEligible();
      const idx = active.findIndex((c) => Number(c.id) === Number(item.id));
      if (idx === -1 || active.length === 0) return '0 shards';
      let cnt = 0;
      for (let i = 0; i < 20; i++) { if (i % active.length === idx) cnt++; }
      return cnt + ' primary shard' + (cnt === 1 ? '' : 's');
    },

    formatCookieCooldown(item) {
      if (!item || !item.is_cooling_down) return '';
      const sec = Number(item.cooldown_remaining_sec || 0);
      const until = this.formatZoneACooldownUntil(item.auth_cooldown_until);
      return sec > 0 ? ('Cooldown ' + sec + 's (until ' + until + ')') : ('Cooldown until ' + until);
    }`;
}
