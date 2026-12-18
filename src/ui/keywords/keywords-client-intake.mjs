/**
 * Keywords Client App — Modular Keyword Intake, 4-Source Expansion & Fleet Sync
 */
export function getKeywordsClientIntakeMembers() {
  return `        _buildDefaultIntakeSettings({ alwaysIncludeHomeFeed = false } = {}) {
          const defaultTopN = Number(this.appSettings?.default_serp_top_n || this.defaultSerpTopN || 25);
          const et = this.appSettings?.extraction_targets || {};
          const surfaces = {
            search: et.search?.enabled !== false,
            idea_page: et.idea_page?.enabled !== false,
            boards: et.boards?.enabled !== false,
            related_pins: Boolean(et.related_pins?.enabled ?? et.related?.enabled),
            ...(alwaysIncludeHomeFeed || et.home_feed !== undefined ? { home_feed: Boolean(et.home_feed?.enabled) } : {})
          };
          const firstFolderId = Array.isArray(this.folders) && this.folders.length > 0 && this.folders[0]?.id ? String(this.folders[0].id) : '';
          return {
            folder_id: this.activeFolderId ? String(this.activeFolderId) : firstFolderId,
            serp_top_n: Math.min(100, Math.max(5, defaultTopN || 25)),
            trackingMode: 'newborn_and_serp',
            run_expansion: true,
            extract_newborn_pins: true,
            enable_related_pins: Boolean(this.appSettings?.pin_graph_rules?.auto_trigger_enabled === true),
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
          this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows([]) : [];
          this.intakeExpansionSourceTab = 'all';
          if (prefill) {
            this.intakeForm.keywordsText = String(prefill).trim();
          }
          const defaults = this._buildDefaultIntakeSettings({ alwaysIncludeHomeFeed: true });
          this.intakeForm.folder_id = defaults.folder_id;
          this.intakeForm.serp_top_n = defaults.serp_top_n;
          this.intakeForm.trackingMode = defaults.trackingMode;
          this.intakeForm.run_expansion = defaults.run_expansion;
          this.intakeForm.extract_newborn_pins = defaults.extract_newborn_pins;
          this.intakeForm.enable_related_pins = defaults.enable_related_pins;
          this.intakeForm.surfaces = { ...defaults.surfaces };
          this.isIntakeModalOpen = true;
        },

        closeIntakeModal() {
          if (this.intakeSubmitting || this.isCreateFolderModalOpen) return;
          this._abortPendingIntakeExpansionPreview();
          this.isIntakeModalOpen = false;
        },

        getParsedIntakeKeywords() {
          const raw = String(this.intakeForm?.keywordsText || '');
          const parts = raw.split(/[\\r\\n,]+/).map(s => s.trim()).filter(Boolean);
          const seen = new Set();
          const out = [];
          for (const p of parts) {
            const key = p.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              out.push(p);
            }
          }
          return out;
        },

        toggleIntakeSerpTracking(checked) {
          this.intakeForm.trackingMode = checked ? 'newborn_and_serp' : 'newborn_only';
        },

        setIntakeSerpTopN(val) {
          const n = Math.min(100, Math.max(5, Number(val) || 25));
          this.intakeForm.serp_top_n = n;
        },

        setIntakeCapsuleMode(mode) {
          this.intakeForm.capsule_mode = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        },

        toggleIntakeSurface(key) {
          if (!this.intakeForm.surfaces) this.intakeForm.surfaces = {};
          this.intakeForm.surfaces[key] = !this.intakeForm.surfaces[key];
        },

        async previewIntakeExpansions() {
          const seeds = this.getParsedIntakeKeywords();
          if (!seeds.length) return;
          this._abortPendingIntakeExpansionPreview();
          const reqSeq = this._intakeExpansionReqSeq;
          const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
          this._intakeExpansionAbortCtrl = ctrl;
          const fetchOpts = ctrl ? { signal: ctrl.signal } : undefined;
          const isStale = () => reqSeq !== this._intakeExpansionReqSeq || Boolean(ctrl && ctrl.signal.aborted);
          const seed = seeds[0];
          const country = this.intakeForm.country || 'US';
          this.intakeExpansionLoading = true;
          try {
            const [expRes, trRes, riRes, taRes] = await Promise.all([
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/expansions?seed_term=' + encodeURIComponent(seed) + '&limit=120'), fetchOpts).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(seed) + '&country=' + encodeURIComponent(country)), fetchOpts).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/related-interests?q=' + encodeURIComponent(seed)), fetchOpts).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/typeahead?q=' + encodeURIComponent(seed)), fetchOpts).catch(() => null)
            ]);
            if (isStale()) return;

            const items = [];
            const seen = new Set();
            const pushCandidate = (term, source, sourceLabel, id = null) => {
              const clean = String(term || '').trim();
              if (!clean) return;
              const k = clean.toLowerCase();
              if (seen.has(k)) return;
              seen.add(k);
              items.push({ key: source + ':' + k, id, term: clean, source, sourceLabel });
            };

            if (expRes && expRes.ok) {
              const d = await expRes.json().catch(() => ({}));
              if (isStale()) return;
              const rows = d.expansions || d.items || [];
              rows.forEach(r => {
                const st = String(r.source_type || r.source || '').toLowerCase();
                if (st.includes('trend')) pushCandidate(r.expanded_keyword || r.term, 'trends', 'Trends', r.id);
                else if (st.includes('interest') || st.includes('pivot')) pushCandidate(r.expanded_keyword || r.term, 'interests', 'Interests', r.id);
                else if (st.includes('guide') || st.includes('capsule')) pushCandidate(r.expanded_keyword || r.term, 'guides', 'Guide', r.id);
                else pushCandidate(r.expanded_keyword || r.term, 'typeahead', 'Typeahead', r.id);
              });
            }

            if (trRes && trRes.ok) {
              const d = await trRes.json().catch(() => ({}));
              if (isStale()) return;
              const td = d.data || d.trends || d;
              (td.related_trends || []).forEach(r => pushCandidate(typeof r === 'string' ? r : (r.term || r.keyword), 'trends', 'Trends'));
              (td.ideas_pivots || []).forEach(p => {
                const rawTerm = typeof p === 'string' ? p : (p.full_name || p.label || '');
                const label = typeof p === 'string' ? p : (p.label || p.full_name || '');
                const formatted = this.intakeForm.capsule_mode === 'raw_capsule' ? label : (rawTerm || (seed + ' ' + label));
                pushCandidate(formatted, 'interests', 'Pivot');
              });
              (td.related_interests || []).forEach(ri => pushCandidate(typeof ri === 'string' ? ri : (ri.annotation || ri.name || ri.term), 'interests', 'Interest'));
            }

            if (riRes && riRes.ok) {
              const d = await riRes.json().catch(() => ({}));
              if (isStale()) return;
              const list = d.related_interests || d.interests || d.items || [];
              list.forEach(ri => pushCandidate(typeof ri === 'string' ? ri : (ri.annotation || ri.name || ri.term || ri.label), 'interests', 'Interest'));
              const guides = d.additions || d.guides || d.ranked_guides || [];
              guides.forEach(g => {
                const lbl = typeof g === 'string' ? g : (g.annotation || g.display_label || g.term || '');
                if (!lbl) return;
                const lowerSeed = seed.toLowerCase();
                const lowerLbl = lbl.toLowerCase();
                const formatted = this.intakeForm.capsule_mode === 'raw_capsule'
                  ? lbl
                  : (lowerLbl.includes(lowerSeed) ? lbl : (seed + ' ' + lbl));
                pushCandidate(formatted, 'guides', 'Guide');
              });
            }

            if (taRes && taRes.ok) {
              const d = await taRes.json().catch(() => ({}));
              if (isStale()) return;
              const sug = d.suggestions || d.items || d.data || [];
              sug.forEach(s => pushCandidate(typeof s === 'string' ? s : (s.term || s.query || s.label), 'typeahead', 'Typeahead'));
            }

            if (isStale()) return;
            this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows(items) : items;
            this.showToast('Loaded ' + items.length + ' expansion suggestions across 4 sources.', 'success');
          } catch (err) {
            if ((err && err.name === 'AbortError') || isStale()) return;
            this.showToast('Expansion preview failed: ' + err.message, 'error');
          } finally {
            if (reqSeq === this._intakeExpansionReqSeq) {
              this.intakeExpansionLoading = false;
              this._intakeExpansionAbortCtrl = null;
            }
          }
        },

        async refreshIntakeTrends() {
          const seeds = this.getParsedIntakeKeywords();
          if (!seeds.length || this.intakeExpansionLoading) return;
          this.intakeExpansionLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/trends/refresh'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ term: seeds[0], country: this.intakeForm.country || 'US' })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 429) {
              const waitSec = data?.retry_after || data?.remaining_seconds;
              throw new Error(waitSec ? ('Rate limit active. Retry in ' + waitSec + 's.') : (data?.message || 'Rate limit active. Please retry shortly.'));
            }
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.intakeExpansionLoading = false;
            await this.previewIntakeExpansions();
          } catch (err) {
            this.intakeExpansionLoading = false;
            this.showToast('Trends refresh failed: ' + err.message, 'error');
          }
        },

        getIntakeExpansionCountBySource(sourceKey) {
          const list = this.intakeExpansionCandidates || [];
          if (sourceKey === 'all') return list.length;
          return list.filter(c => c.source === sourceKey).length;
        },

        getFilteredIntakeExpansions() {
          const list = this.intakeExpansionCandidates || [];
          const tab = this.intakeExpansionSourceTab || 'all';
          if (tab === 'all') return list;
          return list.filter(c => c.source === tab);
        },

        isIntakeExpansionSelected(term) {
          const clean = String(term || '').trim().toLowerCase();
          return this.getParsedIntakeKeywords().some(k => k.toLowerCase() === clean);
        },

        toggleExpansionCandidate(term) {
          const clean = String(term || '').trim();
          if (!clean) return;
          const current = this.getParsedIntakeKeywords();
          const exists = current.some(k => k.toLowerCase() === clean.toLowerCase());
          const next = exists
            ? current.filter(k => k.toLowerCase() !== clean.toLowerCase())
            : [...current, clean];
          this.intakeForm.keywordsText = next.join('\\n');
        },

        async routeExpansionIds(expansionIds, routingStatus) {
          if (!Array.isArray(expansionIds) || !expansionIds.length) return;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/expansions/route'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                expansion_ids: expansionIds,
                routing_status: routingStatus,
                folder_id: this.intakeForm.folder_id ? Number(this.intakeForm.folder_id) : null
              })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            if (routingStatus === 'dismissed') {
              const kept = this.intakeExpansionCandidates.filter(c => !expansionIds.includes(c.id));
              this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows(kept) : kept;
            }
            this.showToast('Expansion routing updated.', 'success');
          } catch (err) {
            this.showToast('Expansion routing failed: ' + err.message, 'error');
          }
        },

        async submitKeywordIntake() {
          const keywords = this.getParsedIntakeKeywords();
          if (!keywords.length || this.intakeSubmitting) return;
          if (keywords.length > 500) {
            this.showToast('Keyword intake supports up to 500 unique keywords per request (' + keywords.length + ' provided).', 'error');
            return;
          }
          this.intakeSubmitting = true;
          try {
            const serpTopN = Math.min(100, Math.max(5, Number(this.intakeForm.serp_top_n) || 25));
            const runSerp = this.intakeForm.trackingMode !== 'newborn_only';
            const extractNewborn = Boolean(this.intakeForm.extract_newborn_pins !== false);
            const payload = {
              keywords,
              folder_id: this.intakeForm.folder_id ? Number(this.intakeForm.folder_id) : null,
              country: this.intakeForm.country || 'US',
              serp_top_n: serpTopN,
              capsule_mode: this.intakeForm.capsule_mode || 'smart_compound',
              execution_mode: 'fleet',
              run_expansion: Boolean(this.intakeForm.run_expansion),
              run_serp: runSerp,
              extract_newborn_pins: extractNewborn,
              run_newborn: extractNewborn,
              enable_related_pins: Boolean(this.intakeForm.enable_related_pins),
              surfaces: this.intakeForm.surfaces || {},
              pin_graph_rules: this.appSettings?.pin_graph_rules || undefined
            };

            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/intake'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet dispatch is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));

            const notes = [];
            const serpArr = Array.isArray(data?.serp_results) ? data.serp_results : [];
            serpArr.forEach(sr => {
              if (sr?.skipped) notes.push('SERP skipped (' + (sr.reason || 'paused') + ')');
              else if (sr?.error) notes.push('SERP error (' + sr.error + ')');
            });
            if (data?.newborn_run?.skipped) notes.push('Newborn skipped (' + (data.newborn_run.reason || 'paused') + ')');
            else if (data?.newborn_run?.error) notes.push('Newborn error (' + data.newborn_run.error + ')');
            if (Array.isArray(data?.expansions_summary?.errors) && data.expansions_summary.errors.length > 0) {
              notes.push('Expansion note (' + data.expansions_summary.errors[0] + ')');
            }

            this.isIntakeModalOpen = false;
            this.intakeForm.keywordsText = '';
            this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows([]) : [];
            this.intakeExpansionSourceTab = 'all';
            if (notes.length > 0) {
              this.showToast('Registered ' + keywords.length + ' keyword(s) with notes: ' + notes.join('; '), 'warning');
            } else {
              this.showToast('Intake queued for ' + keywords.length + ' keyword(s) via background fleet.', 'success');
            }
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            if (payload.folder_id) {
              const sameAsActive = this.activeFolderId && String(payload.folder_id) === String(this.activeFolderId);
              if (typeof this._emitHeaderCountsForFolder === 'function') {
                this._emitHeaderCountsForFolder(payload.folder_id, sameAsActive ? (this.keywords || []).length : null, data?.folder || null);
              } else {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: payload.folder_id, refresh: true });
              }
            }
            // S6-3: Rehydrate untracked /keywords/:slug route once the active keyword is tracked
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

        async trackNewKeyword(term) {
          if (this.intakeSubmitting) return;
          const clean = String(term || '').trim();
          if (!clean) return;
          const defaults = this._buildDefaultIntakeSettings();
          this.intakeForm.keywordsText = clean;
          this.intakeForm.folder_id = defaults.folder_id;
          this.intakeForm.trackingMode = defaults.trackingMode;
          this.intakeForm.run_expansion = defaults.run_expansion;
          this.intakeForm.extract_newborn_pins = defaults.extract_newborn_pins;
          this.intakeForm.serp_top_n = defaults.serp_top_n;
          this.intakeForm.enable_related_pins = defaults.enable_related_pins;
          this.intakeForm.surfaces = { ...defaults.surfaces };
          await this.submitKeywordIntake();
        },

        async rescanActiveKeyword(force = true) {
          if (!this.selectedKeyword?.id) return;
          await this.rescanKeyword(this.selectedKeyword.id, force);
        },

        async rescanKeyword(id, force = true) {
          if (!id || this.syncingKeywordId === id) return;
          this.syncingKeywordId = id;
          const kwObj = this.keywords.find(k => k.id === id) || this.selectedKeyword;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/sync'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                keyword_id: id,
                keyword: kwObj?.keyword || '',
                force: Boolean(force),
                execution_mode: 'fleet'
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet sync is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (!res.ok && res.status !== 202) {
              throw new Error(data.error || data.message || ('HTTP ' + res.status));
            }
            if (res.status === 202 || data?.queued || data?.dispatched || data?.execution_mode === 'fleet') {
              this.showToast('Background fleet sync queued for "' + this.decodeText(kwObj?.keyword || 'keyword') + '".', 'success');
            } else {
              this.showToast('Sync completed.', 'success');
            }
            await this.fetchKeywords(true);
            if (this.viewModeLevel === 'serp_studio' && this.selectedKeyword?.id === id) {
              await this.selectKeyword(this.selectedKeyword, false);
            }
          } catch (err) {
            this.showToast('Sync failed: ' + err.message, 'error');
          } finally {
            this.syncingKeywordId = null;
          }
        },

        openFleetDispatchModal(target = null) {
          let kwObj = null;
          if (typeof target === 'object' && target !== null) {
            kwObj = target;
          } else if (typeof target === 'string' && target) {
            kwObj = this.keywords.find(k => String(k.keyword || '').toLowerCase() === target.toLowerCase()) || { keyword: target };
          } else if (this.viewModeLevel === 'serp_studio') {
            kwObj = this.selectedKeyword;
          }
          this.fleetDispatchTargetKeyword = kwObj?.keyword || '';
          this.fleetDispatchHarvestSerp = true;
          this.fleetDispatchMaxPins = Number(kwObj?.target_pin_count || this.appSettings?.default_serp_top_n || 25);
          this.isFleetDispatchModalOpen = true;
        },

        onFleetTargetKeywordChange() {
          const fallbackTopN = Number(this.appSettings?.default_serp_top_n || 25);
          if (!this.fleetDispatchTargetKeyword) {
            this.fleetDispatchMaxPins = fallbackTopN;
            return;
          }
          const kw = this.keywords.find(k => String(k.keyword || '').toLowerCase() === this.fleetDispatchTargetKeyword.toLowerCase());
          this.fleetDispatchMaxPins = Number(kw?.target_pin_count || fallbackTopN);
        },

        async executeFleetDispatch() {
          this.isWorkflowDispatching = true;
          this.isFleetDispatchModalOpen = false;
          this.showToast('Dispatching background fleet sync...', 'info');
          try {
            const targetKw = this.fleetDispatchTargetKeyword || '';
            const targetPins = String(this.fleetDispatchMaxPins || this.selectedKeyword?.target_pin_count || this.appSettings?.default_serp_top_n || 25);
            const scopedFolderId = (!targetKw && this.activeFolderId) ? String(this.activeFolderId) : '';
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/dispatch-workflow'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                target_keyword: targetKw,
                keyword: targetKw,
                ...(scopedFolderId ? { folder_id: scopedFolderId } : {}),
                max_pins: targetPins,
                max_serp_pins: targetPins,
                enable_serp_harvest: this.fleetDispatchHarvestSerp ? 'true' : 'false'
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet dispatch is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (res.ok && data?.success) {
              this.showToast('Background fleet sync dispatched.', 'success');
            } else {
              this.showToast('Dispatch note: ' + (data.message || data.error || 'Background fleet dispatch unavailable'), 'error');
            }
          } catch (err) {
            this.showToast('Fleet dispatch failed: ' + err.message, 'error');
          } finally {
            this.isWorkflowDispatching = false;
          }
        }`;
}
