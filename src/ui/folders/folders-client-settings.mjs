/**
 * Campaign Folders Client Mixin — Pure 3-Switch Room 5 Settings (< 220 LOC)
 * Preserves Taxonomy Studio inline SSOT (`campTaxCadenceMode`, `formatTaxonomyRefreshLabel`,
 * `workspaceSettingsDefaults.taxonomy_refresh_days`).
 */
import { getFoldersClientPruneMembers } from './folders-client-prune.mjs';

export function getFoldersClientSettingsMembers() {
  return `
        settingsLoading: false,
        workspaceSettingsDefaults: {
          default_serp_top_n: 25,
          default_newborn_cadence_days: 10,
          taxonomy_refresh_days: 7
        },
        folderSettings: {
          name: '', description: '', color: '#475569',
          serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          serp_top_n: 25, newborn_cadence_mode: ''
        },
        serpTopNInherited: true,
        _savedSettingsSnapshot: '',

        _applyWorkspaceSettingsDefaults(ws) {
          if (!ws || typeof ws !== 'object') return;
          const wsTopN = Math.min(50, Math.max(5, Number(ws.default_serp_top_n || 25)));
          const validCadences = [0, 7, 10, 14, 30];
          const rawCadence = ws.default_newborn_cadence_days;
          const parsedCadence = (rawCadence !== null && rawCadence !== undefined && rawCadence !== '') ? Number(rawCadence) : 10;
          const wsCadenceDays = validCadences.includes(parsedCadence) ? parsedCadence : 10;
          const validTaxDays = [0, 7, 14, 30];
          const rawTaxDays = ws.taxonomy_refresh_days ?? ws.extraction_targets?.taxonomy_refresh_days;
          const parsedTaxDays = (rawTaxDays !== null && rawTaxDays !== undefined && rawTaxDays !== '') ? Number(rawTaxDays) : 7;
          const wsTaxRefreshDays = validTaxDays.includes(parsedTaxDays) ? parsedTaxDays : 7;
          this.workspaceSettingsDefaults = {
            default_serp_top_n: wsTopN,
            default_newborn_cadence_days: wsCadenceDays,
            taxonomy_refresh_days: wsTaxRefreshDays
          };
          this._workspaceDefaultsLoaded = true;
        },

        async fetchWorkspaceSettingsDefaults(forceRefresh = false) {
          try {
            let data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
              ? window.PAE.getBootstrapSlice('workspace_settings')
              : null;
            if (!data || data.success === false || !data.settings || data.settings.default_serp_top_n === undefined) {
              const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/workspaces/settings');
              if (!res.ok) return;
              data = await res.json().catch(() => ({}));
            }
            this._applyWorkspaceSettingsDefaults(data?.settings || {});
          } catch (_) {}
        },

        getEffectiveSerpTopN() {
          const wsRaw = this.workspaceSettingsDefaults?.default_serp_top_n;
          const wsTopN = (wsRaw !== null && wsRaw !== undefined && Number.isFinite(Number(wsRaw))) ? Number(wsRaw) : null;
          if (this.serpTopNInherited) {
            const inheritedVal = Number(wsTopN ?? this.activeFolder?.effective_serp_top_n ?? 25);
            return Math.min(50, Math.max(5, Number.isFinite(inheritedVal) ? inheritedVal : 25));
          }
          const explicit = Number(this.folderSettings?.serp_top_n || this.activeFolder?.effective_serp_top_n || wsTopN || 25);
          return Math.min(50, Math.max(5, Number.isFinite(explicit) ? explicit : 25));
        },

        isSerpTopNInherited() {
          return Boolean(this.serpTopNInherited);
        },

        resetSerpTopNToWorkspace() {
          this.folderSettings.serp_top_n = Math.min(50, Math.max(5, Number(this.workspaceSettingsDefaults?.default_serp_top_n || 25)));
          this.serpTopNInherited = true;
        },

        isNewbornCadenceInherited() {
          const mode = this.folderSettings?.newborn_cadence_mode;
          return mode === '' || mode === null || mode === undefined;
        },

        getEffectiveNewbornCadenceDays() {
          const valid = [0, 7, 10, 14, 30];
          if (!this.isNewbornCadenceInherited()) {
            const explicit = Number(this.folderSettings.newborn_cadence_mode);
            if (valid.includes(explicit)) return explicit;
          }
          const wsDefault = this.workspaceSettingsDefaults?.default_newborn_cadence_days;
          if (wsDefault !== null && wsDefault !== undefined && valid.includes(Number(wsDefault))) {
            return Number(wsDefault);
          }
          const folderEff = this.activeFolder?.effective_newborn_cadence_days;
          if (folderEff !== null && folderEff !== undefined && valid.includes(Number(folderEff))) {
            return Number(folderEff);
          }
          return 10;
        },

        formatCadenceLabel(days) {
          const n = Number(days);
          if (n === 0) return 'Once only';
          return 'Every ' + (Number.isFinite(n) && n > 0 ? n : 10) + 'd';
        },

        resetNewbornCadenceToWorkspace() {
          this.folderSettings.newborn_cadence_mode = '';
        },

        formatTaxonomyRefreshLabel(days) {
          if (days === null || days === undefined || days === '') return 'Every 7d';
          const n = Number(days);
          if (n === 0) return 'Manual';
          return 'Every ' + (Number.isFinite(n) && n > 0 ? n : 7) + 'd';
        },

        _computeSettingsSnapshot() {
          return JSON.stringify({
            name: String(this.folderSettings?.name || '').trim(),
            description: String(this.folderSettings?.description || '').trim(),
            color: String(this.folderSettings?.color || '#475569').trim(),
            serp_crawl_enabled: Boolean(this.folderSettings?.serp_crawl_enabled),
            newborn_crawl_enabled: Boolean(this.folderSettings?.newborn_crawl_enabled),
            velocity_tracking_enabled: Boolean(this.folderSettings?.velocity_tracking_enabled),
            serp_top_n: Number(this.folderSettings?.serp_top_n || 25),
            serpTopNInherited: Boolean(this.serpTopNInherited),
            newborn_cadence_mode: String(this.folderSettings?.newborn_cadence_mode ?? '')
          });
        },

        hasUnsavedSettingsChanges() {
          if (!this._savedSettingsSnapshot || !this.activeFolder) return false;
          return this._computeSettingsSnapshot() !== this._savedSettingsSnapshot;
        },

        syncFolderSettingsFromActive() {
          if (!this.activeFolder) return;
          const wsTopN = Number(this.workspaceSettingsDefaults?.default_serp_top_n || 25);
          const hasExplicitTopN = this.activeFolder.serp_top_n !== null && this.activeFolder.serp_top_n !== undefined && this.activeFolder.serp_top_n !== '';
          const effectiveTopN = Math.min(50, Math.max(5, Number(hasExplicitTopN ? this.activeFolder.serp_top_n : (this.activeFolder.effective_serp_top_n ?? wsTopN))));
          const rawCadence = this.activeFolder.newborn_cadence_days;
          const hasExplicitCadence = rawCadence !== null && rawCadence !== undefined && rawCadence !== '' && [0, 7, 10, 14, 30].includes(Number(rawCadence));
          const rawTaxRefresh = this.activeFolder.taxonomy_refresh_days;
          const hasExplicitTaxRefresh = rawTaxRefresh !== null && rawTaxRefresh !== undefined && rawTaxRefresh !== '' && [0, 7, 14, 30].includes(Number(rawTaxRefresh));

          this.folderSettings = {
            name: this.activeFolder.name || '',
            description: this.activeFolder.description || '',
            color: this.activeFolder.color || '#475569',
            serp_crawl_enabled: this.activeFolder.serp_crawl_enabled !== false,
            newborn_crawl_enabled: this.activeFolder.newborn_crawl_enabled !== false,
            velocity_tracking_enabled: this.activeFolder.velocity_tracking_enabled !== false,
            serp_top_n: effectiveTopN,
            newborn_cadence_mode: hasExplicitCadence ? String(Number(rawCadence)) : ''
          };

          this.serpTopNInherited = !hasExplicitTopN;
          this.campTaxCadenceMode = hasExplicitTaxRefresh ? String(Number(rawTaxRefresh)) : '';
          this._savedSettingsSnapshot = this._computeSettingsSnapshot();
        },

        async saveFolderSettings(andLaunchAudit = false) {
          if (!this.activeFolderId || !this.activeFolder || this.settingsLoading) return;
          this.settingsLoading = true;
          try {
            const topNInherited = this.isSerpTopNInherited();
            const cadenceInherited = this.isNewbornCadenceInherited();
            const payload = {
              name: (this.folderSettings.name || '').trim() || (this.activeFolder?.name || ''),
              description: (this.folderSettings.description || '').trim(),
              color: this.folderSettings.color || '#475569',
              serp_crawl_enabled: Boolean(this.folderSettings.serp_crawl_enabled),
              newborn_crawl_enabled: Boolean(this.folderSettings.newborn_crawl_enabled),
              velocity_tracking_enabled: Boolean(this.folderSettings.velocity_tracking_enabled),
              serp_top_n: topNInherited ? null : Math.min(50, Math.max(5, Number(this.folderSettings.serp_top_n || 25))),
              reset_serp_top_n: topNInherited,
              newborn_cadence_days: cadenceInherited ? null : Number(this.folderSettings.newborn_cadence_mode),
              reset_newborn_cadence_days: cadenceInherited
            };

            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });

            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.invalidateBootstrap('folders');
              if (data.folder) {
                this.activeFolder = { ...this.activeFolder, ...data.folder };
                const fIdx = this.foldersList.findIndex((f) => String(f.id) === String(this.activeFolderId));
                if (fIdx !== -1) this.foldersList[fIdx] = { ...this.foldersList[fIdx], ...data.folder };
                this.syncFolderSettingsFromActive();
              } else {
                this._savedSettingsSnapshot = this._computeSettingsSnapshot();
              }
              this.showToast('Campaign settings saved', 'success');
              if (andLaunchAudit) await this.dispatchFolderDeepAudit();
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to save settings', 'error');
            }
          } catch (err) {
            this.showToast('Error saving settings: ' + err.message, 'error');
          } finally {
            this.settingsLoading = false;
          }
        },

${getFoldersClientPruneMembers()}`;
}
