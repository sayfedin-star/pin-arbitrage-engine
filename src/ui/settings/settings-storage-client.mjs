/**
 * src/ui/settings/settings-storage-client.mjs
 *
 * Alpine.js client controller mixin for Storage Telemetry & Opt-In Retention (`/settings`),
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs` (`<= 145 NL`).
 */

export function getSettingsStorageClientMembersJs() {
  return `
    storageDisk: {
      available: false,
      total_bytes: null,
      used_bytes: null,
      free_bytes: null,
      usage_pct: null,
      alert_level: 'unknown',
      thresholds: { warning_pct: 70, critical_pct: 85 },
      database_size_bytes: null,
      top_tables: [],
      collected_at: null
    },
    isLoadingStorage: false,
    storageError: '',
    isPruningRetention: false,
    retentionPruneAction: '',
    retentionPruneResult: null,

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

    diskGaugeMax() {
      return 100;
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
      if (lvl === 'critical') return 'Critical · >= 85%';
      if (lvl === 'warning') return 'Warning · >= 70%';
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

    formatPruneBreakdown(res) {
      if (!res || !res.classes) return '';
      const parts = [];
      const b = res.classes.class_b || {};
      const c = res.classes.class_c || {};
      for (const [k, v] of Object.entries({ ...b, ...c })) {
        const cnt = Number(v || 0);
        if (cnt > 0) parts.push(k + ': ' + this.formatNumberSafe(cnt));
      }
      return parts.length > 0 ? parts.join(' · ') : '0 eligible rows older than ' + (res.retention_days || 95) + 'd (Day-1 anchors and shared rows preserved).';
    },

    async loadStorageTelemetry(opts = {}) {
      this.isLoadingStorage = true;
      this.storageError = '';
      try {
        const res = await reqJson('/api/workspaces/storage');
        if (!res.ok) throw new Error(res.error || 'Failed to load storage telemetry');
        if (res.data && res.data.disk && typeof res.data.disk === 'object') {
          this.storageDisk = {
            available: Boolean(res.data.disk.available),
            total_bytes: res.data.disk.total_bytes ?? null,
            used_bytes: res.data.disk.used_bytes ?? null,
            free_bytes: res.data.disk.free_bytes ?? null,
            usage_pct: res.data.disk.usage_pct ?? null,
            alert_level: String(res.data.disk.alert_level || 'unknown'),
            thresholds: res.data.disk.thresholds || { warning_pct: 70, critical_pct: 85 },
            database_size_bytes: res.data.disk.database_size_bytes ?? null,
            top_tables: Array.isArray(res.data.disk.top_tables) ? res.data.disk.top_tables : [],
            collected_at: res.data.disk.collected_at || null
          };
        }
        if (opts && opts.syncSettings && res.data && res.data.retention && typeof res.data.retention === 'object' && this.form) {
          const ret = res.data.retention;
          if (typeof ret.retention_enabled === 'boolean') this.form.retention_enabled = ret.retention_enabled;
          const rDays = Number(ret.retention_days);
          if (Number.isFinite(rDays) && rDays >= 30 && rDays <= 3650) this.form.retention_days = Math.round(rDays);
          const nbCap = Number(ret.newborn_max_daily_campaigns);
          if (Number.isFinite(nbCap) && nbCap >= 1 && nbCap <= 50) this.form.newborn_max_daily_campaigns = Math.round(nbCap);
        }
      } catch (err) {
        this.storageError = err.message || 'Failed to load storage telemetry';
      } finally {
        this.isLoadingStorage = false;
      }
    },

    async previewWorkspacePrune() {
      if (this.isPruningRetention) return;
      this.isPruningRetention = true;
      this.retentionPruneAction = 'preview';
      try {
        const days = Math.round(Number(this.form?.retention_days));
        const body = { dry_run: true, ...(Number.isInteger(days) && days >= 30 && days <= 3650 ? { retention_days: days } : {}) };
        const res = await reqJson('/api/workspaces/retention/prune', { method: 'POST', json: body });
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
      if (this.isPruningRetention) return;
      const days = Math.round(Number(this.form?.retention_days || 95));
      const confirmed = await this.confirmAction({
        title: 'Prune Workspace History',
        message: 'Permanently delete historical rows older than ' + days + ' days for this workspace (Class B + exclusively-owned Class C)? Shared multi-workspace rows and Day-1 baseline anchors are preserved.',
        confirmLabel: 'Prune History',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isPruningRetention = true;
      this.retentionPruneAction = 'prune';
      try {
        const body = { dry_run: false, ...(Number.isInteger(days) && days >= 30 && days <= 3650 ? { retention_days: days } : {}) };
        const res = await reqJson('/api/workspaces/retention/prune', { method: 'POST', json: body });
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
    }
  `;
}
