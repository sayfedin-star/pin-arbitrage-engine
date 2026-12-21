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
    _cookiePoolReqSeq: 0,
    _cookiePoolInFlight: 0,
    cookieLabelInput: '',
    editingCookieId: null,
    editingCookieLabel: '',
    testingCookieId: null,
    mutatingCookieId: null,
    savedShardCap: 4,
    shardCapInput: 4,
    isSavingShardCap: false,
    shardCapError: '',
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

    _parseShardCapInput(rawOverride = undefined) {
      const raw = rawOverride !== undefined ? rawOverride : this.shardCapInput;
      return parseStrictSettingInt(raw, 0, 20, 'Max Concurrent Shards / Cookie');
    },

    get isShardCapDirty() {
      const p = this._parseShardCapInput();
      return !p.ok || p.value !== Number(this.savedShardCap);
    },

    isShardCapChipActive(cap) {
      const p = this._parseShardCapInput();
      return p.ok && p.value === cap;
    },

    _effectiveShardCapForPreview() {
      const p = this._parseShardCapInput();
      if (p.ok) return p.value;
      const saved = parseStrictSettingInt(this.savedShardCap, 0, 20, 'Max Concurrent Shards / Cookie');
      return saved.ok ? saved.value : 4;
    },

    applyShardCap(cap) {
      this.shardCapInput = cap;
      this.shardCapError = '';
      if (Number(cap) === Number(this.savedShardCap)) return Promise.resolve();
      return this.saveShardCap(cap);
    },

    async saveShardCap(overrideVal = undefined) {
      if (this.isSavingShardCap) return;
      const parsed = this._parseShardCapInput(overrideVal);
      if (!parsed.ok) {
        this.shardCapError = parsed.error;
        this.notify(parsed.error, 'error');
        return;
      }
      this.isSavingShardCap = true;
      this.shardCapError = '';
      try {
        const res = await reqJson('/api/workspaces/settings', {
          method: 'PATCH',
          json: { auth_max_concurrent_shards_per_cookie: parsed.value }
        });
        if (!res.ok) throw new Error(res.error || 'Failed to save shard cap');
        this._cookiePoolReqSeq += 1;
        invalidateBoot('workspace_settings');
        const savedVal = parseStrictSettingInt(res.data?.settings?.auth_max_concurrent_shards_per_cookie, 0, 20, 'Max Concurrent Shards / Cookie');
        const nextCap = savedVal.ok ? savedVal.value : parsed.value;
        this.savedShardCap = nextCap;
        this.shardCapInput = nextCap;
        this._applyZoneAGuard(res.data?.zone_a_guard);
        this._applyPoolSummary(res.data?.cookie_status);
        this.notify('Max concurrent shards per cookie saved', 'success');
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
        .slice()
        .sort((a, b) => Number(a.id) - Number(b.id));
    },

    poolEffectiveAuthShards() {
      const active = this.cookiePoolActiveEligible();
      const k = (Array.isArray(this.cookiePool) && this.cookiePool.length > 0)
        ? active.length
        : Math.max(0, Number(this.poolSummary?.healthy_count || 0));
      if (k === 0) return 0;
      const cap = this._effectiveShardCapForPreview();
      return cap === 0 ? 20 : Math.min(20, k * cap);
    },

    cookiePoolShardPreview() {
      const active = this.cookiePoolActiveEligible();
      const k = active.length;
      const cap = this._effectiveShardCapForPreview();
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
      const active = this.cookiePoolActiveEligible();
      const k = (Array.isArray(this.cookiePool) && this.cookiePool.length > 0)
        ? active.length
        : Math.max(0, Number(this.poolSummary?.healthy_count || 0));
      const cooling = Math.max(0, Number(this.poolSummary?.cooling_count || 0));
      if (k === 0) {
        return cooling > 0
          ? ('0 healthy cookies (' + cooling + ' cooling) — all 20 shards run in Guest Zero-Cookie mode until cooldown clears.')
          : '0 healthy cookies — all 20 shards run in Guest Zero-Cookie mode.';
      }
      const cap = this._effectiveShardCapForPreview();
      const basePer = Math.floor(20 / k);
      const maxPer = Math.ceil(20 / k);
      const splitTxt = basePer === maxPer ? (basePer + ' shards/cookie') : (basePer + '–' + maxPer + ' shards/cookie');
      const capTxt = cap === 0 ? 'unlimited concurrency (20/20)' : ('cap ' + Math.min(20, k * cap) + '/20 concurrent (' + cap + '/cookie)');
      const coolSuffix = cooling > 0 ? (' · ' + cooling + ' cooling excluded') : '';
      return '20 shards split across ' + k + ' healthy cookie' + (k === 1 ? '' : 's') + ' (' + splitTxt + ' · ' + capTxt + coolSuffix + ').';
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
    },

    async loadCookiePool() {
      const reqSeq = ++this._cookiePoolReqSeq;
      this._cookiePoolInFlight += 1;
      this.isLoadingCookiePool = true;
      try {
        const res = await reqJson('/api/workspaces/cookies');
        if (reqSeq !== this._cookiePoolReqSeq) {
          return { ok: false, stale: true, reqSeq, hasZoneAGuard: false, hasShardCap: false };
        }
        if (!res.ok) throw new Error(res.error || 'Failed to load cookie pool');
        this.cookiePool = Array.isArray(res.data?.cookies) ? res.data.cookies : [];
        this._applyPoolSummary(res.data);
        this._applyCookiePayload(res.data, 'load');
        const capFromPool = parseStrictSettingInt(res.data?.auth_max_concurrent_shards_per_cookie, 0, 20, 'Max Concurrent Shards / Cookie');
        if (capFromPool.ok) {
          const wasDirty = this.isShardCapDirty;
          this.savedShardCap = capFromPool.value;
          if (!wasDirty) this.shardCapInput = capFromPool.value;
        }
        return { ok: true, stale: false, reqSeq, hasZoneAGuard: Boolean(res.data?.zone_a_guard && typeof res.data.zone_a_guard === 'object'), hasShardCap: capFromPool.ok };
      } catch (err) {
        if (reqSeq !== this._cookiePoolReqSeq) {
          return { ok: false, stale: true, reqSeq, hasZoneAGuard: false, hasShardCap: false };
        }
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
      if (raw.length <= 10) {
        this.notify('Paste a valid Pinterest session cookie string (> 10 chars)', 'warning');
        return;
      }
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

    async testZoneACookie() {
      if (this.isTestingCookie || this.isSavingCookie) return;
      this.isTestingCookie = true;
      try {
        const res = await reqJson('/api/workspaces/cookies/test', { method: 'POST', json: { test_all: true } });
        if (!res.ok) throw new Error(res.error || ('Cookie probe failed (HTTP ' + res.status + ')'));
        this._cookiePoolReqSeq += 1;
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
        this._cookiePoolReqSeq += 1;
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
        title: 'Clear All Pool Cookies',
        message: 'Delete ALL stored Pinterest session cookies in this workspace pool? Authenticated surfaces will fall back to guest mode.',
        confirmLabel: 'Clear All',
        cancelLabel: 'Cancel',
        destructive: true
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
