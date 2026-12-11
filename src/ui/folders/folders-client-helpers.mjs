/**
 * Campaign Folders Client App — Campaign CRUD, Shortlink & Visual Feed Mixin
 * Inherits `formatNumber`, `formatUniversalAge`, and visual feed handlers from `window.PAE`.
 */
export function getFoldersClientHelperMembers() {
  return `        ...window.PAE.createVisualFeedMixin(),

        async createFolder() {
          if (!this.newFolderName.trim()) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: this.newFolderName.trim(),
                description: this.newFolderDesc.trim(),
                color: this.newFolderColor,
                icon: 'folder'
              })
            });
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.openNewFolderModal = false;
              this.newFolderName = '';
              this.newFolderDesc = '';
              this.showToast('Campaign created', 'success');
              if (data.folder?.id) {
                window.location.href = '/campaigns/' + data.folder.id;
              } else {
                await this.loadFolders();
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to create campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error creating campaign: ' + e.message, 'error');
          }
        },

        confirmDeleteFolder(id) {
          this.deleteModalFolderId = id;
        },

        async executeDeleteFolder() {
          const id = this.deleteModalFolderId;
          if (!id) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + id, { method: 'DELETE' });
            if (res.ok) {
              this.foldersList = this.foldersList.filter((f) => String(f.id) !== String(id));
              this.deleteModalFolderId = null;
              this.showToast('Campaign deleted', 'success');
              if (String(this.activeFolderId) === String(id)) {
                window.location.href = '/campaigns';
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to delete campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error deleting campaign: ' + e.message, 'error');
          }
        },

        async resolveShortlinkSearch(url) {
          if (!url) return;
          try {
            const res = await window.apiFetch('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url), { timeout: 8000 });
            if (!res.ok) return;
            const data = await res.json().catch(() => ({}));
            if (data?.success && data.pin_id) {
              this.searchQuery = String(data.pin_id);
              this.showToast('Resolved pin.it shortlink to Pin #' + data.pin_id, 'success');
            }
          } catch (_) {}
        },

        scrollToSection(id) {
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
              if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth' });
            });
          }
        },

        campTaxVelCls(v) { return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'; },
        campTaxPillCls(active) { return active ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'; },
        radioBtnCls(active) { return active ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        windowDeltaCls(val, allowAll = true) { if (val === null || val === undefined) return 'text-slate-500 dark:text-slate-400'; return ((!allowAll || this.selectedTimeWindow !== 'all') && Number(val) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'; },
        pinHref(pinId) { const fid = this.activeFolder?.id || this.activeFolderId || ''; return '/pin/' + encodeURIComponent(String(pinId || '')) + (fid ? ('?folder_id=' + encodeURIComponent(String(fid))) : ''); },
        vaLabel(va) { return (typeof va === 'object' && va !== null) ? String(va.name || va.tag || va.label || va.term || '') : String(va || ''); },
        scopePinCount(key) {
          const s = this.crossoverData?.summary || {}; const pins = this.crossoverData?.all_pins || [];
          const pick = (sv, fn) => this.formatNumber(sv ?? pins.filter(fn).length);
          if (key === 'all') return this.formatNumber(s.total_unique_pins ?? pins.length);
          if (key === 'active_only') return pick(s.active_pins_count, (p) => p.has_active_rank);
          if (key === 'vault_only') return pick(s.vault_pins_count, (p) => !p.has_active_rank && p.has_vault_rank);
          if (key === 'tracked_only') return pick(s.tracked_only_pins_count, (p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin);
          if (key === 'super_only') return pick(s.super_pins_count, (p) => p.is_super_pin || (p.overlap_count || 0) >= 2);
          if (key === 'newborn_only') return pick(s.newborn_pins_count, (p) => p.is_newborn_tracked);
          if (key === 'related_only') return pick(s.related_pins_count, (p) => (p.tracked_sources || []).includes('related'));
          return '0';
        },
        applyMatrixFilter(item, tabOverride = 'anchors') {
          if (!item) return;
          const tab = String(tabOverride || 'anchors');
          const tagText = String(item.label || item.tag || item.raw_tag || item.term || '').trim();
          const tags = Array.isArray(item.tags) && item.tags.length ? item.tags : (tagText ? [tagText] : []);
          const badgeMap = { pairs: '2-Tag Pair', triplets: '3-Tag Triplet', bridges: 'Visual Bridge', modifiers: 'Intent Modifier' };
          this.activeMatrixFilter = { type: tab, badge: badgeMap[tab] || 'Visual Tag', label: tagText || tags.join(' + '), item: { ...item, tags, tag: tags[0] || tagText, term: tagText } };
          this.currentPage = 1; this._pinsCacheKey = ''; this.scrollToSection('pins-table-section');
        },
        clearMatrixFilter() { this.activeMatrixFilter = null; this.currentPage = 1; this._pinsCacheKey = ''; },
        pinMatchesMatrixItem(pin, item, tabOverride = 'anchors') {
          if (!pin || !item) return false;
          const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
          const pinTags = new Set();
          for (const ct of (Array.isArray(pin.canonical_tags) ? pin.canonical_tags : [])) { const s = norm(ct); if (s) pinTags.add(s); }
          for (const va of (Array.isArray(pin.visual_annotations) ? pin.visual_annotations : [])) { const s = norm(this.vaLabel(va)); if (s) pinTags.add(s); }
          const tab = String(tabOverride || 'anchors');
          if (tab === 'modifiers' || tab === 'guided') {
            const blob = ' ' + Array.from(pinTags).join('  ') + '  ' + norm(pin.title) + '  ' + norm(pin.seo_title) + ' ';
            const term = norm(item.term || item.label || item.tag);
            return Boolean(term && blob.includes(' ' + term + ' '));
          }
          const req = (Array.isArray(item.tags) && item.tags.length ? item.tags : [item.raw_tag || item.tag || item.label]).map((t) => norm(t)).filter(Boolean);
          return req.length > 0 && req.every((t) => pinTags.has(t));
        }`;
}
