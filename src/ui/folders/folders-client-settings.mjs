/**
 * Campaign Folders Client Mixin — 3-Switch Room 5 Settings & Smart Bulk Pruning (< 420 LOC)
 */
export function getFoldersClientSettingsMembers() {
  return `
        settingsLoading: false,
        workspaceSettingsDefaults: {
          default_serp_top_n: 25,
          default_newborn_cadence_days: 10,
          default_taxonomy_refresh_days: 7,
          taxonomy_scope_include_related: true,
          auto_track_serp_creators: true,
          pin_graph_rules: {
            auto_trigger_enabled: false, min_saves: 100, min_repins: 1500, max_pin_age_days: 30,
            match_mode: 'all', linkless_only: false, max_pages: 20, seed_dedup_days: 14, engine_mode: 'seo_pure'
          }
        },
        folderSettings: {
          name: '', description: '', color: '#475569',
          serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          serp_top_n: 25, newborn_cadence_mode: '', taxonomy_refresh_mode: '',
          taxonomy_scope_include_related_mode: 'inherit',
          auto_track_serp_creators_mode: 'inherit',
          pin_graph_rules: {
            auto_trigger_enabled: false, min_saves: 100, min_repins: 1500, max_pin_age_days: 30,
            match_mode: 'all', linkless_only: false, max_pages: 20, seed_dedup_days: 14, engine_mode: 'seo_pure'
          }
        },
        serpTopNInherited: true,
        pinGraphInherited: true,
        _savedSettingsSnapshot: '',
        pruningLoading: false,
        prunePreviewResult: null,
        pruneForm: {
          scope: 'displaced',
          min_pin_age_days: 30,
          min_folder_age_days: '',
          max_saves: 5,
          max_repins: '',
          max_daily_velocity: 0,
          skip_rising_velocity: true,
          keyword_ids: []
        },

        _normalizePinGraphRules(raw, fallback) {
          const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
          const fb = (fallback && typeof fallback === 'object') ? fallback : {};
          const numOr = (v, f, min, max) => {
            const n = Number(v);
            if (v === '' || v === null || v === undefined || !Number.isFinite(n)) return f;
            return Math.min(max, Math.max(min, Math.round(n)));
          };
          const mm = String(src.match_mode || fb.match_mode || 'all').toLowerCase();
          const rawEngine = String(src.engine_mode || fb.engine_mode || 'seo_pure').trim().toLowerCase();
          const engineMode = ['seo_pure', 'personalized', 'both'].includes(rawEngine) ? rawEngine : 'seo_pure';
          return {
            auto_trigger_enabled: src.auto_trigger_enabled !== undefined ? Boolean(src.auto_trigger_enabled) : Boolean(fb.auto_trigger_enabled),
            min_saves: numOr(src.min_saves, Number(fb.min_saves ?? 100), 0, 10000000),
            min_repins: numOr(src.min_repins, Number(fb.min_repins ?? 1500), 0, 10000000),
            max_pin_age_days: numOr(src.max_pin_age_days, Number(fb.max_pin_age_days ?? 30), 1, 3650),
            match_mode: mm === 'any' ? 'any' : 'all',
            linkless_only: src.linkless_only !== undefined ? Boolean(src.linkless_only) : Boolean(fb.linkless_only),
            max_pages: numOr(src.max_pages, Number(fb.max_pages ?? 20), 1, 200),
            seed_dedup_days: numOr(src.seed_dedup_days, Number(fb.seed_dedup_days ?? 14), 1, 365),
            engine_mode: engineMode
          };
        },

        formatRelatedEngineLabel(mode) {
          const m = String(mode || 'seo_pure').trim().toLowerCase();
          if (m === 'personalized') return 'Personalized';
          if (m === 'both') return 'Dual Merge';
          return 'SEO Pure';
        },

        _applyWorkspaceSettingsDefaults(ws) {
          if (!ws || typeof ws !== 'object') return;
          const wsTopN = Math.min(100, Math.max(5, Number(ws.default_serp_top_n || 25)));
          const validCadences = [0, 7, 10, 14, 30];
          const rawCadence = ws.default_newborn_cadence_days;
          const parsedCadence = (rawCadence !== null && rawCadence !== undefined && rawCadence !== '') ? Number(rawCadence) : 10;
          const wsCadenceDays = validCadences.includes(parsedCadence) ? parsedCadence : 10;
          const validTaxDays = [0, 7, 14, 30];
          const rawTaxDays = ws.default_taxonomy_refresh_days ?? ws.extraction_targets?.taxonomy_refresh_days;
          const parsedTaxDays = (rawTaxDays !== null && rawTaxDays !== undefined && rawTaxDays !== '') ? Number(rawTaxDays) : 7;
          const wsTaxRefreshDays = validTaxDays.includes(parsedTaxDays) ? parsedTaxDays : 7;
          const wsAutoTrack = (ws.auto_track_serp_creators === undefined || ws.auto_track_serp_creators === null)
            ? true
            : Boolean(ws.auto_track_serp_creators);
          const wsPgr = (ws.pin_graph_rules && typeof ws.pin_graph_rules === 'object') ? ws.pin_graph_rules : {};
          const rawScopeRelated = ws.taxonomy_scope_include_related ?? ws.extraction_targets?.taxonomy_scope_include_related;
          const wsScopeRelated = rawScopeRelated === undefined || rawScopeRelated === null ? true : Boolean(rawScopeRelated);
          this.workspaceSettingsDefaults = {
            default_serp_top_n: wsTopN,
            default_newborn_cadence_days: wsCadenceDays,
            default_taxonomy_refresh_days: wsTaxRefreshDays,
            taxonomy_scope_include_related: wsScopeRelated,
            auto_track_serp_creators: wsAutoTrack,
            pin_graph_rules: this._normalizePinGraphRules(wsPgr, this.workspaceSettingsDefaults.pin_graph_rules)
          };
          this._workspaceDefaultsLoaded = true;
        },

        async fetchWorkspaceSettingsDefaults(forceRefresh = false) {
          try {
            let data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
              ? window.PAE.getBootstrapSlice('workspace_settings')
              : null;
            if (!data || data.success === false || !data.settings) {
              const res = await (window.safeApiFetch || fetch)('/api/workspaces/settings');
              if (!res.ok) return;
              data = await res.json().catch(() => ({}));
            }
            this._applyWorkspaceSettingsDefaults(data?.settings || {});
          } catch (_) {}
        },

        getEffectiveSerpTopN() {
          const wsTopN = Number(this.workspaceSettingsDefaults?.default_serp_top_n || 25);
          if (this.serpTopNInherited) {
            const inheritedVal = Number(this.activeFolder?.effective_serp_top_n ?? wsTopN);
            return Math.min(100, Math.max(5, Number.isFinite(inheritedVal) ? inheritedVal : wsTopN));
          }
          const explicit = Number(this.folderSettings?.serp_top_n || this.activeFolder?.effective_serp_top_n || wsTopN);
          return Math.min(100, Math.max(5, Number.isFinite(explicit) ? explicit : wsTopN));
        },

        isSerpTopNInherited() {
          return Boolean(this.serpTopNInherited);
        },

        resetSerpTopNToWorkspace() {
          this.folderSettings.serp_top_n = Number(this.workspaceSettingsDefaults?.default_serp_top_n || 25);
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

        isTaxonomyRefreshInherited() {
          const mode = this.folderSettings?.taxonomy_refresh_mode;
          return mode === '' || mode === null || mode === undefined;
        },

        getEffectiveTaxonomyRefreshDays() {
          const valid = [0, 7, 14, 30];
          if (!this.isTaxonomyRefreshInherited()) {
            const explicit = Number(this.folderSettings.taxonomy_refresh_mode);
            if (valid.includes(explicit)) return explicit;
          }
          const folderEff = this.activeFolder?.effective_taxonomy_refresh_days;
          if (folderEff !== null && folderEff !== undefined && valid.includes(Number(folderEff))) return Number(folderEff);
          const wsDef = this.workspaceSettingsDefaults?.default_taxonomy_refresh_days;
          if (wsDef !== null && wsDef !== undefined && valid.includes(Number(wsDef))) return Number(wsDef);
          return 7;
        },

        formatTaxonomyRefreshLabel(days) {
          if (days === null || days === undefined || days === '') return 'Every 7d';
          const n = Number(days);
          if (n === 0) return 'Manual';
          return 'Every ' + (Number.isFinite(n) && n > 0 ? n : 7) + 'd';
        },

        resetTaxonomyRefreshToWorkspace() {
          this.folderSettings.taxonomy_refresh_mode = '';
        },

        setAutoTrackSerpCreatorsMode(mode) {
          this.folderSettings.auto_track_serp_creators_mode = (mode === 'on' || mode === 'off') ? mode : 'inherit';
        },

        isAutoTrackSerpCreatorsInherited() {
          return (this.folderSettings?.auto_track_serp_creators_mode || 'inherit') === 'inherit';
        },

        getEffectiveAutoTrackSerpCreators() {
          const mode = this.folderSettings?.auto_track_serp_creators_mode || 'inherit';
          if (mode === 'on') return true;
          if (mode === 'off') return false;
          return this.workspaceSettingsDefaults?.auto_track_serp_creators !== false;
        },

        getAutoTrackSerpCreatorsPayloadValue() {
          const mode = this.folderSettings?.auto_track_serp_creators_mode || 'inherit';
          if (mode === 'on') return true;
          if (mode === 'off') return false;
          return null;
        },

        setTaxonomyScopeIncludeRelatedMode(mode) {
          this.folderSettings.taxonomy_scope_include_related_mode = (mode === 'on' || mode === 'off') ? mode : 'inherit';
        },

        isTaxonomyScopeIncludeRelatedInherited() {
          return (this.folderSettings?.taxonomy_scope_include_related_mode || 'inherit') === 'inherit';
        },

        getEffectiveTaxonomyScopeIncludeRelated() {
          const mode = this.folderSettings?.taxonomy_scope_include_related_mode || 'inherit';
          if (mode === 'on') return true;
          if (mode === 'off') return false;
          return this.workspaceSettingsDefaults?.taxonomy_scope_include_related !== false;
        },

        getTaxonomyScopeIncludeRelatedPayloadValue() {
          const mode = this.folderSettings?.taxonomy_scope_include_related_mode || 'inherit';
          return mode === 'on' ? true : (mode === 'off' ? false : null);
        },

        isPinGraphInherited() {
          return Boolean(this.pinGraphInherited);
        },

        resetPinGraphToWorkspace() {
          const ws = this.workspaceSettingsDefaults?.pin_graph_rules || {};
          this.folderSettings.pin_graph_rules = this._normalizePinGraphRules(ws, ws);
          this.pinGraphInherited = true;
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
            newborn_cadence_mode: String(this.folderSettings?.newborn_cadence_mode ?? ''),
            taxonomy_refresh_mode: String(this.folderSettings?.taxonomy_refresh_mode ?? ''),
            taxonomy_scope_include_related_mode: String(this.folderSettings?.taxonomy_scope_include_related_mode || 'inherit'),
            auto_track_serp_creators_mode: String(this.folderSettings?.auto_track_serp_creators_mode || 'inherit'),
            pinGraphInherited: Boolean(this.pinGraphInherited),
            pin_graph_engine_mode: String(this.folderSettings?.pin_graph_rules?.engine_mode || 'seo_pure')
          });
        },

        hasUnsavedSettingsChanges() {
          if (!this._savedSettingsSnapshot || !this.activeFolder) return false;
          return this._computeSettingsSnapshot() !== this._savedSettingsSnapshot;
        },

        syncFolderSettingsFromActive() {
          if (!this.activeFolder) return;
          const wsTopN = Number(this.workspaceSettingsDefaults?.default_serp_top_n || 25);
          const wsPgr = this.workspaceSettingsDefaults?.pin_graph_rules || {};
          const rawPgr = this.activeFolder.pin_graph_rules;
          const pgr = (rawPgr && typeof rawPgr === 'object' && !Array.isArray(rawPgr)) ? rawPgr : {};
          const hasExplicitTopN = this.activeFolder.serp_top_n !== null && this.activeFolder.serp_top_n !== undefined && this.activeFolder.serp_top_n !== '';
          const effectiveTopN = Math.min(100, Math.max(5, Number(hasExplicitTopN ? this.activeFolder.serp_top_n : (this.activeFolder.effective_serp_top_n ?? wsTopN))));
          const rawCadence = this.activeFolder.newborn_cadence_days;
          const hasExplicitCadence = rawCadence !== null && rawCadence !== undefined && rawCadence !== '' && [0, 7, 10, 14, 30].includes(Number(rawCadence));
          const rawTaxRefresh = this.activeFolder.taxonomy_refresh_days;
          const hasExplicitTaxRefresh = rawTaxRefresh !== null && rawTaxRefresh !== undefined && rawTaxRefresh !== '' && [0, 7, 14, 30].includes(Number(rawTaxRefresh));
          const rawAutoTrack = this.activeFolder.auto_track_serp_creators;
          const autoTrackMode = rawAutoTrack === true ? 'on' : (rawAutoTrack === false ? 'off' : 'inherit');
          const rawScopeRelated = this.activeFolder.taxonomy_scope_include_related;
          const scopeRelatedMode = rawScopeRelated === true ? 'on' : (rawScopeRelated === false ? 'off' : 'inherit');

          this.folderSettings = {
            name: this.activeFolder.name || '',
            description: this.activeFolder.description || '',
            color: this.activeFolder.color || '#475569',
            serp_crawl_enabled: this.activeFolder.serp_crawl_enabled !== false,
            newborn_crawl_enabled: this.activeFolder.newborn_crawl_enabled !== false,
            velocity_tracking_enabled: this.activeFolder.velocity_tracking_enabled !== false,
            serp_top_n: effectiveTopN,
            newborn_cadence_mode: hasExplicitCadence ? String(Number(rawCadence)) : '',
            taxonomy_refresh_mode: hasExplicitTaxRefresh ? String(Number(rawTaxRefresh)) : '',
            taxonomy_scope_include_related_mode: scopeRelatedMode,
            auto_track_serp_creators_mode: autoTrackMode,
            pin_graph_rules: this._normalizePinGraphRules(pgr, wsPgr)
          };

          this.serpTopNInherited = !hasExplicitTopN;
          this.pinGraphInherited = Object.keys(pgr).length === 0;
          this.campTaxCadenceMode = hasExplicitTaxRefresh ? String(Number(rawTaxRefresh)) : '';
          this._savedSettingsSnapshot = this._computeSettingsSnapshot();
        },

        _buildPinGraphRulesPatch() {
          const existing = (this.activeFolder && this.activeFolder.pin_graph_rules && typeof this.activeFolder.pin_graph_rules === 'object' && !Array.isArray(this.activeFolder.pin_graph_rules))
            ? this.activeFolder.pin_graph_rules
            : {};
          const patch = {};
          for (const k of Object.keys(existing)) {
            if (Object.prototype.hasOwnProperty.call(this.folderSettings.pin_graph_rules, k)) {
              patch[k] = this.folderSettings.pin_graph_rules[k];
            }
          }
          patch.engine_mode = this.folderSettings.pin_graph_rules.engine_mode || 'seo_pure';
          return patch;
        },

        async saveFolderSettings(andLaunchAudit = false) {
          if (!this.activeFolderId || !this.activeFolder || this.settingsLoading) return;
          this.settingsLoading = true;
          try {
            const topNInherited = this.isSerpTopNInherited();
            const cadenceInherited = this.isNewbornCadenceInherited();
            const taxRefreshInherited = this.isTaxonomyRefreshInherited();
            const pgrInherited = this.isPinGraphInherited();
            const taxRelatedVal = this.getTaxonomyScopeIncludeRelatedPayloadValue();
            const payload = {
              name: (this.folderSettings.name || '').trim() || (this.activeFolder?.name || ''),
              description: (this.folderSettings.description || '').trim(),
              color: this.folderSettings.color || '#475569',
              serp_crawl_enabled: Boolean(this.folderSettings.serp_crawl_enabled),
              newborn_crawl_enabled: Boolean(this.folderSettings.newborn_crawl_enabled),
              velocity_tracking_enabled: Boolean(this.folderSettings.velocity_tracking_enabled),
              serp_top_n: topNInherited ? null : Math.min(100, Math.max(5, Number(this.folderSettings.serp_top_n || 25))),
              reset_serp_top_n: topNInherited,
              newborn_cadence_days: cadenceInherited ? null : Number(this.folderSettings.newborn_cadence_mode),
              reset_newborn_cadence_days: cadenceInherited,
              taxonomy_refresh_days: taxRefreshInherited ? null : Number(this.folderSettings.taxonomy_refresh_mode),
              reset_taxonomy_refresh_days: taxRefreshInherited,
              taxonomy_scope_include_related: taxRelatedVal,
              reset_taxonomy_scope_include_related: taxRelatedVal === null,
              auto_track_serp_creators: this.getAutoTrackSerpCreatorsPayloadValue(),
              ...(pgrInherited ? { reset_pin_graph_rules: true } : { pin_graph_rules: this._buildPinGraphRulesPatch() })
            };

            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId, {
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

        invalidatePrunePreview() {
          this.prunePreviewResult = null;
        },

        togglePruneKeywordId(id) {
          const kid = Number(id);
          if (!kid) return;
          const cur = Array.isArray(this.pruneForm.keyword_ids) ? this.pruneForm.keyword_ids.map(Number) : [];
          this.pruneForm.keyword_ids = cur.includes(kid) ? cur.filter((x) => x !== kid) : [...cur, kid];
          this.invalidatePrunePreview();
        },

        buildPrunePayload(dryRun = true) {
          const parseOptInt = (v) => (v === '' || v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Math.round(Number(v)) : v));
          const parseOptNum = (v) => (v === '' || v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
          const rawMinAge = parseOptInt(this.pruneForm.min_pin_age_days);
          const safeMinAge = Math.max(30, rawMinAge === null ? 30 : rawMinAge);
          const selectedIds = Array.isArray(this.pruneForm.keyword_ids) ? this.pruneForm.keyword_ids.map(Number).filter(Boolean) : [];
          return {
            dry_run: Boolean(dryRun),
            ...(selectedIds.length > 0 ? { keyword_ids: selectedIds } : {}),
            scope: this.pruneForm.scope || 'displaced',
            min_pin_age_days: safeMinAge,
            min_folder_age_days: parseOptInt(this.pruneForm.min_folder_age_days),
            max_saves: parseOptInt(this.pruneForm.max_saves),
            max_repins: parseOptInt(this.pruneForm.max_repins),
            max_daily_velocity: parseOptNum(this.pruneForm.max_daily_velocity),
            skip_rising_velocity: Boolean(this.pruneForm.skip_rising_velocity)
          };
        },

        async runPrunePreview() {
          if (!this.activeFolderId) return;
          this.pruningLoading = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/prune-pins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(this.buildPrunePayload(true))
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
              const count = data.candidates_count ?? data.matched_count ?? 0;
              this.prunePreviewResult = { ...data, candidates_count: count, matched_count: count };
              this.showToast('Dry run: ' + count + ' candidate pin(s) matched', 'info');
            } else {
              this.showToast(data.message || data.error || 'Prune preview failed', 'error');
            }
          } catch (e) {
            this.showToast('Network error during prune preview: ' + e.message, 'error');
          } finally {
            this.pruningLoading = false;
            this._refreshIcons();
          }
        },

        async executePrune() {
          if (!this.activeFolderId) return;
          const count = Number(this.prunePreviewResult?.candidates_count ?? this.prunePreviewResult?.matched_count ?? 0);
          const confirmed = await this.confirmAction(
            'Prune ' + count + ' matching pin(s) from this campaign?',
            { title: 'Prune Candidate Pins', confirmLabel: 'Prune ' + count + ' Pins', danger: true }
          );
          if (!confirmed) return;
          this.pruningLoading = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/prune-pins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(this.buildPrunePayload(false))
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
              this.showToast('Pruned ' + (data.pruned_count || 0) + ' pin(s)', 'success');
              this.prunePreviewResult = null;
              await this.loadActiveFolder(true);
            } else {
              this.showToast(data.message || data.error || 'Pruning failed', 'error');
            }
          } catch (e) {
            this.showToast('Network error during prune: ' + e.message, 'error');
          } finally {
            this.pruningLoading = false;
          }
        }`;
}
