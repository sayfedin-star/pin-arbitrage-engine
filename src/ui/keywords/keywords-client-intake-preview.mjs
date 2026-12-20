/**
 * Keywords Client App — 4-Source Expansion Preview & Live Capsule Formatting
 * Composed into `getKeywordsClientIntakeMembers()` so `client-assets.mjs` requires zero edits.
 */
export function getKeywordsClientIntakePreviewMembers() {
  return `        _formatIntakeCapsuleTerm(rawTerm, rawLabel, seed, mode) {
          const cleanRaw = String(rawTerm || '').trim();
          const cleanLbl = String(rawLabel || '').trim();
          const cleanSeed = String(seed || '').trim();
          const lowerSeed = cleanSeed.toLowerCase();
          if (mode === 'raw_capsule') {
            if (cleanLbl) return cleanLbl;
            if (lowerSeed && cleanRaw.toLowerCase().startsWith(lowerSeed + ' ')) return cleanRaw.slice(cleanSeed.length).trim() || cleanRaw;
            return cleanRaw;
          }
          if (cleanRaw && (!lowerSeed || cleanRaw.toLowerCase().includes(lowerSeed))) return cleanRaw;
          const base = cleanLbl || cleanRaw;
          if (!base) return '';
          if (!lowerSeed || base.toLowerCase().includes(lowerSeed)) return base;
          return (cleanSeed + ' ' + base).trim();
        },

        setIntakeCapsuleMode(mode) {
          const clean = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
          this.intakeForm.capsule_mode = clean;
          if (!Array.isArray(this.intakeExpansionCandidates) || this.intakeExpansionCandidates.length === 0) return;
          const seen = new Set();
          const reformatted = [];
          for (const item of this.intakeExpansionCandidates) {
            const term = item.isCapsule
              ? this._formatIntakeCapsuleTerm(item.rawTerm, item.rawLabel, item.seed, clean)
              : item.term;
            const k = String(term || '').trim().toLowerCase();
            if (!k || seen.has(k)) continue;
            seen.add(k);
            reformatted.push({ ...item, key: item.source + ':' + k, term });
          }
          this.intakeExpansionCandidates = typeof this._freezeRows === 'function' ? this._freezeRows(reformatted) : reformatted;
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
          const capMode = this.intakeForm.capsule_mode || 'smart_compound';
          this.intakeExpansionLoading = true;
          try {
            const apiFetch = window.PAE?.apiFetch || window.apiFetch;
            const [expRes, trRes, riRes, taRes] = await Promise.all([
              apiFetch(this.getApiUrl('/api/keywords/expansions?seed_term=' + encodeURIComponent(seed) + '&limit=120'), fetchOpts).catch(() => null),
              apiFetch(this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(seed) + '&country=' + encodeURIComponent(country)), fetchOpts).catch(() => null),
              apiFetch(this.getApiUrl('/api/keywords/related-interests?q=' + encodeURIComponent(seed)), fetchOpts).catch(() => null),
              apiFetch(this.getApiUrl('/api/keywords/typeahead?q=' + encodeURIComponent(seed)), fetchOpts).catch(() => null)
            ]);
            if (isStale()) return;

            const items = [];
            const seen = new Set();
            const pushCandidate = (term, source, sourceLabel, id = null, meta = null) => {
              const isCapsule = Boolean(meta?.isCapsule);
              const formatted = isCapsule
                ? this._formatIntakeCapsuleTerm(meta?.rawTerm ?? term, meta?.rawLabel ?? '', seed, capMode)
                : String(term || '').trim();
              if (!formatted) return;
              const k = formatted.toLowerCase();
              if (seen.has(k)) return;
              seen.add(k);
              items.push({
                key: source + ':' + k, id, term: formatted, source, sourceLabel, isCapsule,
                rawTerm: isCapsule ? String(meta?.rawTerm ?? term ?? '').trim() : formatted,
                rawLabel: isCapsule ? String(meta?.rawLabel ?? '').trim() : '',
                seed
              });
            };

            if (expRes && expRes.ok) {
              const d = await expRes.json().catch(() => ({}));
              if (isStale()) return;
              (d.expansions || d.items || []).forEach(r => {
                const st = String(r.source_type || r.source || '').toLowerCase();
                const kw = r.expanded_keyword || r.term;
                if (st.includes('trend')) pushCandidate(kw, 'trends', 'Trends', r.id);
                else if (st.includes('interest') || st.includes('pivot')) pushCandidate(kw, 'interests', st.includes('pivot') ? 'Pivot' : 'Interests', r.id, { isCapsule: st.includes('pivot'), rawTerm: kw, rawLabel: r.raw_label || '' });
                else if (st.includes('guide') || st.includes('capsule')) pushCandidate(kw, 'guides', 'Guide', r.id, { isCapsule: true, rawTerm: kw, rawLabel: r.raw_label || '' });
                else pushCandidate(kw, 'typeahead', 'Typeahead', r.id);
              });
            }

            if (trRes && trRes.ok) {
              const d = await trRes.json().catch(() => ({}));
              if (isStale()) return;
              const td = d.data || d.trends || d;
              (td.related_trends || []).forEach(r => pushCandidate(typeof r === 'string' ? r : (r.term || r.keyword), 'trends', 'Trends'));
              (td.ideas_pivots || []).forEach(p => {
                const rawTerm = typeof p === 'string' ? p : (p.full_name || p.label || '');
                const rawLabel = typeof p === 'string' ? p : (p.label || p.full_name || '');
                pushCandidate(rawTerm, 'interests', 'Pivot', null, { isCapsule: true, rawTerm, rawLabel });
              });
              (td.related_interests || []).forEach(ri => pushCandidate(typeof ri === 'string' ? ri : (ri.annotation || ri.name || ri.term), 'interests', 'Interest'));
            }

            if (riRes && riRes.ok) {
              const d = await riRes.json().catch(() => ({}));
              if (isStale()) return;
              (d.related_interests || d.interests || d.items || []).forEach(ri => pushCandidate(typeof ri === 'string' ? ri : (ri.annotation || ri.name || ri.term || ri.label), 'interests', 'Interest'));
              (d.additions || []).forEach(p => {
                const lbl = typeof p === 'string' ? p : (p.display_label || p.annotation || p.label || p.term || '');
                const full = typeof p === 'string' ? '' : (p.full_name || '');
                if (lbl || full) pushCandidate(full || lbl, 'interests', 'Pivot', null, { isCapsule: true, rawTerm: full || lbl, rawLabel: lbl });
              });
              (d.guides || d.ranked_guides || []).forEach(g => {
                const lbl = typeof g === 'string' ? g : (g.annotation || g.display_label || g.term || '');
                if (lbl) pushCandidate(lbl, 'guides', 'Guide', null, { isCapsule: true, rawTerm: lbl, rawLabel: lbl });
              });
            }

            if (taRes && taRes.ok) {
              const d = await taRes.json().catch(() => ({}));
              if (isStale()) return;
              (d.suggestions || d.items || d.data || []).forEach(s => pushCandidate(typeof s === 'string' ? s : (s.term || s.query || s.label), 'typeahead', 'Typeahead'));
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
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/trends/refresh'), {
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
          return Boolean(clean) && this._getParsedIntakeState().set.has(clean);
        },

        toggleExpansionCandidate(term) {
          const clean = String(term || '').trim();
          if (!clean) return;
          const { list: current, set } = this._getParsedIntakeState();
          const lower = clean.toLowerCase();
          const exists = set.has(lower);
          if (!exists && current.length >= 500) {
            this.showToast('Maximum 500 unique keywords allowed per intake batch.', 'warning');
            return;
          }
          const next = exists ? current.filter(k => k.toLowerCase() !== lower) : [...current, clean];
          this.intakeForm.keywordsText = next.join('\\n');
          if (!exists && !this._intakeRunExpansionManual && this.intakeForm.run_expansion) {
            this.intakeForm.run_expansion = false;
          }
        },

        async routeExpansionIds(expansionIds, routingStatus) {
          if (!Array.isArray(expansionIds) || !expansionIds.length) return;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/expansions/route'), {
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
        },`;
}
