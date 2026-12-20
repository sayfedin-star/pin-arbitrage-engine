/**
 * src/ui/settings/settings-cookie-pool-client.mjs
 *
 * Alpine.js client controller mixin for the Multi-Cookie Pool Vault Manager (`/settings`),
 * injected into `window.settingsApp()` via `src/ui/settings/settings-cookie-pool.mjs`.
 */

export function getSettingsCookiePoolClientMembersJs() {
  return `
    cookiePool: [],
    isLoadingCookiePool: false,
    cookieLabelInput: '',
    editingCookieId: null,
    editingCookieLabel: '',
    testingCookieId: null,
    mutatingCookieId: null,
    poolSummary: { pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0 },

    _applyPoolSummary(data) {
      if (!data || typeof data !== 'object') return;
      if (data.pool_size !== undefined || data.healthy_count !== undefined) {
        this.poolSummary = {
          pool_size: Number(data.pool_size || 0),
          enabled_count: Number(data.enabled_count ?? data.pool_size ?? 0),
          healthy_count: Number(data.healthy_count || 0),
          cooling_count: Number(data.cooling_count || 0),
          expired_count: Number(data.expired_count || 0)
        };
      }
    },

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

    cookiePoolActiveEligible() {
      return (Array.isArray(this.cookiePool) ? this.cookiePool : [])
        .filter((c) => c && c.is_enabled !== false && c.cookie_health !== 'expired' && c.cookie_health !== 'decrypt_failed')
        .slice()
        .sort((a, b) => Number(a.id) - Number(b.id));
    },

    poolEffectiveAuthShards() {
      const k = this.cookiePoolActiveEligible().length;
      if (k === 0) return 0;
      const cap = Math.max(0, Math.min(20, Math.round(Number(this.form?.auth_max_concurrent_shards_per_cookie ?? 4))));
      return cap === 0 ? 20 : Math.min(20, k * cap);
    },

    cookiePoolShardPreview() {
      const active = this.cookiePoolActiveEligible();
      const k = active.length;
      const cap = Math.max(0, Math.min(20, Math.round(Number(this.form?.auth_max_concurrent_shards_per_cookie ?? 4))));
      const perCookieAssigned = {};
      const out = [];
      for (let i = 0; i < 20; i++) {
        if (k === 0) {
          out.push({ shard: i, active: false, capped: false, shortLabel: 'Guest', title: 'Shard ' + i + ': Guest Zero-Cookie Mode' });
          continue;
        }
        const ck = active[i % k];
        const prev = perCookieAssigned[ck.id] || 0;
        perCookieAssigned[ck.id] = prev + 1;
        const isCapped = cap > 0 && prev >= cap;
        const lbl = String(ck.label || ('#' + ck.id)).trim();
        out.push({
          shard: i,
          active: true,
          capped: isCapped,
          shortLabel: lbl.slice(0, 8),
          title: 'Shard ' + i + ' -> ' + lbl + ' (#' + ck.id + ')' + (isCapped ? ' [over per-cookie cap]' : '')
        });
      }
      return out;
    },

    poolShardSplitSummary() {
      const k = this.cookiePoolActiveEligible().length;
      if (k === 0) return '0 active cookies — all 20 shards run in Guest Zero-Cookie mode.';
      const cap = Math.max(0, Math.min(20, Math.round(Number(this.form?.auth_max_concurrent_shards_per_cookie ?? 4))));
      const basePer = Math.floor(20 / k);
      const maxPer = Math.ceil(20 / k);
      const splitTxt = basePer === maxPer ? (basePer + ' shards/cookie') : (basePer + '–' + maxPer + ' shards/cookie');
      const capTxt = cap === 0 ? 'unlimited concurrency (20/20)' : ('cap ' + Math.min(20, k * cap) + '/20 concurrent (' + cap + '/cookie)');
      return '20 shards split across ' + k + ' active cookie' + (k === 1 ? '' : 's') + ' (' + splitTxt + ' · ' + capTxt + ').';
    },

    formatCookieAssignedShards(item) {
      if (!item || item.is_enabled === false) return 'Disabled (0 shards)';
      if (item.cookie_health === 'expired' || item.cookie_health === 'decrypt_failed') return 'Excluded (0 shards)';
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
    },

    async loadCookiePool() {
      this.isLoadingCookiePool = true;
      try {
        const res = await reqJson('/api/workspaces/cookies');
        if (!res.ok) throw new Error(res.error || 'Failed to load cookie pool');
        this.cookiePool = Array.isArray(res.data?.cookies) ? res.data.cookies : [];
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'load');
      } catch (err) {
        this.cookieError = err.message || 'Failed to load workspace cookie pool';
      } finally {
        this.isLoadingCookiePool = false;
      }
    },

    async saveZoneACookie() {
      if (this.isSavingCookie) return;
      const raw = String(this.cookieInput || '').trim();
      if (raw.length <= 10) {
        this.notify('Paste a valid Pinterest session cookie string (> 10 chars)', 'warning');
        return;
      }
      this.isSavingCookie = true;
      try {
        const label = String(this.cookieLabelInput || '').trim();
        const res = await reqJson('/api/workspaces/cookies', { method: 'POST', json: { cookie: raw, ...(label ? { label } : {}) } });
        if (!res.ok) throw new Error(res.error || 'Failed to add session cookie');
        invalidateBoot('workspace_settings');
        this.cookieInput = '';
        this.cookieLabelInput = '';
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'save');
        await this.loadCookiePool();
        this.notify('Session cookie encrypted and added to pool. Click Test to verify live.', 'success');
      } catch (err) {
        this.notify(err.message || 'Cookie save failed', 'error');
      } finally {
        this.isSavingCookie = false;
      }
    },

    async testZoneACookie() {
      if (this.isTestingCookie || this.isSavingCookie) return;
      this.isTestingCookie = true;
      try {
        const res = await reqJson('/api/workspaces/cookie/test', { method: 'POST', json: { test_all: true } });
        if (!res.ok) throw new Error(res.error || ('Cookie probe failed (HTTP ' + res.status + ')'));
        invalidateBoot('workspace_settings');
        const probeData = res.data || {};
        this._applyPoolSummary(probeData);
        const nextHealth = this._applyCookiePayload(probeData, 'test');
        await this.loadCookiePool();
        const probeResults = Array.isArray(probeData.results) ? probeData.results : null;
        const isMisconfigured = probeData.misconfigured === true || nextHealth === 'decrypt_failed';
        const probeValid = probeData.is_valid === true;
        const anyFailedResult = Boolean(probeResults && probeResults.some((r) => r && !r.is_valid));
        if (isMisconfigured) this.notify('Cookie decryption failed. Check encryption key or re-save cookie.', 'error');
        else if (nextHealth === 'missing' || (probeResults && probeResults.length === 0 && !probeValid)) this.notify('No enabled cookies in pool', 'info');
        else if (!probeValid) this.notify('Cookie probe reported expired/rejected session(s)', 'error');
        else if (anyFailedResult) this.notify('Some pool cookies verified active, but one or more failed probe/decryption', 'warning');
        else this.notify('Enabled pool cookies verified live with Pinterest', 'success');
      } catch (err) {
        this.cookieLastError = err.message || 'Cookie probe failed';
        this.notify(this.cookieLastError, 'error');
      } finally {
        this.isTestingCookie = false;
      }
    },

    async testPoolCookie(cookieId) {
      if (!cookieId || this.testingCookieId || this.isTestingCookie) return;
      this.testingCookieId = cookieId;
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(cookieId) + '/test', { method: 'POST' });
        if (!res.ok) throw new Error(res.error || 'Cookie probe failed');
        invalidateBoot('workspace_settings');
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'test');
        await this.loadCookiePool();
        this.notify(res.data?.is_valid ? ('Cookie #' + cookieId + ' verified active') : ('Cookie #' + cookieId + ' rejected or inconclusive'), res.data?.is_valid ? 'success' : 'error');
      } catch (err) {
        this.notify(err.message || 'Cookie probe failed', 'error');
      } finally {
        this.testingCookieId = null;
      }
    },

    startEditCookieLabel(item) {
      if (!item || !item.id) return;
      this.editingCookieId = item.id;
      this.editingCookieLabel = String(item.label || '');
    },

    cancelEditCookieLabel() {
      this.editingCookieId = null;
      this.editingCookieLabel = '';
    },

    async saveCookieLabel(cookieId) {
      if (!cookieId || this.mutatingCookieId) return;
      this.mutatingCookieId = cookieId;
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(cookieId), { method: 'PATCH', json: { label: String(this.editingCookieLabel || '').trim() } });
        if (!res.ok) throw new Error(res.error || 'Failed to update cookie label');
        this.editingCookieId = null;
        this.editingCookieLabel = '';
        await this.loadCookiePool();
        this.notify('Cookie label updated', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not update label', 'error');
      } finally {
        this.mutatingCookieId = null;
      }
    },

    async toggleCookieEnabled(item) {
      if (!item || !item.id || this.mutatingCookieId) return;
      this.mutatingCookieId = item.id;
      try {
        const nextEnabled = !item.is_enabled;
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(item.id), { method: 'PATCH', json: { is_enabled: nextEnabled } });
        if (!res.ok) throw new Error(res.error || 'Failed to toggle cookie');
        invalidateBoot('workspace_settings');
        this._applyPoolSummary(res.data);
        await this.loadCookiePool();
        this.notify(nextEnabled ? 'Cookie enabled in pool' : 'Cookie disabled in pool', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not update cookie', 'error');
      } finally {
        this.mutatingCookieId = null;
      }
    },

    async deletePoolCookie(item) {
      if (!item || !item.id || this.mutatingCookieId) return;
      const confirmed = await this.confirmAction({
        title: 'Delete Pool Cookie',
        message: 'Remove "' + (item.label || ('Cookie #' + item.id)) + '" from this workspace cookie pool?',
        confirmLabel: 'Delete Cookie',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.mutatingCookieId = item.id;
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(item.id), { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to delete cookie');
        invalidateBoot('workspace_settings');
        this._applyPoolSummary(res.data);
        await this.loadCookiePool();
        this.notify('Cookie removed from pool', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not delete cookie', 'error');
      } finally {
        this.mutatingCookieId = null;
      }
    },

    async clearZoneACookie() {
      if (this.isSavingCookie || this.isTestingCookie) return;
      const confirmed = await this.confirmAction({
        title: 'Clear All Pool Cookies',
        message: 'Delete ALL stored Pinterest session cookies in this workspace pool? Authenticated surfaces will fall back to guest mode.',
        confirmLabel: 'Clear All',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isSavingCookie = true;
      try {
        const res = await reqJson('/api/workspaces/cookie', { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to clear cookie pool');
        invalidateBoot('workspace_settings');
        this.cookieInput = '';
        this.cookieLabelInput = '';
        this.cookiePool = [];
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'load');
        this.notify('Workspace cookie pool cleared', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not clear cookie pool', 'error');
      } finally {
        this.isSavingCookie = false;
      }
    }
  `;
}
