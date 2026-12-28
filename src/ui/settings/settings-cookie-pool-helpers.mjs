/**
 * src/ui/settings/settings-cookie-pool-helpers.mjs
 *
 * Pure Alpine.js display, health-badge, >24h stale-verification badge, AIMD RPS,
 * and truthful active Zone-A worker formatting helpers injected into `window.settingsApp()`
 * via `src/ui/settings/settings-cookie-pool-client.mjs`.
 */

import {
  MANUAL_SHARDS_PER_COOKIE_MAX,
  computeAutoAdaptiveShardsPerCookie,
  resolveEffectiveZoneAShardCap
} from '../../lib/cookie-runtime-policy.mjs';

const DEFAULT_SINGLE_COOKIE_AUTO_CAP = resolveEffectiveZoneAShardCap({
  plannedShards: MANUAL_SHARDS_PER_COOKIE_MAX,
  healthyCookieCount: 1,
  manualShardsPerCookie: null
});
const DEFAULT_MULTI_COOKIE_AUTO_PER_COOKIE = computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 2 });

/**
 * Formats a cookie's live shared AIMD target RPS for UI badges (e.g. `"2.00 rps"`).
 */
export function formatCookieAimdRps(rps) {
  const n = (rps === null || rps === undefined || rps === '' || typeof rps === 'boolean') ? NaN : Number(rps);
  const val = (Number.isFinite(n) && n > 0) ? n : 2.0;
  return `${val.toFixed(2)} rps`;
}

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

    formatCookieAimdRps(rps) {
      const n = (rps === null || rps === undefined || rps === '' || typeof rps === 'boolean') ? NaN : Number(rps);
      const val = (Number.isFinite(n) && n > 0) ? n : 2.0;
      return val.toFixed(2) + ' rps';
    },

    formatCookieAssignedShards(item) {
      if (!item || item.is_enabled === false) return 'Disabled (0 active workers)';
      if (item.cookie_health === 'expired' || item.cookie_health === 'decrypt_failed') return 'Excluded (0 active workers)';
      if (item.is_cooling_down) return 'Cooling down (0 active workers)';
      const active = this.cookiePoolActiveEligible();
      const idx = active.findIndex((c) => Number(c.id) === Number(item.id));
      if (idx === -1 || active.length === 0) return '0 active workers';
      const fallbackCap = active.length === 1 ? ${DEFAULT_SINGLE_COOKIE_AUTO_CAP} : Math.min(${MANUAL_SHARDS_PER_COOKIE_MAX}, active.length * ${DEFAULT_MULTI_COOKIE_AUTO_PER_COOKIE});
      const totalActive = typeof this.poolEffectiveAuthShards === 'function' ? this.poolEffectiveAuthShards() : fallbackCap;
      if (totalActive <= 0) return '0 active workers';
      let cnt = 0;
      for (let i = 0; i < totalActive; i++) { if (i % active.length === idx) cnt++; }
      return cnt + ' active worker' + (cnt === 1 ? '' : 's');
    },

    formatCookieCooldown(item) {
      if (!item || !item.is_cooling_down) return '';
      const sec = Number(item.cooldown_remaining_sec || 0);
      const until = this.formatZoneACooldownUntil(item.auth_cooldown_until);
      return sec > 0 ? ('Cooldown ' + sec + 's (until ' + until + ')') : ('Cooldown until ' + until);
    },

    _poolMinTargetRps() {
      const active = this.cookiePoolActiveEligible();
      if (active.length === 0) return 2.0;
      let minRps = Infinity;
      for (const c of active) {
        const r = Number(c?.aimd_target_rps);
        if (Number.isFinite(r) && r > 0 && r < minRps) minRps = r;
      }
      return Number.isFinite(minRps) ? minRps : 2.0;
    },

    cookiePoolShardPreview() {
      const active = this.cookiePoolActiveEligible();
      const k = active.length;
      const totalActive = k > 0 ? this.poolEffectiveAuthShards() : 0;
      const out = [];
      for (let i = 0; i < MANUAL_SHARDS_PER_COOKIE_MAX; i++) {
        if (k === 0) {
          out.push({ shard: i, active: false, capped: false, shortLabel: 'Guest', title: 'Worker ' + i + ': Guest Zero-Cookie Mode' });
          continue;
        }
        if (i >= totalActive) {
          out.push({ shard: i, active: false, capped: false, shortLabel: 'Steal', title: 'Worker ' + i + ': Free for sibling workspace stealing / Guest lane' });
          continue;
        }
        const ck = active[i % k];
        const lbl = String(ck.label || ('#' + ck.id)).trim();
        out.push({ shard: i, active: true, capped: false, shortLabel: lbl.slice(0, 8), title: 'Worker ' + i + ' -> ' + lbl + ' (#' + ck.id + ') [active Zone-A worker]' });
      }
      return out;
    },

    poolShardSplitSummary() {
      const active = this.cookiePoolActiveEligible();
      const k = (Array.isArray(this.cookiePool) && this.cookiePool.length > 0)
        ? active.length
        : Math.max(0, Number(this.poolSummary?.healthy_count || 0));
      const cooling = Math.max(0, Number(this.poolSummary?.cooling_count || 0));
      if (k === 0) {
        return cooling > 0
          ? ('0 healthy cookies (' + cooling + ' cooling) — all 20 workers run in Guest Zero-Cookie mode until cooldown clears.')
          : '0 healthy cookies — all 20 workers run in Guest Zero-Cookie mode.';
      }
      const perCookie = this._effectiveShardCapForPreview();
      const effectiveTotal = Math.min(MANUAL_SHARDS_PER_COOKIE_MAX, k * perCookie);
      const modeTxt = this.isShardCapAutoAdaptive
        ? ('Auto Adaptive · ' + perCookie + '/cookie')
        : ('Manual Override · ' + perCookie + '/cookie');
      const coolSuffix = cooling > 0 ? (' · ' + cooling + ' cooling excluded') : '';
      return effectiveTotal + '/20 active Zone-A workers across ' + k + ' healthy cookie' + (k === 1 ? '' : 's') + ' (' + modeTxt + coolSuffix + ').';
    }`;
}
