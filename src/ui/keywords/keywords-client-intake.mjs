/**
 * Keywords Client App — Modular Keyword Intake, 4-Source Expansion & Fleet Sync
 */
import { getKeywordsClientIntakeFleetMembers } from './keywords-client-intake-fleet.mjs';
import { getKeywordsClientIntakePreviewMembers } from './keywords-client-intake-preview.mjs';

export function getKeywordsClientIntakeMembers() {
  return `        getInheritedIntakeSerpTopN(folderIdOverride = null) {
          const wsRaw = Number(this.appSettings?.default_serp_top_n || 25);
          const wsDef = Number.isFinite(wsRaw) ? Math.min(50, Math.max(5, Math.round(wsRaw))) : 25;
          const fid = String(folderIdOverride != null ? folderIdOverride : (this.intakeForm?.folder_id || '')).trim();
          const folder = fid ? (this.folders || []).find(f => String(f?.id) === fid) : null;
          const fTop = Number(folder?.serp_top_n);
          return (Number.isFinite(fTop) && fTop >= 5 && fTop <= 50) ? Math.round(fTop) : wsDef;
        },

        _buildDefaultIntakeSettings({ alwaysIncludeHomeFeed = false } = {}) {
          const et = this.appSettings?.extraction_targets || {};
          const surfaces = {
            search: et.search?.enabled !== false,
            idea_page: et.idea_page?.enabled !== false,
            boards: et.boards?.enabled !== false,
            ...(alwaysIncludeHomeFeed || et.home_feed !== undefined ? { home_feed: Boolean(et.home_feed?.enabled) } : {})
          };
          const firstFolderId = Array.isArray(this.folders) && this.folders.length > 0 && this.folders[0]?.id ? String(this.folders[0].id) : '';
          const folderId = this.activeFolderId ? String(this.activeFolderId) : firstFolderId;
          const rawCapsuleMode = String(this.appSettings?.default_capsule_mode || '').trim();
          const capsuleMode = rawCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
          return {
            folder_id: folderId,
            serp_top_n: this.getInheritedIntakeSerpTopN(folderId),
            serp_top_n_override: false,
            capsule_mode: capsuleMode,
            trackingMode: 'newborn_and_serp',
            run_expansion: true,
            extract_newborn_pins: true,
            guest_only_discovery: Boolean(this.appSettings?.guest_only_discovery),
            surfaces
          };
        },

        _abortPendingIntakeExpansionPreview() {
          if (this._intakeExpansionAbortCtrl && typeof this._intakeExpansionAbortCtrl.abort === 'function') {
            try { this._intakeExpansionAbortCtrl.abort(); } catch (_) {}
          }
          this._intakeExpansionAbortCtrl = null;
          this._intakeExpansionReqSeq = (this._intakeExpansionReqSeq || 0) + 1;
          this.intakeExpansionLoading = false;
        },

        openIntakeModal(prefill = '') {
          this._abortPendingIntakeExpansionPreview();
          this._intakeIdem = null;
          this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows([]) : [];
          this.intakeExpansionSourceTab = 'all';
          this._intakeRunExpansionManual = false;
          if (prefill) this.intakeForm.keywordsText = String(prefill).trim();
          const defaults = this._buildDefaultIntakeSettings({ alwaysIncludeHomeFeed: true });
          this.intakeForm.folder_id = defaults.folder_id;
          this.intakeForm.serp_top_n = defaults.serp_top_n;
          this.intakeForm.serp_top_n_override = false;
          this.intakeForm.capsule_mode = defaults.capsule_mode;
          this.intakeForm.trackingMode = defaults.trackingMode;
          this.intakeForm.run_expansion = defaults.run_expansion;
          this.intakeForm.extract_newborn_pins = defaults.extract_newborn_pins;
          this.intakeForm.guest_only_discovery = defaults.guest_only_discovery;
          this.intakeForm.surfaces = { ...defaults.surfaces };
          this.isIntakeModalOpen = true;
          if (!this._fullSettingsLoaded && typeof this.fetchSettings === 'function') {
            this.fetchSettings({ requireFull: true }).catch(() => {});
          }
          if (this._foldersListPartial && typeof this.ensureFoldersListLoaded === 'function') {
            this.ensureFoldersListLoaded();
          }
        },

        closeIntakeModal() {
          if (this.intakeSubmitting || this.isCreateFolderModalOpen) return;
          this._abortPendingIntakeExpansionPreview();
          this.isIntakeModalOpen = false;
        },

        _getParsedIntakeState() {
          const raw = String(this.intakeForm?.keywordsText || '');
          if (this._parsedIntakeTextCache === raw && this._parsedIntakeSetCache) {
            return { list: this._parsedIntakeListCache, set: this._parsedIntakeSetCache };
          }
          const parts = raw.split(/[\\r\\n,]+/).map(s => s.trim()).filter(Boolean);
          const seen = new Set();
          const out = [];
          for (const p of parts) {
            const key = p.toLowerCase();
            if (!seen.has(key)) { seen.add(key); out.push(p); }
          }
          this._parsedIntakeTextCache = raw;
          this._parsedIntakeListCache = out;
          this._parsedIntakeSetCache = seen;
          return { list: out, set: seen };
        },

        getParsedIntakeKeywords() { return this._getParsedIntakeState().list; },

        getIntakeActiveSurfacesCount() {
          const s = this.intakeForm?.surfaces || {};
          return ['search', 'idea_page', 'boards', 'home_feed'].filter(k => Boolean(s[k])).length;
        },

        isIntakeFormSubmittable() {
          const list = this.getParsedIntakeKeywords();
          if (list.length === 0 || list.length > 500) return false;
          if (!String(this.intakeForm?.folder_id || '').trim()) return false;
          if (this.intakeForm?.extract_newborn_pins && this.getIntakeActiveSurfacesCount() === 0) return false;
          return true;
        },

        onIntakeFolderChange() {
          this.intakeForm.serp_top_n = this.getInheritedIntakeSerpTopN(this.intakeForm.folder_id);
          this.intakeForm.serp_top_n_override = false;
        },

        toggleIntakeSerpTracking(checked) {
          this.intakeForm.trackingMode = checked ? 'newborn_and_serp' : 'newborn_only';
        },

        setIntakeSerpTopN(val) {
          const n = Math.min(50, Math.max(5, Number(val) || 25));
          this.intakeForm.serp_top_n = n;
          this.intakeForm.serp_top_n_override = n !== this.getInheritedIntakeSerpTopN();
        },

        onIntakeCustomSerpTopNInput() {
          const n = Number(this.intakeForm.serp_top_n);
          this.intakeForm.serp_top_n_override = Number.isFinite(n) && Math.round(n) !== this.getInheritedIntakeSerpTopN();
        },

        toggleIntakeSurface(key) {
          if (!this.intakeForm.surfaces) this.intakeForm.surfaces = {};
          this.intakeForm.surfaces[key] = !this.intakeForm.surfaces[key];
        },

${getKeywordsClientIntakePreviewMembers()}

        async submitKeywordIntake() {
          const keywords = this.getParsedIntakeKeywords();
          if (!keywords.length || this.intakeSubmitting) return;
          if (keywords.length > 500) {
            this.showToast('Keyword intake supports up to 500 unique keywords per request (' + keywords.length + ' provided).', 'error');
            return;
          }
          if (!String(this.intakeForm.folder_id || '').trim()) {
            this.showToast('Select or create a destination campaign before launching intake.', 'warning');
            return;
          }
          const extractNewborn = Boolean(this.intakeForm.extract_newborn_pins !== false);
          if (extractNewborn && this.getIntakeActiveSurfacesCount() === 0) {
            this.showToast('Select at least one discovery surface or disable Extract Newborn Pins.', 'warning');
            return;
          }
          this.intakeSubmitting = true;
          try {
            const inheritedTopN = this.getInheritedIntakeSerpTopN();
            const serpTopN = Math.min(50, Math.max(5, Number(this.intakeForm.serp_top_n) || inheritedTopN));
            const isExplicitTopN = Boolean(this.intakeForm.serp_top_n_override) && serpTopN !== inheritedTopN;
            const runSerp = this.intakeForm.trackingMode !== 'newborn_only';
            const rawS = this.intakeForm.surfaces || {};
            const surfaces = { search: Boolean(rawS.search), idea_page: Boolean(rawS.idea_page), boards: Boolean(rawS.boards), home_feed: Boolean(rawS.home_feed) };
            const payload = {
              keywords,
              folder_id: Number(this.intakeForm.folder_id),
              country: this.intakeForm.country || 'US',
              ...(isExplicitTopN ? { serp_top_n: serpTopN } : {}),
              capsule_mode: this.intakeForm.capsule_mode || 'smart_compound',
              guest_only_discovery: Boolean(this.intakeForm.guest_only_discovery),
              run_expansion: Boolean(this.intakeForm.run_expansion),
              run_serp: runSerp,
              extract_newborn_pins: extractNewborn,
              run_newborn: extractNewborn,
              surfaces
            };

            const bodyJson = JSON.stringify(payload);
            const idemKey = (this._intakeIdem && this._intakeIdem.sig === bodyJson)
              ? this._intakeIdem.key
              : (window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('intake') : ('intake_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)));
            this._intakeIdem = { sig: bodyJson, key: idemKey };
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/intake'), {
              method: 'POST',
              timeout: 45000,
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
              body: bodyJson
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet dispatch is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this._intakeIdem = null;

            const notes = [];
            const serpArr = Array.isArray(data?.serp_results) ? data.serp_results : [];
            serpArr.forEach(sr => {
              if (sr?.skipped) notes.push('SERP skipped (' + (sr.reason || 'paused') + ')');
              else if (sr?.error) notes.push('SERP error (' + sr.error + ')');
            });
            if (data?.newborn_run?.skipped) notes.push('Newborn skipped (' + (data.newborn_run.reason || 'paused') + ')');
            else if (data?.newborn_run?.error) notes.push('Newborn error (' + data.newborn_run.error + ')');
            if (Array.isArray(data?.preflight_warnings)) data.preflight_warnings.forEach(w => { if (w) notes.push(String(w)); });
            if (Array.isArray(data?.expansions_summary?.errors) && data.expansions_summary.errors.length > 0) notes.push('Expansion note (' + data.expansions_summary.errors[0] + ')');

            this.isIntakeModalOpen = false;
            this.intakeForm.keywordsText = '';
            this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows([]) : [];
            this.intakeExpansionSourceTab = 'all';
            if (notes.length > 0) {
              this.showToast('Registered ' + keywords.length + ' keyword(s) with notes: ' + notes.join('; '), 'warning');
            } else if (!runSerp && !extractNewborn) {
              this.showToast('Saved ' + keywords.length + ' keyword(s) to Campaign (no crawls queued).', 'info');
            } else {
              this.showToast('Intake queued for ' + keywords.length + ' keyword(s) via background fleet.', 'success');
            }
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            if (payload.folder_id) {
              const sameAsActive = this.activeFolderId && String(payload.folder_id) === String(this.activeFolderId);
              if (typeof this._emitHeaderCountsForFolder === 'function') {
                const countArg = sameAsActive && typeof this._resolvedActiveFolderKeywordCount === 'function' ? this._resolvedActiveFolderKeywordCount() : null;
                this._emitHeaderCountsForFolder(payload.folder_id, countArg, data?.folder || null);
              } else {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: payload.folder_id, refresh: true });
              }
            }
            if (this.selectedKeyword && !this.selectedKeyword.id && this.selectedKeyword.keyword) {
              const targetNorm = String(this.selectedKeyword.keyword || '').trim().toLowerCase();
              const registeredList = Array.isArray(data?.keywords) ? data.keywords : [];
              const refreshedList = Array.isArray(this.keywords) ? this.keywords : [];
              const matched = registeredList.find(k => k?.id && String(k.keyword || '').trim().toLowerCase() === targetNorm)
                || refreshedList.find(k => k?.id && String(k.keyword || '').trim().toLowerCase() === targetNorm);
              if (matched) {
                if (typeof this.selectKeyword === 'function') await this.selectKeyword(matched, false);
                else this.selectedKeyword = { ...this.selectedKeyword, ...matched };
              }
            }
          } catch (err) {
            this.showToast('Intake failed: ' + err.message, 'error');
          } finally {
            this.intakeSubmitting = false;
          }
        },

${getKeywordsClientIntakeFleetMembers()}`;
}
