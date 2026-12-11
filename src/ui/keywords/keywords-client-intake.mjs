/**
 * Keywords Client App — Modular Keyword Intake, 4-Source Expansion & Fleet Sync
 */
export function getKeywordsClientIntakeMembers() {
  return `        openIntakeModal(prefill = '') {
          if (prefill) {
            this.intakeForm.keywordsText = String(prefill).trim();
          }
          this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : '';
          const defaultTopN = Number(this.appSettings?.default_serp_top_n || 25);
          this.intakeForm.serp_top_n = Math.min(100, Math.max(5, defaultTopN || 25));
          this.intakeForm.trackingMode = 'newborn_and_serp';
          this.intakeForm.run_expansion = true;
          this.intakeForm.extract_newborn_pins = true;
          this.intakeForm.enable_related_pins = Boolean(this.appSettings?.pin_graph_rules?.auto_trigger_enabled === true);
          const et = this.appSettings?.extraction_targets || {};
          this.intakeForm.surfaces = {
            search: et.search?.enabled !== false,
            idea_page: et.idea_page?.enabled !== false,
            boards: et.boards?.enabled !== false,
            related_pins: Boolean(et.related_pins?.enabled ?? et.related?.enabled),
            home_feed: Boolean(et.home_feed?.enabled)
          };
          this.isIntakeModalOpen = true;
        },

        closeIntakeModal() {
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
          if (!seeds.length || this.intakeExpansionLoading) return;
          const seed = seeds[0];
          const country = this.intakeForm.country || 'US';
          this.intakeExpansionLoading = true;
          try {
            const [expRes, trRes, riRes, taRes] = await Promise.all([
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/expansions?seed_term=' + encodeURIComponent(seed) + '&limit=120')).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(seed) + '&country=' + encodeURIComponent(country))).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/related-interests?q=' + encodeURIComponent(seed))).catch(() => null),
              (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/typeahead?q=' + encodeURIComponent(seed))).catch(() => null)
            ]);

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
              const sug = d.suggestions || d.items || d.data || [];
              sug.forEach(s => pushCandidate(typeof s === 'string' ? s : (s.term || s.query || s.label), 'typeahead', 'Typeahead'));
            }

            this.intakeExpansionCandidates = items;
            this.showToast('Loaded ' + items.length + ' expansion suggestions across 4 sources.', 'success');
          } catch (err) {
            this.showToast('Expansion preview failed: ' + err.message, 'error');
          } finally {
            this.intakeExpansionLoading = false;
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
              this.intakeExpansionCandidates = this.intakeExpansionCandidates.filter(c => !expansionIds.includes(c.id));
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
            this.intakeExpansionCandidates = [];
            if (notes.length > 0) {
              this.showToast('Registered ' + keywords.length + ' keyword(s) with notes: ' + notes.join('; '), 'warning');
            } else {
              this.showToast('Intake queued for ' + keywords.length + ' keyword(s) via background fleet.', 'success');
            }
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
          } catch (err) {
            this.showToast('Intake failed: ' + err.message, 'error');
          } finally {
            this.intakeSubmitting = false;
          }
        },

        async trackNewKeyword(term) {
          const clean = String(term || '').trim();
          if (!clean) return;
          const defaultTopN = Number(this.defaultSerpTopN || this.appSettings?.default_serp_top_n || 25);
          this.intakeForm.keywordsText = clean;
          this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : '';
          this.intakeForm.trackingMode = 'newborn_and_serp';
          this.intakeForm.run_expansion = true;
          this.intakeForm.extract_newborn_pins = true;
          this.intakeForm.serp_top_n = Math.min(100, Math.max(5, defaultTopN || 25));
          this.intakeForm.enable_related_pins = false;
          this.intakeForm.surfaces = {
            search: true,
            boards: true,
            idea_page: true,
            related_pins: false
          };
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
