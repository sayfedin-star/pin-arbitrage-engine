/**
 * src/ui/settings/settings-storage-client.mjs
 *
 * Alpine.js client controller mixin for Storage Telemetry & Opt-In Retention (`/settings`),
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

export function getSettingsStorageClientMembersJs() {
  return `
    storageDisk: {
      available: false,
      mount_path: null,
      total_bytes: null,
      used_bytes: null,
      free_bytes: null,
      usage_pct: null,
      alert_level: 'unknown',
      thresholds: { warning_pct: 70, critical_pct: 85 },
      database_size_bytes: null,
      top_tables: [],
      promoted_ads: { capture_enabled: false, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 0 },
      collected_at: null
    },
    isLoadingStorage: false,
    storageError: '',
    retentionEnabled: false,
    savedRetentionEnabled: false,
    retentionDaysInput: 95,
    savedRetentionDays: 95,
    isSavingRetentionPolicy: false,
    retentionPolicyError: '',
    isPruningRetention: false,
    retentionPruneAction: '',
    retentionPruneResult: null,
    capturePromotedAds: false,
    savedCapturePromotedAds: false,
    isSavingCapturePromotedAds: false,
    capturePromotedError: '',
    isClearingPromotedAds: false,
    clearPromotedResult: null,

    formatBytes(bytes) {
      const n = Number(bytes);
      if (bytes === null || bytes === undefined || !Number.isFinite(n) || n < 0) return '—';
      if (n < 1024) return Math.round(n) + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let val = n / 1024;
      let idx = 0;
      while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx += 1;
      }
      return (val >= 100 ? val.toFixed(0) : val.toFixed(1)) + ' ' + units[idx];
    },

    formatDiskPct(pct) {
      const n = Number(pct);
      return (pct !== null && pct !== undefined && Number.isFinite(n)) ? (n.toFixed(1) + '%') : 'Unavailable';
    },

    diskWarningPct() {
      const n = Number(this.storageDisk?.thresholds?.warning_pct);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 70;
    },

    diskCriticalPct() {
      const n = Number(this.storageDisk?.thresholds?.critical_pct);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 85;
    },

    diskUsageBarPct() {
      const n = Number(this.storageDisk?.usage_pct);
      if (!this.storageDisk?.available || !Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(100, Math.round(n)));
    },

    diskUsageBarStyle() {
      const pct = this.diskUsageBarPct();
      const lvl = String(this.storageDisk?.alert_level || 'unknown');
      const color = lvl === 'critical' ? '#be123c' : (lvl === 'warning' ? '#d97706' : (lvl === 'ok' ? '#059669' : '#64748b'));
      return 'width:' + pct + '%;background-color:' + color;
    },

    diskAlertBadgeLabel() {
      const lvl = String(this.storageDisk?.alert_level || 'unknown');
      if (lvl === 'critical') return 'Critical · >= ' + this.diskCriticalPct() + '%';
      if (lvl === 'warning') return 'Warning · >= ' + this.diskWarningPct() + '%';
      if (lvl === 'ok') return 'Healthy · ' + this.formatDiskPct(this.storageDisk?.usage_pct);
      return this.isLoadingStorage ? 'Checking...' : 'Unavailable';
    },

    diskAlertBadgeClass() {
      const lvl = String(this.storageDisk?.alert_level || 'unknown');
      if (lvl === 'critical') return 'bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300';
      if (lvl === 'warning') return 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300';
      if (lvl === 'ok') return 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400';
      return 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400';
    },

    _parseRetentionDaysInput() {
      return parseStrictSettingInt(this.retentionDaysInput, 30, 3650, 'Retention Window');
    },

    isRetentionChipActive(days) {
      const p = this._parseRetentionDaysInput();
      return p.ok && p.value === days;
    },

    selectRetentionPreset(days) {
      this.retentionDaysInput = days;
      this.retentionPolicyError = '';
    },

    formatRetentionWindowBadge() {
      const p = this._parseRetentionDaysInput();
      if (!p.ok) return 'Invalid (30–3,650d)';
      return p.value === 95 ? '95d (90+5d)' : (p.value + 'd');
    },

    get isRetentionDaysValid() {
      return this._parseRetentionDaysInput().ok;
    },

    get isRetentionPolicyDirty() {
      if (Boolean(this.retentionEnabled) !== Boolean(this.savedRetentionEnabled)) return true;
      const p = this._parseRetentionDaysInput();
      if (!p.ok) return true;
      return p.value !== Number(this.savedRetentionDays);
    },

    get isManualPruneBlocked() {
      return Boolean(this.isPruningRetention || this.isSavingRetentionPolicy || !this.isRetentionDaysValid || this.isRetentionPolicyDirty);
    },

    formatTopTableMeta(tbl) {
      const dead = Number(tbl?.dead_tuples || 0);
      return '~' + this.formatNumberSafe(tbl?.estimated_rows || 0) +
        ' rows · table ' + this.formatBytes(tbl?.table_bytes ?? 0) +
        ' · toast ' + this.formatBytes(tbl?.toast_bytes ?? 0) +
        ' · idx ' + this.formatBytes(tbl?.index_bytes ?? 0) +
        (Number.isFinite(dead) && dead > 0 ? (' · dead ' + this.formatNumberSafe(dead)) : '');
    },

    hasResidualPromotedBloat() {
      const pa = this.storageDisk?.promoted_ads;
      return Boolean(
        !this.capturePromotedAds &&
        !pa?.capture_enabled &&
        (Number(pa?.residual_rows || 0) > 0 || Number(pa?.phantom_campaign_count || 0) > 0)
      );
    },

    formatResidualPromotedSummary() {
      const pa = this.storageDisk?.promoted_ads || {};
      const rows = Math.max(0, Number(pa.residual_rows || 0) || 0);
      const bytes = Math.max(0, Number(pa.estimated_bytes || 0) || 0);
      const phantoms = Math.max(0, Number(pa.phantom_campaign_count || 0) || 0);
      const base = this.formatNumberSafe(rows) + ' residual promoted ad ' + (rows === 1 ? 'row' : 'rows') +
        ' (~' + this.formatBytes(bytes) + ' estimated reclaimable)';
      const phantomNote = phantoms > 0
        ? (' · ' + this.formatNumberSafe(phantoms) + ' stale campaign promoted-ad ' + (phantoms === 1 ? 'count' : 'counts'))
        : '';
      return base + phantomNote + ' while Capture Promoted Ads is OFF.';
    },

    formatPruneBreakdown(res) {
      if (!res || !res.classes) return '';
      const parts = [];
      const merged = {
        ...(res.classes.class_a || {}),
        ...(res.classes.class_b || {}),
        ...(res.classes.class_c || {})
      };
      for (const [k, v] of Object.entries(merged)) {
        const cnt = Number(v || 0);
        if (cnt > 0) parts.push(k + ': ' + this.formatNumberSafe(cnt));
      }
      return parts.length > 0 ? parts.join(' · ') : '0 eligible rows older than ' + (res.retention_days || this.savedRetentionDays || 95) + 'd (Day-1 anchors and shared rows preserved).';
    },

    async loadStorageTelemetry() {
      this.isLoadingStorage = true;
      this.storageError = '';
      try {
        const res = await reqJson('/api/workspaces/storage');
        if (!res.ok) throw new Error(res.error || 'Failed to load storage telemetry');
        if (res.data && res.data.disk && typeof res.data.disk === 'object') {
          const d = res.data.disk;
          const pa = d.promoted_ads && typeof d.promoted_ads === 'object' ? d.promoted_ads : null;
          this.storageDisk = {
            available: Boolean(d.available),
            mount_path: d.mount_path ? String(d.mount_path) : null,
            total_bytes: d.total_bytes ?? null,
            used_bytes: d.used_bytes ?? null,
            free_bytes: d.free_bytes ?? null,
            usage_pct: d.usage_pct ?? null,
            alert_level: String(d.alert_level || 'unknown'),
            thresholds: d.thresholds || { warning_pct: 70, critical_pct: 85 },
            database_size_bytes: d.database_size_bytes ?? null,
            top_tables: Array.isArray(d.top_tables) ? d.top_tables : [],
            promoted_ads: {
              capture_enabled: Boolean(pa?.capture_enabled),
              residual_rows: Math.max(0, Number(pa?.residual_rows || 0) || 0),
              phantom_campaign_count: Math.max(0, Number(pa?.phantom_campaign_count || 0) || 0),
              estimated_bytes: Math.max(0, Number(pa?.estimated_bytes || 0) || 0)
            },
            collected_at: d.collected_at || null
          };
        }
      } catch (err) {
        this.storageError = err.message || 'Failed to load storage telemetry';
      } finally {
        this.isLoadingStorage = false;
      }
    },

    async saveRetentionPolicy() {
      if (this.isSavingRetentionPolicy) return;
      const parsed = this._parseRetentionDaysInput();
      if (!parsed.ok) {
        this.retentionPolicyError = parsed.error;
        this.notify(parsed.error, 'error');
        return;
      }
      this.isSavingRetentionPolicy = true;
      this.retentionPolicyError = '';
      try {
        const payload = {
          retention_enabled: Boolean(this.retentionEnabled),
          retention_days: parsed.value
        };
        const res = await reqJson('/api/workspaces/settings', { method: 'PATCH', json: payload });
        if (!res.ok) throw new Error(res.error || 'Failed to save retention policy');
        invalidateBoot('workspace_settings');
        const saved = res.data?.settings || {};
        const nextEnabled = typeof saved.retention_enabled === 'boolean' ? saved.retention_enabled : payload.retention_enabled;
        const parsedSavedDays = parseStrictSettingInt(saved.retention_days, 30, 3650, 'Retention Window');
        const nextDays = parsedSavedDays.ok ? parsedSavedDays.value : payload.retention_days;
        this.savedRetentionEnabled = nextEnabled;
        this.retentionEnabled = nextEnabled;
        this.savedRetentionDays = nextDays;
        this.retentionDaysInput = nextDays;
        this.notify('Retention policy saved', 'success');
      } catch (err) {
        this.retentionPolicyError = err.message || 'Could not save retention policy';
        this.notify(this.retentionPolicyError, 'error');
      } finally {
        this.isSavingRetentionPolicy = false;
      }
    },

    _validateRetentionForManualPrune() {
      const parsed = this._parseRetentionDaysInput();
      if (!parsed.ok) {
        this.retentionPolicyError = parsed.error;
        this.notify(parsed.error, 'error');
        return null;
      }
      if (this.isRetentionPolicyDirty) {
        this.retentionPolicyError = 'Save Retention Policy changes before running Manual Prune.';
        this.notify(this.retentionPolicyError, 'warning');
        return null;
      }
      this.retentionPolicyError = '';
      return parsed.value;
    },

    async previewWorkspacePrune() {
      if (this.isPruningRetention || this.isSavingRetentionPolicy) return;
      const days = this._validateRetentionForManualPrune();
      if (days === null) return;
      this.isPruningRetention = true;
      this.retentionPruneAction = 'preview';
      try {
        const res = await reqJson('/api/workspaces/retention/prune', { method: 'POST', json: { dry_run: true, retention_days: days } });
        if (!res.ok) throw new Error(res.error || 'Dry-run preview failed');
        this.retentionPruneResult = res.data || null;
        const total = Number(res.data?.totals?.total || 0);
        this.notify('Dry-run complete: ' + this.formatNumberSafe(total) + ' eligible row' + (total === 1 ? '' : 's') + ' found.', 'info');
      } catch (err) {
        this.notify(err.message || 'Dry-run preview failed', 'error');
      } finally {
        this.isPruningRetention = false;
        this.retentionPruneAction = '';
      }
    },

    async executeWorkspacePrune() {
      if (this.isPruningRetention || this.isSavingRetentionPolicy) return;
      const days = this._validateRetentionForManualPrune();
      if (days === null) return;
      const confirmed = await this.confirmAction({
        title: 'Prune Workspace History',
        message: 'Permanently delete expired rows older than ' + days + ' days for this workspace (Class A ephemeral SERP + Class B history + exclusively-owned Class C)? Shared multi-workspace rows and Day-1 baseline anchors are preserved.',
        confirmLabel: 'Prune History',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isPruningRetention = true;
      this.retentionPruneAction = 'prune';
      try {
        const res = await reqJson('/api/workspaces/retention/prune', { method: 'POST', json: { dry_run: false, retention_days: days } });
        if (!res.ok) throw new Error(res.error || 'Workspace prune failed');
        this.retentionPruneResult = res.data || null;
        const total = Number(res.data?.totals?.total || 0);
        this.notify('Pruned ' + this.formatNumberSafe(total) + ' historical row' + (total === 1 ? '' : 's') + ' for this workspace.', 'success');
        await this.loadStorageTelemetry();
      } catch (err) {
        this.notify(err.message || 'Workspace prune failed', 'error');
      } finally {
        this.isPruningRetention = false;
        this.retentionPruneAction = '';
      }
    },

    async toggleCapturePromotedAds() {
      if (this.isSavingCapturePromotedAds) return;
      const nextVal = Boolean(this.capturePromotedAds);
      const prevVal = Boolean(this.savedCapturePromotedAds);
      this.isSavingCapturePromotedAds = true;
      this.capturePromotedError = '';
      try {
        const res = await reqJson('/api/workspaces/settings', { method: 'PATCH', json: { capture_promoted_ads: nextVal } });
        if (!res.ok) throw new Error(res.error || 'Failed to update promoted ads capture setting');
        invalidateBoot('workspace_settings');
        const saved = res.data?.settings || {};
        const resolved = typeof saved.capture_promoted_ads === 'boolean' ? saved.capture_promoted_ads : nextVal;
        this.savedCapturePromotedAds = resolved;
        this.capturePromotedAds = resolved;
        if (this.storageDisk && this.storageDisk.promoted_ads) {
          this.storageDisk.promoted_ads.capture_enabled = resolved;
        }
        this.notify(resolved ? 'Capture Promoted Ads enabled' : 'Capture Promoted Ads disabled', 'success');
      } catch (err) {
        this.capturePromotedAds = prevVal;
        this.capturePromotedError = err.message || 'Could not update promoted ads capture setting';
        this.notify(this.capturePromotedError, 'error');
      } finally {
        this.isSavingCapturePromotedAds = false;
      }
    },

    async clearWorkspacePromotedAds() {
      if (this.isClearingPromotedAds || this.isSavingCapturePromotedAds) return;
      const confirmed = await this.confirmAction({
        title: 'Clear Promoted Ads',
        message: 'Permanently delete all captured promoted ads for this workspace and reset campaign promoted ad counters? Organic SERP pins and other workspaces are unaffected.',
        confirmLabel: 'Clear Promoted Ads',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isClearingPromotedAds = true;
      this.capturePromotedError = '';
      try {
        const res = await reqJson('/api/workspaces/retention/clear-promoted', { method: 'POST', json: {} });
        if (!res.ok) throw new Error(res.error || 'Failed to clear promoted ads');
        invalidateBoot('folders');
        this.clearPromotedResult = res.data || null;
        const deleted = Number(res.data?.deleted_count || 0);
        const reset = Number(res.data?.folder_stats_reset || 0);
        const toastMsg = deleted === 0 && reset > 0
          ? ('Reset stale promoted ad counters on ' + this.formatNumberSafe(reset) + ' campaign' + (reset === 1 ? '' : 's') + ' for this workspace.')
          : ('Cleared ' + this.formatNumberSafe(deleted) + ' promoted ad row' + (deleted === 1 ? '' : 's') + ' for this workspace.');
        this.notify(toastMsg, 'success');
        await this.loadStorageTelemetry();
      } catch (err) {
        this.capturePromotedError = err.message || 'Failed to clear promoted ads';
        this.notify(this.capturePromotedError, 'error');
      } finally {
        this.isClearingPromotedAds = false;
      }
    }
  `;
}
