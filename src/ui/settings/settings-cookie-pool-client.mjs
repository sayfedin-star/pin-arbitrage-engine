/**
 * src/ui/settings/settings-cookie-pool-client.mjs
 *
 * Alpine.js client controller mixin for the Multi-Cookie Pool Vault Manager (`/settings`),
 * injected into `window.settingsApp()` via `src/ui/settings/settings-cookie-pool.mjs`.
 */

import { getSettingsCookiePoolHelperMembersJs } from './settings-cookie-pool-helpers.mjs';

export function getSettingsCookiePoolClientMembersJs() {
  return `
    cookiePool: [],
    isLoadingCookiePool: false,
    _cookiePoolReqSeq: 0,
    _cookiePoolInFlight: 0,
    cookieLabelInput: '',
    editingCookieId: null,
    editingCookieLabel: '',
    testingCookieId: null,
    mutatingCookieId: null,
    _cookieProbePollIntervalMs: 2500,
    _cookieProbeMaxPolls: 24,
    _cookieProbePollTimer: null,
    _cookieProbePollWake: null,
    _cookieProbePollToken: 0,
    _cookieProbeDestroyed: false,
    savedShardCap: null,
    shardCapInput: null,
    isSavingShardCap: false,
    shardCapError: '',
    poolSummary: {
      pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0,
      auto_adaptive_shards: true, effective_shards_per_cookie: 20, anti_ban_warning: false
    },

    _applyPoolSummary(data) {
      if (!data || typeof data !== 'object') return;
      const cur = this.poolSummary || {};
      if (data.pool_size !== undefined || data.healthy_count !== undefined || data.auto_adaptive_shards !== undefined || data.effective_shards_per_cookie !== undefined || data.anti_ban_warning !== undefined) {
        this.poolSummary = {
          pool_size: data.pool_size !== undefined ? Number(data.pool_size || 0) : Number(cur.pool_size || 0),
          enabled_count: data.enabled_count !== undefined ? Number(data.enabled_count || 0) : (data.pool_size !== undefined ? Number(data.pool_size || 0) : Number(cur.enabled_count || 0)),
          healthy_count: data.healthy_count !== undefined ? Number(data.healthy_count || 0) : Number(cur.healthy_count || 0),
          cooling_count: data.cooling_count !== undefined ? Number(data.cooling_count || 0) : Number(cur.cooling_count || 0),
          expired_count: data.expired_count !== undefined ? Number(data.expired_count || 0) : Number(cur.expired_count || 0),
          auto_adaptive_shards: typeof data.auto_adaptive_shards === 'boolean' ? data.auto_adaptive_shards : Boolean(cur.auto_adaptive_shards ?? true),
          effective_shards_per_cookie: Number.isInteger(Number(data.effective_shards_per_cookie)) && Number(data.effective_shards_per_cookie) >= 1
            ? Number(data.effective_shards_per_cookie) : Number(cur.effective_shards_per_cookie || MANUAL_SHARDS_PER_COOKIE_MAX),
          anti_ban_warning: typeof data.anti_ban_warning === 'boolean' ? data.anti_ban_warning : Boolean(cur.anti_ban_warning)
        };
      }
    },

${getSettingsCookiePoolHelperMembersJs()},

    _parseShardCapInput(rawOverride = undefined) {
      const raw = rawOverride !== undefined ? rawOverride : this.shardCapInput;
      if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return { ok: true, value: null, isAuto: true };
      return parseStrictSettingInt(raw, MANUAL_SHARDS_PER_COOKIE_MIN, MANUAL_SHARDS_PER_COOKIE_MAX, 'Max Concurrent Shards / Cookie');
    },

    get isShardCapAutoAdaptive() { const p = this._parseShardCapInput(); return p.ok && p.value === null; },
    get isShardCapDirty() { const p = this._parseShardCapInput(); return !p.ok || p.value !== (this.savedShardCap === null ? null : Number(this.savedShardCap)); },
    get isShardCapAntiBanWarning() {
      const p = this._parseShardCapInput();
      if (p.ok) return p.value !== null && p.value > ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE;
      return Boolean(this.poolSummary?.anti_ban_warning === true || (this.savedShardCap !== null && Number(this.savedShardCap) > ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE));
    },

    isShardCapChipActive(cap) {
      const p = this._parseShardCapInput();
      return p.ok && (cap === null ? p.value === null : p.value === cap);
    },

    _effectiveShardCapForPreview() {
      const active = this.cookiePoolActiveEligible();
      const k = (Array.isArray(this.cookiePool) && this.cookiePool.length > 0) ? active.length : Math.max(0, Number(this.poolSummary?.healthy_count || 0));
      const p = this._parseShardCapInput();
      const savedParsed = this._parseShardCapInput(this.savedShardCap);
      const resolvedManual = p.ok ? p.value : (savedParsed.ok ? savedParsed.value : AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
      if (resolvedManual !== null) return resolvedManual;
      const poolEff = Number(this.poolSummary?.effective_shards_per_cookie);
      if (this.savedShardCap === null && this.poolSummary?.auto_adaptive_shards === true && Number.isInteger(poolEff) && poolEff >= 1 && k > 0 && k === Number(this.poolSummary?.healthy_count || 0)) return poolEff;
      return computeAutoAdaptiveShardsPerCookieClient(k, 0, this._poolMinTargetRps());
    },

    applyShardCap(cap) {
      const nextVal = cap === null ? null : cap;
      this.shardCapInput = nextVal;
      this.shardCapError = '';
      if (nextVal === (this.savedShardCap === null ? null : Number(this.savedShardCap))) return Promise.resolve();
      return this.saveShardCap(nextVal);
    },

    async saveShardCap(overrideVal = undefined) {
      if (this.isSavingShardCap) return;
      const parsed = this._parseShardCapInput(overrideVal);
      if (!parsed.ok) { this.shardCapError = parsed.error; this.notify(parsed.error, 'error'); return; }
      this.isSavingShardCap = true;
      this.shardCapError = '';
      try {
        const res = await reqJson('/api/workspaces/settings', { method: 'PATCH', json: { auth_max_concurrent_shards_per_cookie: parsed.value } });
        if (!res.ok) throw new Error(res.error || 'Failed to save shard cap');
        this._cookiePoolReqSeq += 1;
        invalidateBoot('workspace_settings');
        const hasRespVal = Boolean(res.data?.settings && Object.prototype.hasOwnProperty.call(res.data.settings, 'auth_max_concurrent_shards_per_cookie'));
        const savedVal = this._parseShardCapInput(hasRespVal ? res.data.settings.auth_max_concurrent_shards_per_cookie : parsed.value);
        const nextCap = savedVal.ok ? savedVal.value : parsed.value;
        this.savedShardCap = nextCap;
        this.shardCapInput = nextCap;
        this._applyZoneAGuard(res.data?.zone_a_guard);
        this._applyPoolSummary(res.data?.cookie_status);
        this.notify(nextCap === null ? 'Auto Adaptive shard concurrency enabled' : ('Manual shard override (' + nextCap + '/cookie) saved'), 'success');
      } catch (err) {
        this.shardCapError = err.message || 'Could not save shard cap';
        this.notify(this.shardCapError, 'error');
      } finally {
        this.isSavingShardCap = false;
      }
    },

    cookiePoolActiveEligible() {
      return (Array.isArray(this.cookiePool) ? this.cookiePool : [])
        .filter((c) => c && c.is_enabled !== false && c.cookie_health !== 'expired' && c.cookie_health !== 'decrypt_failed' && !c.is_cooling_down)
        .slice().sort((a, b) => Number(a.id) - Number(b.id));
    },

    poolEffectiveAuthShards() {
      const active = this.cookiePoolActiveEligible();
      const k = (Array.isArray(this.cookiePool) && this.cookiePool.length > 0) ? active.length : Math.max(0, Number(this.poolSummary?.healthy_count || 0));
      if (k === 0) return 0;
      return Math.max(1, Math.min(MANUAL_SHARDS_PER_COOKIE_MAX, k * this._effectiveShardCapForPreview()));
    },

    async loadCookiePool() {
      const reqSeq = ++this._cookiePoolReqSeq;
      this._cookiePoolInFlight += 1;
      this.isLoadingCookiePool = true;
      try {
        const res = await reqJson('/api/workspaces/cookies');
        if (reqSeq !== this._cookiePoolReqSeq) return { ok: false, stale: true, reqSeq, hasZoneAGuard: false, hasShardCap: false };
        if (!res.ok) throw new Error(res.error || 'Failed to load cookie pool');
        this.cookiePool = Array.isArray(res.data?.cookies) ? res.data.cookies : [];
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'load');
        const hasCapKey = Boolean(res.data && Object.prototype.hasOwnProperty.call(res.data, 'auth_max_concurrent_shards_per_cookie'));
        const capFromPool = hasCapKey ? this._parseShardCapInput(res.data.auth_max_concurrent_shards_per_cookie) : { ok: false };
        if (capFromPool.ok) {
          const wasDirty = this.isShardCapDirty;
          this.savedShardCap = capFromPool.value;
          if (!wasDirty) this.shardCapInput = capFromPool.value;
        }
        return { ok: true, stale: false, reqSeq, hasZoneAGuard: Boolean(res.data?.zone_a_guard && typeof res.data.zone_a_guard === 'object'), hasShardCap: capFromPool.ok };
      } catch (err) {
        if (reqSeq !== this._cookiePoolReqSeq) return { ok: false, stale: true, reqSeq, hasZoneAGuard: false, hasShardCap: false };
        this.cookieError = err.message || 'Failed to load workspace cookie pool';
        return { ok: false, stale: false, reqSeq, hasZoneAGuard: false, hasShardCap: false };
      } finally {
        this._cookiePoolInFlight = Math.max(0, this._cookiePoolInFlight - 1);
        this.isLoadingCookiePool = this._cookiePoolInFlight > 0;
      }
    },

    async saveZoneACookie() {
      if (this.isSavingCookie) return;
      const raw = String(this.cookieInput || '').trim();
      if (raw.length <= 10) { this.notify('Paste a valid Pinterest session cookie string (> 10 chars)', 'warning'); return; }
      this.isSavingCookie = true;
      try {
        const label = String(this.cookieLabelInput || '').trim();
        const res = await reqJson('/api/workspaces/cookies', { method: 'POST', json: { cookie: raw, ...(label ? { label } : {}) } });
        if (!res.ok) throw new Error(res.error || 'Failed to add session cookie');
        this._cookiePoolReqSeq += 1;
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

    _cancelCookieProbePolling(markDestroyed = false) {
      if (markDestroyed) this._cookieProbeDestroyed = true;
      this._cookieProbePollToken += 1;
      if (this._cookieProbePollTimer !== null) { clearTimeout(this._cookieProbePollTimer); this._cookieProbePollTimer = null; }
      if (typeof this._cookieProbePollWake === 'function') {
        const wake = this._cookieProbePollWake;
        this._cookieProbePollWake = null;
        wake();
      }
    },

    destroy() { this._cancelCookieProbePolling(true); },

    _waitCookieProbePoll(token) {
      const ms = Math.max(0, Number(this._cookieProbePollIntervalMs ?? 2500) || 0);
      return new Promise((resolve) => {
        if (this._cookieProbeDestroyed || token !== this._cookieProbePollToken) { resolve(false); return; }
        const done = () => {
          this._cookieProbePollTimer = null;
          this._cookieProbePollWake = null;
          resolve(!this._cookieProbeDestroyed && token === this._cookieProbePollToken);
        };
        this._cookieProbePollWake = done;
        this._cookieProbePollTimer = setTimeout(done, ms);
      });
    },

    _snapshotCookieProbeBaseline() {
      const rows = new Map();
      for (const c of (Array.isArray(this.cookiePool) ? this.cookiePool : [])) {
        if (c && c.id) rows.set(Number(c.id), { health: c.cookie_health || '', checkedAt: c.cookie_checked_at || null, lastError: c.cookie_last_error || null });
      }
      return rows;
    },

    _isCookieRowProbeSettled(row, reqMs, prevMap) {
      if (!row) return true;
      const checkedMs = row.cookie_checked_at ? Date.parse(String(row.cookie_checked_at)) : NaN;
      if (Number.isFinite(checkedMs) && Number.isFinite(reqMs) && checkedMs > reqMs) return true;
      const prev = prevMap.get(Number(row.id));
      if (!prev) return false;
      return (row.cookie_health || '') !== prev.health || Boolean(row.cookie_checked_at && row.cookie_checked_at !== prev.checkedAt) || (row.cookie_last_error || null) !== prev.lastError;
    },

    async _pollQueuedCookieProbe({ targetCookieId = null, probeRequestedAt = null, prevMap }) {
      this._cancelCookieProbePolling(false);
      const token = this._cookieProbePollToken;
      const reqMs = Date.parse(String(probeRequestedAt || '')) || Date.now();
      const maxPolls = Math.max(1, Math.min(120, Math.floor(Number(this._cookieProbeMaxPolls ?? 24) || 24)));
      this.notify(targetCookieId ? ('Cookie #' + targetCookieId + ' probe queued on Fleet runner...') : 'Cookie pool probe queued on Fleet runner...', 'info');
      for (let i = 0; i < maxPolls; i++) {
        if (!(await this._waitCookieProbePoll(token))) return { aborted: true, completed: false };
        invalidateBoot('workspace_settings');
        const loadRes = await this.loadCookiePool();
        if (this._cookieProbeDestroyed || token !== this._cookieProbePollToken) return { aborted: true, completed: false };
        if (!loadRes.ok) continue;
        const pool = Array.isArray(this.cookiePool) ? this.cookiePool : [];
        if (targetCookieId !== null) {
          const row = pool.find((c) => Number(c.id) === Number(targetCookieId));
          if (this._isCookieRowProbeSettled(row, reqMs, prevMap)) return { aborted: false, completed: true, row: row || null };
        } else {
          const enabled = pool.filter((c) => c && c.is_enabled !== false);
          if (enabled.length === 0 || enabled.every((c) => this._isCookieRowProbeSettled(c, reqMs, prevMap))) return { aborted: false, completed: true, enabled };
        }
      }
      return { aborted: false, completed: false };
    },

    async testZoneACookie() {
      if (this.isTestingCookie || this.isSavingCookie) return;
      this.isTestingCookie = true;
      const prevMap = this._snapshotCookieProbeBaseline();
      try {
        const res = await reqJson('/api/workspaces/cookies/test', { method: 'POST', json: { test_all: true } });
        if (!res.ok) throw new Error(res.error || ('Cookie probe failed (HTTP ' + res.status + ')'));
        this._cookiePoolReqSeq += 1;
        invalidateBoot('workspace_settings');
        const probeData = res.data || {};
        this._applyPoolSummary(probeData);
        if (res.status === 202 || probeData.queued === true) {
          const poll = await this._pollQueuedCookieProbe({ targetCookieId: null, probeRequestedAt: probeData.probe_requested_at, prevMap });
          if (poll.aborted) return;
          if (!poll.completed) { this.notify('Cookie probe is still running on Fleet runner. Refresh Pool shortly.', 'info'); return; }
          const enabled = Array.isArray(poll.enabled) ? poll.enabled : [];
          if (this.cookieHealth === 'decrypt_failed') this.notify('Cookie decryption failed. Check encryption key or re-save cookie.', 'error');
          else if (enabled.length === 0) this.notify('No enabled cookies in pool', 'info');
          else if (enabled.every((c) => c.cookie_health === 'valid')) this.notify('Enabled pool cookies verified live with Pinterest', 'success');
          else if (enabled.some((c) => c.cookie_health === 'valid')) this.notify('Some pool cookies verified active, but one or more failed probe/decryption', 'warning');
          else this.notify('Cookie probe reported expired/rejected session(s)', 'error');
          return;
        }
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
      const prevMap = this._snapshotCookieProbeBaseline();
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(cookieId) + '/test', { method: 'POST' });
        if (!res.ok) throw new Error(res.error || 'Cookie probe failed');
        this._cookiePoolReqSeq += 1;
        invalidateBoot('workspace_settings');
        const probeData = res.data || {};
        this._applyPoolSummary(probeData);
        if (res.status === 202 || probeData.queued === true) {
          const poll = await this._pollQueuedCookieProbe({ targetCookieId: Number(cookieId), probeRequestedAt: probeData.probe_requested_at, prevMap });
          if (poll.aborted) return;
          if (!poll.completed) { this.notify('Cookie #' + cookieId + ' probe still running on Fleet runner. Refresh Pool shortly.', 'info'); return; }
          const valid = poll.row?.cookie_health === 'valid';
          this.notify(valid ? ('Cookie #' + cookieId + ' verified active') : ('Cookie #' + cookieId + ' rejected or inconclusive'), valid ? 'success' : 'error');
          return;
        }
        this._applyCookiePayload(probeData, 'test');
        await this.loadCookiePool();
        this.notify(probeData.is_valid ? ('Cookie #' + cookieId + ' verified active') : ('Cookie #' + cookieId + ' rejected or inconclusive'), probeData.is_valid ? 'success' : 'error');
      } catch (err) {
        this.notify(err.message || 'Cookie probe failed', 'error');
      } finally {
        this.testingCookieId = null;
      }
    },

    startEditCookieLabel(item) { if (!item || !item.id) return; this.editingCookieId = item.id; this.editingCookieLabel = String(item.label || ''); },
    cancelEditCookieLabel() { this.editingCookieId = null; this.editingCookieLabel = ''; },

    async saveCookieLabel(cookieId) {
      if (!cookieId || this.mutatingCookieId) return;
      this.mutatingCookieId = cookieId;
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(cookieId), { method: 'PATCH', json: { label: String(this.editingCookieLabel || '').trim() } });
        if (!res.ok) throw new Error(res.error || 'Failed to update cookie label');
        this._cookiePoolReqSeq += 1;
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
        this._cookiePoolReqSeq += 1;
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
        title: 'Delete Pool Cookie', message: 'Remove "' + (item.label || ('Cookie #' + item.id)) + '" from this workspace cookie pool?',
        confirmLabel: 'Delete Cookie', cancelLabel: 'Cancel', destructive: true
      });
      if (!confirmed) return;
      this.mutatingCookieId = item.id;
      try {
        const res = await reqJson('/api/workspaces/cookies/' + encodeURIComponent(item.id), { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to delete cookie');
        this._cookiePoolReqSeq += 1;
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
        title: 'Clear All Pool Cookies', message: 'Delete ALL stored Pinterest session cookies in this workspace pool? Authenticated surfaces will fall back to guest mode.',
        confirmLabel: 'Clear All', cancelLabel: 'Cancel', destructive: true
      });
      if (!confirmed) return;
      this.isSavingCookie = true;
      try {
        const res = await reqJson('/api/workspaces/cookies', { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to clear cookie pool');
        this._cookiePoolReqSeq += 1;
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
