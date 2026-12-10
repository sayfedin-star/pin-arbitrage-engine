/**
 * Shared Master-Detail Visual Annotations & Intent Matrix — Client Alpine Mixin (< 265 LOC)
 * Host adapter: `getSharedMatrixDataSource()` -> `{ context, loading, lastUpdatedAt, tabs: [{ key, label, rows }], fetchInspectorPins? }`.
 * Optional host hooks: `onSharedMatrixTreeClick(tree)`, `onSharedMatrixFilterPattern(row)`.
 */
const ALLOWED_SORTS = new Set(['velocity', 'frequency', 'volume', 'saves']);

export function getVisualAnnotationsMatrixClientMembers(options = {}) {
  const defaultTab = String(options.defaultTab || 'pairs').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'pairs';
  const rawSort = String(options.defaultSort || 'velocity').trim().toLowerCase();
  const defaultSort = ALLOWED_SORTS.has(rawSort) ? rawSort : 'velocity';

  return `        sharedMatrixTab: '${defaultTab}', sharedMatrixSort: '${defaultSort}', sharedMatrixSearch: '',
        sharedMatrixTreeFilter: '', sharedMatrixSelectedKey: '', sharedMatrixInspectorPins: [],
        sharedMatrixInspectorLoading: false, _sharedMatrixReqSeq: 0,

        _sharedMatrixSource() {
          const src = typeof this.getSharedMatrixDataSource === 'function' ? this.getSharedMatrixDataSource() : null;
          return (src && typeof src === 'object') ? src : { context: '', loading: false, lastUpdatedAt: null, tabs: [] };
        },
        sharedMatrixDecode(val) {
          if (val === null || val === undefined) return '';
          if (typeof this.decodeText === 'function') return this.decodeText(String(val));
          return (typeof window !== 'undefined' && window.PAE?.decodeHtmlEntities) ? window.PAE.decodeHtmlEntities(String(val)) : String(val);
        },
        sharedMatrixIsValidPinId(pinId) { return /^\\d{10,30}$/.test(String(pinId ?? '').trim()); },
        sharedMatrixIsInternalPin(pin) { return Boolean(pin && this.sharedMatrixIsValidPinId(pin.pin_id) && pin.has_dossier !== false); },
        sharedMatrixPinTarget(pin) { return this.sharedMatrixIsInternalPin(pin) ? null : '_blank'; },
        sharedMatrixPinRel(pin) { return this.sharedMatrixIsInternalPin(pin) ? null : 'noopener noreferrer'; },
        sharedMatrixHasFilterAction() { return typeof this.onSharedMatrixFilterPattern === 'function'; },
        sharedMatrixApplyFilter(row) { if (row && typeof this.onSharedMatrixFilterPattern === 'function') this.onSharedMatrixFilterPattern(row); },
        sharedMatrixPinBadge(pin) {
          if (!pin || typeof pin !== 'object') return '';
          return (pin.rank_position !== null && pin.rank_position !== undefined && pin.rank_position !== '') ? ('#' + pin.rank_position) : String(pin.surface_badge || pin.surface || '').trim();
        },
        sharedMatrixTreeLeaf(tree) {
          const clean = this.sharedMatrixDecode(tree || '').trim();
          if (clean === '__standalone__') return 'Standalone Interests';
          const parts = clean ? clean.split(/\\s*>\\s*/).filter(Boolean) : [];
          return parts.length ? parts[parts.length - 1] : clean;
        },
        sharedMatrixFilterLabel(tree) { return typeof this.taxBranchLabel === 'function' ? this.taxBranchLabel(tree) : this.sharedMatrixTreeLeaf(tree); },
        sharedMatrixRowIsStandalone(row) { return Boolean(row && typeof row === 'object' && (typeof this.taxIsStandaloneRow === 'function' ? this.taxIsStandaloneRow(row) : row.is_standalone === true)); },
        sharedMatrixTreeTrail(row) {
          if (!row || typeof row !== 'object' || this.sharedMatrixRowIsStandalone(row)) return '';
          if (typeof this.taxBreadcrumbSegments === 'function') return this.taxBreadcrumbSegments(row).map((s) => s.name).join(' › ');
          const raw = this.sharedMatrixDecode(row.parent_branch || row.category_tree || '').trim();
          return raw ? raw.split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean).join(' › ') : '';
        },
        sharedMatrixRowTreeTarget(row) {
          if (!row || typeof row !== 'object') return '';
          if (this.sharedMatrixRowIsStandalone(row)) return '__standalone__';
          if (typeof this.taxBreadcrumbSegments === 'function') {
            const segs = this.taxBreadcrumbSegments(row);
            if (segs.length) return segs[segs.length - 1].branch_path;
          }
          return String(row.parent_branch || row.category_tree || '').trim();
        },
        sharedMatrixTabCls(key) {
          return this.sharedMatrixTab === key ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold border-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100';
        },
        sharedMatrixTabBadgeCls(key) { return this.sharedMatrixTab === key ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'; },
        sharedMatrixRowCls(row) { return this.sharedMatrixSel?.key === row?.key ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-900/60'; },
        sharedMatrixVolCls(row) {
          return this.sharedMatrixVolumeIsMapped(row?.search_volume, row?.taxonomy_status) ? 'text-xs font-semibold text-slate-900 dark:text-slate-100' : 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400';
        },
        sharedMatrixVelCls(v) {
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
        },
        sharedMatrixTreeCls(target) {
          return this.sharedMatrixTreeFilter === target ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-400';
        },
        sharedMatrixFormatCount(val) {
          if (val === null || val === undefined || val === '') return '—';
          const num = Number(val);
          return Number.isFinite(num) ? Math.round(num).toLocaleString('en-US') : '—';
        },
        sharedMatrixVolumeIsMapped(vol, status) {
          if (vol === null || vol === undefined || vol === '') return false;
          const n = Number(vol);
          return Number.isFinite(n) && n >= 0 && (n > 0 || String(status || '').trim().toLowerCase() === 'mapped');
        },
        sharedMatrixToggleTagSearch(tag) {
          const clean = this.sharedMatrixDecode(tag || '').trim();
          if (!clean) return;
          this.sharedMatrixSearch = String(this.sharedMatrixSearch || '').trim().toLowerCase() === clean.toLowerCase() ? '' : clean;
          this.syncSharedMatrixSelection();
        },
        sharedMatrixPinHref(pin) {
          if (!pin || typeof pin !== 'object') return '#';
          const cleanId = String(pin.pin_id ?? '').trim();
          if (this.sharedMatrixIsInternalPin(pin)) {
            const fid = this.activeFolderId ?? this.activeFolder?.id ?? '';
            return '/pin/' + encodeURIComponent(cleanId) + ((fid !== '' && fid !== null && fid !== undefined) ? ('?folder_id=' + encodeURIComponent(String(fid))) : '');
          }
          if (this.sharedMatrixIsValidPinId(cleanId)) return 'https://www.pinterest.com/pin/' + encodeURIComponent(cleanId) + '/';
          const ext = pin.external_href || pin.pinterest_url || pin.link || '';
          if (typeof this.safeUrl === 'function') return this.safeUrl(ext);
          if (typeof window !== 'undefined' && window.PAE?.safeUrl) return window.PAE.safeUrl(ext);
          return /^https?:\\/\\//i.test(String(ext)) ? String(ext) : '#';
        },
        sharedMatrixPinThumbUrl(pin) {
          const raw = pin?.image_236_url || pin?.image_url || pin?.image || '';
          if (!raw || typeof raw !== 'string') return '';
          const safe = (typeof window !== 'undefined' && window.PAE?.safeImageUrl) ? window.PAE.safeImageUrl(raw)
            : (typeof this.safeImg === 'function' ? this.safeImg(raw) : (/^https?:\\/\\//i.test(raw.trim()) ? raw.trim() : ''));
          return (safe && /^https?:\\/\\//i.test(safe)) ? (safe.indexOf('pinimg.com') !== -1 ? safe.replace(/\\/(236x|474x|564x|736x|1200x|originals)\\//, '/236x/') : safe) : '';
        },
        getSharedMatrixTabs() {
          const labels = { pairs: 'Pairs', triplets: 'Triplets', bridges: 'Anchors & Bridges', modifiers: 'Intent Modifiers' };
          const rawTabs = Array.isArray(this._sharedMatrixSource().tabs) ? this._sharedMatrixSource().tabs : [];
          return rawTabs.filter((t) => { const k = String(t?.key || '').trim().toLowerCase(); return k && k !== 'colors' && k !== 'dominant_colors'; })
            .map((t) => { const key = String(t.key).trim(); const rows = Array.isArray(t.rows) ? t.rows : []; return { key, label: String(t.label || labels[key] || key), count: rows.length, rows }; });
        },
        setSharedMatrixTab(key) {
          const next = String(key || '').trim();
          if (!next || next === 'colors' || next === 'dominant_colors') return;
          this.sharedMatrixTab = next; this.sharedMatrixSelectedKey = ''; this.sharedMatrixInspectorPins = []; this.sharedMatrixInspectorLoading = false;
          this._sharedMatrixReqSeq += 1; this.syncSharedMatrixSelection();
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },
        setSharedMatrixTreeFilter(tree) { this.sharedMatrixTreeFilter = String(tree || '').trim(); this.syncSharedMatrixSelection(); },
        handleSharedMatrixTreeClick(tree) {
          const clean = String(tree || '').trim();
          if (!clean) return;
          this.sharedMatrixTreeFilter = this.sharedMatrixTreeFilter === clean ? '' : clean;
          if (typeof this.onSharedMatrixTreeClick === 'function') this.onSharedMatrixTreeClick(this.sharedMatrixTreeFilter);
          this.syncSharedMatrixSelection();
        },
        getSharedMatrixRows() {
          const tabs = this.getSharedMatrixTabs();
          if (!tabs.length) return [];
          const active = tabs.find((t) => t.key === this.sharedMatrixTab) || tabs[0];
          const tabKey = active.key; const q = String(this.sharedMatrixSearch || '').trim().toLowerCase();
          const tf = String(this.sharedMatrixTreeFilter || '').trim(); const sort = String(this.sharedMatrixSort || 'velocity').trim().toLowerCase();
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          let rows = active.rows.map((r, idx) => {
            const tags = Array.isArray(r?.tags) && r.tags.length ? r.tags.map((tg) => String(tg || '').trim()).filter(Boolean)
              : (r?.tag_a && r?.tag_b ? [String(r.tag_a).trim(), String(r.tag_b).trim()] : (r?.tag || r?.display_label || r?.term ? [String(r.tag || r.display_label || r.term).trim()] : []));
            const label = String(r?.label || (tags.length > 1 ? tags.join(' + ') : (tags[0] || ''))).trim();
            const pinCount = Math.max(0, Math.round(toNum(r?.pin_count ?? r?.joint_count ?? r?.count) ?? 0));
            const totalSaves = toNum(r?.total_saves);
            const avgSaves = toNum(r?.avg_saves) ?? (pinCount > 0 && totalSaves !== null ? Math.round(totalSaves / pinCount) : null);
            const kwCount = Math.max(0, Math.round(toNum(r?.kw_count ?? r?.keywords_count ?? r?.keyword_count ?? r?.keyword_overlap_count) ?? 0));
            const treeStr = typeof r?.category_tree === 'string' && r.category_tree.trim() ? r.category_tree.trim()
              : (Array.isArray(r?.seo_breadcrumbs) ? r.seo_breadcrumbs.map((b) => (typeof b === 'string' ? b : (b?.name || ''))).filter(Boolean).join(' > ') : '');
            return {
              ...r, key: String(r?.key || r?._key || (tabKey + ':' + (tags.join('|') || label || idx))),
              tab: tabKey, label, tags, category_tree: treeStr, parent_branch: typeof r?.parent_branch === 'string' ? r.parent_branch.trim() : '',
              display_links: Array.isArray(r?.display_links) ? r.display_links : [],
              is_standalone: r?.is_standalone === true ? true : (r?.is_standalone === false ? false : undefined),
              standalone_url: r?.standalone_url || r?.canonical_url || null, pin_count: pinCount, avg_saves: avgSaves, kw_count: kwCount,
              velocity: toNum(r?.velocity ?? r?.daily_save_velocity ?? r?.total_velocity ?? r?.velocity_sum ?? r?.velocity_gain),
              search_volume: toNum(r?.search_volume ?? r?.volume),
              taxonomy_status: String(r?.taxonomy_status ?? r?.volume_status ?? '').trim().toLowerCase(),
              pins: Array.isArray(r?.pins) ? r.pins : (Array.isArray(r?.matching_pins) ? r.matching_pins : []), needsRemotePins: Boolean(r?.needsRemotePins)
            };
          });
          if (q) rows = rows.filter((r) => r.label.toLowerCase().includes(q) || r.tags.some((t) => t.toLowerCase().includes(q)) || r.category_tree.toLowerCase().includes(q) || (Array.isArray(r.keywords) && r.keywords.some((k) => String(k || '').toLowerCase().includes(q))));
          if (tf) {
            rows = rows.filter((r) => {
              const st = this.sharedMatrixRowIsStandalone(r);
              if (typeof this.taxMatchesBranch === 'function') return this.taxMatchesBranch(r.category_tree || r.parent_branch, tf, st);
              if (tf === '__standalone__') return st;
              const rs = String(r.category_tree || '').toLowerCase().split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean);
              const fs = tf.toLowerCase().split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean);
              return rs.length > 0 && fs.length > 0 && ((rs.length >= fs.length && fs.every((s, i) => rs[i] === s)) || (fs.length === 1 && rs.includes(fs[0])));
            });
          }
          const nv = (v) => (v !== null && Number.isFinite(v) ? v : -1e15);
          rows.sort((a, b) => {
            if (sort === 'frequency') return (b.pin_count - a.pin_count) || (nv(b.velocity) - nv(a.velocity)) || (nv(b.avg_saves) - nv(a.avg_saves));
            if (sort === 'volume') return (nv(b.search_volume) - nv(a.search_volume)) || (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count);
            if (sort === 'saves') return (nv(b.avg_saves) - nv(a.avg_saves)) || (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count);
            return (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count) || (nv(b.search_volume) - nv(a.search_volume)) || (nv(b.avg_saves) - nv(a.avg_saves));
          });
          return rows;
        },
        getSelectedSharedMatrixRow() {
          const rows = this.getSharedMatrixRows();
          return rows.length ? ((this.sharedMatrixSelectedKey && rows.find((r) => r.key === this.sharedMatrixSelectedKey)) || rows[0]) : null;
        },
        get sharedMatrixSel() { return this.getSelectedSharedMatrixRow(); },
        async selectSharedMatrixRow(row) {
          const reqSeq = ++this._sharedMatrixReqSeq;
          if (!row || typeof row !== 'object') { this.sharedMatrixSelectedKey = ''; this.sharedMatrixInspectorPins = []; this.sharedMatrixInspectorLoading = false; return; }
          this.sharedMatrixSelectedKey = String(row.key || '');
          const src = this._sharedMatrixSource(); const hasLocal = Array.isArray(row.pins) && row.pins.length > 0;
          if (typeof src.fetchInspectorPins !== 'function' || (!row.needsRemotePins && hasLocal)) {
            this.sharedMatrixInspectorLoading = false; this.sharedMatrixInspectorPins = hasLocal ? row.pins : [];
            if (typeof this._refreshIcons === 'function') this._refreshIcons();
            return;
          }
          this.sharedMatrixInspectorLoading = true; this.sharedMatrixInspectorPins = [];
          try {
            const fetched = await src.fetchInspectorPins(row);
            if (reqSeq !== this._sharedMatrixReqSeq) return;
            this.sharedMatrixInspectorPins = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.pins) ? fetched.pins : []);
          } catch (_) { if (reqSeq === this._sharedMatrixReqSeq) this.sharedMatrixInspectorPins = []; }
          finally { if (reqSeq === this._sharedMatrixReqSeq) { this.sharedMatrixInspectorLoading = false; if (typeof this._refreshIcons === 'function') this._refreshIcons(); } }
        },
        syncSharedMatrixSelection() {
          const tabs = this.getSharedMatrixTabs();
          if (tabs.length && !tabs.some((t) => t.key === this.sharedMatrixTab)) this.sharedMatrixTab = tabs[0].key;
          const rows = this.getSharedMatrixRows();
          if (!rows.length) { this.selectSharedMatrixRow(null); return null; }
          const target = rows.find((r) => r.key === this.sharedMatrixSelectedKey) || rows[0];
          this.selectSharedMatrixRow(target); return target;
        },
        formatSharedMatrixVelocity(v) {
          if (v === null || v === undefined || v === '') return '—';
          const num = Number(v); if (!Number.isFinite(num)) return '—';
          const abs = Math.abs(num); const isInt = Math.abs(abs - Math.round(abs)) < 0.05;
          const rounded = isInt ? Math.round(abs) : Number(abs.toFixed(1));
          if (rounded === 0) return '0/d';
          const fmt = isInt ? rounded.toLocaleString('en-US') : rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
          return (num > 0 ? '+' : '-') + fmt + '/d';
        },
        formatSharedMatrixVolume(vol, status) {
          if (this.sharedMatrixVolumeIsMapped(vol, status)) return Math.round(Number(vol)).toLocaleString('en-US');
          const st = String(status || '').trim().toLowerCase();
          return (st === 'unmapped' || st === 'not_found') ? 'Unmapped' : 'Pending';
        },
        formatSharedMatrixUpdated() {
          const ts = Date.parse(this._sharedMatrixSource().lastUpdatedAt || '');
          if (!Number.isFinite(ts)) return 'Not synced yet';
          const dMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
          if (dMin < 1) return 'Updated just now';
          if (dMin < 60) return 'Updated ' + dMin + 'm ago';
          const dHr = Math.floor(dMin / 60);
          if (dHr < 24) return 'Updated ' + dHr + 'h ago';
          const dDay = Math.floor(dHr / 24);
          return dDay < 30 ? ('Updated ' + dDay + 'd ago') : ('Updated ' + new Date(ts).toISOString().slice(0, 10));
        },
        copySharedMatrixPattern(label) {
          const text = this.sharedMatrixDecode(label || '').trim(); if (!text) return;
          if (typeof window !== 'undefined' && window.PAE?.copyText) window.PAE.copyText(text, { toast: true, successMessage: 'Copied pattern: ' + text });
          else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => { if (typeof this.showToast === 'function') this.showToast('Copied pattern: ' + text, 'success'); }).catch(() => {});
        }`;
}
