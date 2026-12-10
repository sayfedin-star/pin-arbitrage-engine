/**
 * Shared Master-Detail Visual Annotations & Intent Matrix — Non-Reactive 0-15ms Alpine Mixin (< 375 LOC)
 * Stores raw tabs, normalized rows & prefix branchIndex Maps inside a WeakMap (zero reactive row proxies).
 * Push API: `this._setSharedMatrixRawSource({ pairs, triplets, bridges, modifiers }, { needsRemotePins, ... })`.
 * Legacy host adapter fallback: `getSharedMatrixDataSource()` (ingested once per reference change).
 */
const ALLOWED_SORTS = new Set(['velocity', 'frequency', 'volume', 'saves']);

export function getVisualAnnotationsMatrixClientMembers(options = {}) {
  const defaultTab = String(options.defaultTab || 'pairs').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'pairs';
  const rawSort = String(options.defaultSort || 'velocity').trim().toLowerCase();
  const defaultSort = ALLOWED_SORTS.has(rawSort) ? rawSort : 'velocity';

  return `        sharedMatrixTab: '${defaultTab}', sharedMatrixSort: '${defaultSort}', sharedMatrixSearch: '',
        sharedMatrixTreeFilter: '', sharedMatrixTabs: [], sharedMatrixVisibleRows: [],
        sharedMatrixTotalFiltered: 0, sharedMatrixRenderLimit: 25, sharedMatrixSelectedKey: '',
        sharedMatrixSelectedRow: null, sharedMatrixInspectorPins: [], sharedMatrixInspectorLoading: false,
        sharedMatrixLoading: false, sharedMatrixUpdatedLabel: 'Not synced yet',
        sharedMatrixExpandedPinKey: '', _sharedMatrixReqSeq: 0,

        _sharedMatrixGetStore: (() => {
          const _wm = new WeakMap(); const _fb = {};
          return function () {
            const k = (this && typeof this === 'object') ? ((typeof Alpine !== 'undefined' && typeof Alpine.raw === 'function') ? (Alpine.raw(this) || this) : (this.$el || this)) : _fb;
            let st = _wm.get(k);
            if (!st && k && typeof k === 'object') {
              for (let p = Object.getPrototypeOf(k); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) { st = _wm.get(p); if (st) return st; }
            }
            if (!st) {
              st = { hasPushedSource: false, context: '', lastUpdatedAt: null, loading: false, fetchInspectorPins: null, tabs: [], tabByKey: new Map(), filteredRows: [], lastLegacyTabsRef: null, lastLegacySig: '' };
              _wm.set(k, st);
            }
            return st;
          };
        })(),

        sharedMatrixDecode(val) {
          if (val === null || val === undefined) return '';
          if (typeof this.decodeText === 'function') return this.decodeText(String(val));
          return (typeof window !== 'undefined' && window.PAE?.decodeHtmlEntities) ? window.PAE.decodeHtmlEntities(String(val)) : String(val);
        },
        sharedMatrixRowTaxonomyStatus(vol, status, hasMapping = false) {
          const st = String(status || '').trim().toLowerCase();
          if (st === 'mapped' || hasMapping === true || (vol !== null && vol !== undefined && vol !== '' && Number.isFinite(Number(vol)) && Number(vol) >= 0)) return 'mapped';
          if (st === 'unmapped' || st === 'not_found') return 'unmapped';
          return 'pending';
        },
        sharedMatrixVolumeIsMapped(vol, status, hasMapping = false) {
          return this.sharedMatrixRowTaxonomyStatus(vol, status, hasMapping) === 'mapped';
        },
        formatSharedMatrixVolume(vol, status, hasMapping = false) {
          if (vol !== null && vol !== undefined && vol !== '' && Number.isFinite(Number(vol)) && Number(vol) >= 0) {
            const rounded = Math.round(Number(vol));
            if (typeof this.formatNumber === 'function') return this.formatNumber(rounded);
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatNumber === 'function') return window.PAE.formatNumber(rounded);
            return rounded.toLocaleString('en-US');
          }
          const st = this.sharedMatrixRowTaxonomyStatus(vol, status, hasMapping);
          if (st === 'mapped') return '—';
          if (st === 'unmapped') return 'Unmapped';
          return 'Pending';
        },
        sharedMatrixIsValidPinId(pinId) { return /^\\d{10,30}$/.test(String(pinId ?? '').trim()); },
        sharedMatrixIsInternalPin(pin) { return Boolean(pin && this.sharedMatrixIsValidPinId(pin.pin_id) && pin.has_dossier !== false); },
        sharedMatrixPinTarget(pin) { return this.sharedMatrixIsInternalPin(pin) ? null : '_blank'; },
        sharedMatrixPinRel(pin) { return this.sharedMatrixIsInternalPin(pin) ? null : 'noopener noreferrer'; },
        sharedMatrixHasFilterAction() { return typeof this.onSharedMatrixFilterPattern === 'function'; },
        sharedMatrixApplyFilter(row) { if (row && typeof this.onSharedMatrixFilterPattern === 'function') this.onSharedMatrixFilterPattern(row); },
        sharedMatrixPinBadge(pin) {
          if (!pin || typeof pin !== 'object') return '';
          const sb = String(pin.surface_badge || '').trim();
          if (sb) return sb;
          const surfs = Array.isArray(pin.surfaces) ? pin.surfaces : [];
          const surf = String(pin.surface || '').trim().toLowerCase();
          if (pin.is_displaced || surf === 'vault' || (surfs.includes('vault') && !surfs.includes('active_serp') && !surfs.includes('serp'))) {
            const dr = pin.displaced_rank ?? pin.last_known_rank ?? pin.last_known_guest_rank ?? pin.rank_position;
            return (dr != null && dr !== '' && Number(dr) > 0) ? ('Vault · Was #' + dr) : 'Vault';
          }
          const auth = (pin.rank_position != null && pin.rank_position !== '' && Number(pin.rank_position) > 0) ? Number(pin.rank_position) : null;
          const guest = (pin.guest_rank_position != null && pin.guest_rank_position !== '' && Number(pin.guest_rank_position) > 0) ? Number(pin.guest_rank_position) : null;
          if (auth !== null && guest !== null && auth !== guest) return '#' + auth + ' · G#' + guest;
          if (auth !== null) return '#' + auth;
          if (guest !== null) return 'Guest #' + guest;
          if (pin.is_newborn_only || pin.is_newborn || surf === 'newborn' || surfs.includes('newborn')) return 'Newborn';
          if (pin.is_related || surf === 'related' || surfs.includes('related')) return 'Related';
          return String(pin.surface || '').trim();
        },
        sharedMatrixPinAge(pin) {
          if (!pin || typeof pin !== 'object') return '';
          const raw = pin.created_at_pinterest || pin.pin_created_at || (pin.age_days != null ? pin.age_days : null);
          if (raw === null || raw === undefined || raw === '') return '';
          const fmt = typeof this.formatUniversalAge === 'function' ? this.formatUniversalAge(raw) : ((typeof window !== 'undefined' && window.PAE?.formatUniversalAge) ? window.PAE.formatUniversalAge(raw) : '');
          return (fmt && fmt !== '—') ? fmt : '';
        },
        sharedMatrixPinCreationMethod(pin) {
          if (!pin || typeof pin !== 'object') return '';
          const raw = String(pin.creation_method || pin.raw_creation_method || pin.method || pin.metadata?.creation_method || pin.metadata?.method || pin.upload_provenance || pin.metadata?.upload_provenance || '').trim();
          const low = raw.toLowerCase();
          if (!low || low === 'unknown' || low === 'unhydrated_stub') return '';
          const known = [['tailwind', 'Tailwind'], ['canva', 'Canva'], ['metricool', 'Metricool'], ['later', 'Later'], ['buffer', 'Buffer'], ['publer', 'Publer'], ['hootsuite', 'Hootsuite'], ['shopify', 'Shopify'], ['schedule', 'Scheduled'], ['ios', 'iOS Share'], ['android', 'Android Share'], ['api', 'API']];
          for (let i = 0; i < known.length; i++) if (low.includes(known[i][0])) return known[i][1];
          if (/bookmark|scraped|browser|extension/.test(low)) return 'Web Saved';
          if (/rss|catalog|feed/.test(low)) return 'Feed Import';
          if (/upload|pinterest_platform|pinner_web|organic_pin|idea|story|video|carousel|product|standard|^web$/.test(low)) return 'Pinterest Platform';
          return raw.replace(/[_-]+/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
        },
        sharedMatrixPinTags(pin) {
          if (!pin || typeof pin !== 'object') return [];
          const out = []; const seen = new Set();
          const push = (arr) => {
            if (!Array.isArray(arr)) return;
            for (let i = 0; i < arr.length; i++) {
              const it = arr[i];
              const clean = this.sharedMatrixDecode(typeof it === 'string' ? it : (it?.name || it?.label || it?.tag || it?.term || '')).trim();
              const low = clean.toLowerCase();
              if (!clean || seen.has(low)) continue;
              seen.add(low); out.push(clean);
            }
          };
          push(pin.matching_tags); push(pin.visual_annotations); push(pin.annotations);
          return out;
        },
        sharedMatrixPinFirstTag(pin) { return this.sharedMatrixPinTags(pin)[0] || ''; },
        sharedMatrixPinMoreCount(pin) { return Math.max(0, this.sharedMatrixPinTags(pin).length - 1); },
        sharedMatrixPinMoreTags(pin) { return this.sharedMatrixPinTags(pin).slice(1); },
        sharedMatrixTogglePinTags(pinKey) {
          const k = String(pinKey || '').trim();
          if (k) this.sharedMatrixExpandedPinKey = this.sharedMatrixExpandedPinKey === k ? '' : k;
        },
        sharedMatrixPinDomain(pin) {
          const dom = String(pin?.clean_domain || pin?.domain || '').trim().toLowerCase().replace(/^www\\./, '');
          return (!dom || dom === 'uploaded by user' || dom === 'uploaded-by-user' || dom === 'organic') ? '' : dom;
        },
        sharedMatrixPinDestUrl(pin) {
          const raw = String(pin?.destination_url || '').trim();
          if (!raw) return '';
          const safe = typeof this.safeUrl === 'function' ? this.safeUrl(raw) : ((typeof window !== 'undefined' && window.PAE?.safeUrl) ? window.PAE.safeUrl(raw) : '');
          return /^https?:\\/\\//i.test(safe) ? safe : '';
        },
        sharedMatrixTreeLeaf(tree) {
          const clean = this.sharedMatrixDecode(tree || '').trim();
          if (clean === '__standalone__') return 'Standalone Interests';
          const parts = clean ? clean.split(/\\s*>\\s*/).filter(Boolean) : [];
          return parts.length ? parts[parts.length - 1] : clean;
        },
        sharedMatrixFilterLabel(tree) { return typeof this.taxBranchLabel === 'function' ? this.taxBranchLabel(tree) : this.sharedMatrixTreeLeaf(tree); },
        sharedMatrixRowIsStandalone(row) {
          if (!row || typeof row !== 'object') return false;
          if (row._isStandalone !== undefined) return Boolean(row._isStandalone);
          return Boolean(typeof this.taxIsStandaloneRow === 'function' ? this.taxIsStandaloneRow(row) : row.is_standalone === true);
        },
        sharedMatrixTreeTrail(row) {
          if (!row || typeof row !== 'object') return '';
          if (row._treeTrail !== undefined) return row._treeTrail;
          if (this.sharedMatrixRowIsStandalone(row)) return '';
          if (typeof this.taxBreadcrumbSegments === 'function') return this.taxBreadcrumbSegments(row).map((s) => s.name).join(' › ');
          const raw = this.sharedMatrixDecode(row.parent_branch || row.category_tree || '').trim();
          return raw ? raw.split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean).join(' › ') : '';
        },
        sharedMatrixRowTreeTarget(row) {
          if (!row || typeof row !== 'object') return '';
          if (row._treeTarget !== undefined) return row._treeTarget;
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
        sharedMatrixVolCls(row) {
          const isMapped = row?._volMapped !== undefined ? row._volMapped : this.sharedMatrixVolumeIsMapped(row?.search_volume, row?.taxonomy_status, Boolean(row?._hasMapping));
          return isMapped ? 'text-xs font-semibold text-slate-900 dark:text-slate-100' : 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400';
        },
        sharedMatrixVelCls(v) {
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
        },
        sharedMatrixTagChipCls(tag) {
          const q = String(this.sharedMatrixSearch || '').trim().toLowerCase(); const t = String(tag || '').trim().toLowerCase();
          return (q && t && q === t) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-slate-400';
        },
        sharedMatrixTreeCls(target) {
          const cur = String(this.sharedMatrixTreeFilter || '').trim().toLowerCase(); const tgt = String(target || '').trim().toLowerCase();
          return (cur && cur === tgt) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-400';
        },
        sharedMatrixFormatCount(val) {
          if (val === null || val === undefined || val === '') return '—';
          const num = Number(val);
          return Number.isFinite(num) ? Math.round(num).toLocaleString('en-US') : '—';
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
        _sharedMatrixNormalizeTab(tabKey, label, rawRows, defaultNeedsRemote) {
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const rows = [];
          const branchIndex = new Map();
          const idxPush = (k, r) => { let a = branchIndex.get(k); if (!a) { a = []; branchIndex.set(k, a); } a.push(r); };
          for (let i = 0; i < (Array.isArray(rawRows) ? rawRows.length : 0); i++) {
            const r = rawRows[i];
            if (!r || typeof r !== 'object') continue;
            const tags = Array.isArray(r.tags) && r.tags.length ? r.tags.map((tg) => String(tg || '').trim()).filter(Boolean)
              : (r.tag_a && r.tag_b ? [String(r.tag_a).trim(), String(r.tag_b).trim()] : (r.tag || r.display_label || r.term ? [String(r.tag || r.display_label || r.term).trim()] : []));
            const rawLabel = String(r.label || (tags.length > 1 ? tags.join(' + ') : (tags[0] || ''))).trim();
            const labelDec = this.sharedMatrixDecode(rawLabel);
            const tagsDec = tags.map((t) => this.sharedMatrixDecode(t));
            const pinCount = Math.max(0, Math.round(toNum(r.pin_count ?? r.joint_count ?? r.count) ?? 0));
            const totalSaves = toNum(r.total_saves);
            const avgSaves = toNum(r.avg_saves) ?? (pinCount > 0 && totalSaves !== null ? Math.round(totalSaves / pinCount) : null);
            const kwCount = Math.max(0, Math.round(toNum(r.kw_count ?? r.keywords_count ?? r.keyword_count ?? r.keyword_overlap_count) ?? 0));
            const treeStr = typeof r.category_tree === 'string' && r.category_tree.trim() ? r.category_tree.trim()
              : (Array.isArray(r.seo_breadcrumbs) ? r.seo_breadcrumbs.map((b) => (typeof b === 'string' ? b : (b?.name || ''))).filter(Boolean).join(' > ') : '');
            const parentBranch = typeof r.parent_branch === 'string' ? r.parent_branch.trim() : '';
            const displayLinks = Array.isArray(r.display_links) ? r.display_links : [];
            const velocity = toNum(r.velocity ?? r.daily_save_velocity ?? r.total_velocity ?? r.velocity_sum ?? r.velocity_gain);
            const searchVol = toNum(r.search_volume ?? r.volume);
            const rawStatus = String(r.taxonomy_status ?? r.volume_status ?? '').trim().toLowerCase();
            const tmp = { ...r, category_tree: treeStr, parent_branch: parentBranch, display_links: displayLinks, taxonomy_status: rawStatus, search_volume: searchVol };
            const isSt = typeof this.taxIsStandaloneRow === 'function' ? this.taxIsStandaloneRow(tmp) : (r.is_standalone === true);
            const segs = isSt ? [] : (typeof this.taxBreadcrumbSegments === 'function'
              ? this.taxBreadcrumbSegments(tmp)
              : (parentBranch || treeStr).split(/\\s*>\\s*/).map((s) => this.sharedMatrixDecode(s).trim()).filter(Boolean).map((name, idx, arr) => ({ name, branch_path: arr.slice(0, idx + 1).join(' > ') })));
            const treeTrail = isSt ? '' : segs.map((s) => s.name).join(' › ');
            const treeTarget = isSt ? '__standalone__' : (segs.length ? segs[segs.length - 1].branch_path : (parentBranch || treeStr));
            const hasMap = isSt || segs.length > 0 || Boolean(r.mapped === true || r.has_taxonomy === true || r.interest_id || r.standalone_url || (typeof r.canonical_url === 'string' && /\\/ideas\\//i.test(r.canonical_url)));
            const taxStatus = this.sharedMatrixRowTaxonomyStatus(searchVol, rawStatus, hasMap);
            const kwStr = Array.isArray(r.keywords) ? r.keywords.join(' ') : '';
            const isMultiTag = (tabKey === 'pairs' || tabKey === 'triplets') || tagsDec.length > 1;
            const modRaw = this.sharedMatrixDecode(r.modifier_chip || '').trim();
            const modChip = (modRaw && modRaw.toLowerCase() !== labelDec.toLowerCase()) ? modRaw : '';
            const isPeakTax = Boolean(r.is_peak_tag_taxonomy && r.peak_tag_label);
            const peakTagDec = isPeakTax ? this.sharedMatrixDecode(r.peak_tag_label).trim() : '';
            const row = {
              ...r, key: String(r.key || r._key || (tabKey + ':' + (tags.join('|') || rawLabel || i))),
              tab: tabKey, label: rawLabel, tags, category_tree: treeStr, parent_branch: parentBranch,
              display_links: displayLinks, is_standalone: isSt, standalone_url: r.standalone_url || r.canonical_url || null,
              pin_count: pinCount, avg_saves: avgSaves, kw_count: kwCount, velocity, search_volume: searchVol, taxonomy_status: taxStatus,
              pins: Array.isArray(r.pins) ? r.pins : (Array.isArray(r.matching_pins) ? r.matching_pins : []),
              needsRemotePins: r.needsRemotePins !== undefined ? Boolean(r.needsRemotePins) : Boolean(defaultNeedsRemote),
              _labelDecoded: labelDec, _tagsDecoded: tagsDec, _isMultiTag: isMultiTag, _modifierChip: modChip,
              _isPeakTax: isPeakTax, _peakTagLabel: peakTagDec, _isStandalone: isSt, _treeTrail: treeTrail, _treeTarget: treeTarget,
              _hasMapping: hasMap, _volMapped: taxStatus === 'mapped', _segs: segs,
              _volDisplay: this.formatSharedMatrixVolume(searchVol, taxStatus, hasMap), _velDisplay: this.formatSharedMatrixVelocity(velocity),
              _pinCountDisplay: this.sharedMatrixFormatCount(pinCount), _avgSavesDisplay: this.sharedMatrixFormatCount(avgSaves),
              _searchBlob: (labelDec + ' ' + modChip + ' ' + tagsDec.join(' ') + ' ' + treeTrail + ' ' + treeStr + ' ' + kwStr).toLowerCase()
            };
            rows.push(row);
          }
          const nv = (v) => (v !== null && v !== undefined && Number.isFinite(v) ? v : -1e15);
          rows.sort((a, b) => (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count) || (nv(b.search_volume) - nv(a.search_volume)) || (nv(b.avg_saves) - nv(a.avg_saves)));
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            if (row._isStandalone) idxPush('__standalone__', row);
            else {
              let pfx = '';
              for (let j = 0; j < row._segs.length; j++) {
                const segLow = String(row._segs[j].name || '').trim().toLowerCase();
                if (!segLow) continue;
                pfx = j === 0 ? segLow : (pfx + ' > ' + segLow);
                idxPush(pfx, row);
              }
            }
          }
          return { key: tabKey, label: String(label || tabKey), count: rows.length, rows, branchIndex };
        },
        _sharedMatrixIngestTabs(rawTabs, { needsRemotePins = false, lastUpdatedAt = null, loading = false, context = '', fetchInspectorPins = null } = {}) {
          const labels = { pairs: 'Pairs', triplets: 'Triplets', bridges: 'Anchors & Bridges', modifiers: 'Intent Modifiers' };
          const st = this._sharedMatrixGetStore();
          const normTabs = [];
          const tabByKey = new Map();
          for (const t of (Array.isArray(rawTabs) ? rawTabs : [])) {
            const k = String(t?.key || '').trim();
            const kl = k.toLowerCase();
            if (!k || kl === 'colors' || kl === 'dominant_colors') continue;
            const built = this._sharedMatrixNormalizeTab(k, t.label || labels[k] || k, t.rows || [], needsRemotePins);
            normTabs.push(built);
            tabByKey.set(k, built);
          }
          st.tabs = normTabs; st.tabByKey = tabByKey;
          st.lastUpdatedAt = lastUpdatedAt || null; st.loading = Boolean(loading);
          st.context = String(context || '');
          if (typeof fetchInspectorPins === 'function') st.fetchInspectorPins = fetchInspectorPins;
          this.sharedMatrixTabs = normTabs.map((t) => ({ key: t.key, label: t.label, count: t.count }));
          this.sharedMatrixLoading = Boolean(loading);
          this.sharedMatrixUpdatedLabel = this.formatSharedMatrixUpdated(lastUpdatedAt);
        },
        _setSharedMatrixRawSource(rawData, opts = {}) {
          const st = this._sharedMatrixGetStore();
          st.hasPushedSource = true;
          const d = (rawData && typeof rawData === 'object') ? rawData : {};
          const tabs = Array.isArray(d.tabs) ? d.tabs : [
            { key: 'pairs', label: 'Pairs', rows: Array.isArray(d.pairs) ? d.pairs : [] },
            { key: 'triplets', label: 'Triplets', rows: Array.isArray(d.triplets) ? d.triplets : [] },
            { key: 'bridges', label: 'Anchors & Bridges', rows: Array.isArray(d.bridges) ? d.bridges : [] },
            { key: 'modifiers', label: 'Intent Modifiers', rows: Array.isArray(d.modifiers) ? d.modifiers : [] }
          ];
          this._sharedMatrixIngestTabs(tabs, {
            needsRemotePins: Boolean(opts.needsRemotePins),
            lastUpdatedAt: opts.lastUpdatedAt ?? d.last_updated_at ?? null,
            loading: Boolean(opts.loading),
            context: opts.context || st.context || '',
            fetchInspectorPins: typeof opts.fetchInspectorPins === 'function' ? opts.fetchInspectorPins : st.fetchInspectorPins
          });
          this.sharedMatrixRenderLimit = 25;
          this._recomputeSharedMatrixView({ forceSelect: true });
        },
        _ensureSharedMatrixIngested() {
          const st = this._sharedMatrixGetStore();
          if (st.hasPushedSource) return;
          if (typeof this.getSharedMatrixDataSource !== 'function') return;
          const src = this.getSharedMatrixDataSource();
          if (!src || typeof src !== 'object') return;
          const tabs = Array.isArray(src.tabs) ? src.tabs : [];
          const sig = String(src.loading ? 1 : 0) + '|' + String(src.lastUpdatedAt || '') + '|' + tabs.map((t) => (t?.key || '') + ':' + (Array.isArray(t?.rows) ? t.rows.length : 0)).join(',');
          if (st.lastLegacyTabsRef === tabs && st.lastLegacySig === sig) return;
          st.lastLegacyTabsRef = tabs; st.lastLegacySig = sig;
          this._sharedMatrixIngestTabs(tabs, {
            needsRemotePins: false, lastUpdatedAt: src.lastUpdatedAt || null,
            loading: Boolean(src.loading), context: src.context || '',
            fetchInspectorPins: typeof src.fetchInspectorPins === 'function' ? src.fetchInspectorPins : null
          });
        },
        _recomputeSharedMatrixView(options = {}) {
          const st = this._sharedMatrixGetStore();
          if (!st.tabs.length) {
            st.filteredRows = []; this.sharedMatrixTotalFiltered = 0; this.sharedMatrixVisibleRows = [];
            this.selectSharedMatrixRow(null); return null;
          }
          let active = st.tabByKey.get(this.sharedMatrixTab);
          if (!active) { active = st.tabs[0]; this.sharedMatrixTab = active.key; }
          const tf = String(this.sharedMatrixTreeFilter || '').trim();
          const tfKey = tf === '__standalone__' ? '__standalone__'
            : (tf ? tf.split(/\\s*>\\s*/).map((s) => this.sharedMatrixDecode(s).trim().toLowerCase()).filter(Boolean).join(' > ') : '');
          const q = String(this.sharedMatrixSearch || '').trim().toLowerCase();
          const sort = String(this.sharedMatrixSort || 'velocity').trim().toLowerCase();

          let base = tfKey ? (active.branchIndex.get(tfKey) || []) : active.rows;
          let out = q ? base.filter((r) => r._searchBlob.indexOf(q) !== -1) : base.slice();
          if (sort === 'frequency' || sort === 'volume' || sort === 'saves') {
            const nv = (v) => (v !== null && v !== undefined && Number.isFinite(v) ? v : -1e15);
            out.sort((a, b) => {
              if (sort === 'frequency') return (b.pin_count - a.pin_count) || (nv(b.velocity) - nv(a.velocity)) || (nv(b.avg_saves) - nv(a.avg_saves));
              if (sort === 'volume') return (nv(b.search_volume) - nv(a.search_volume)) || (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count);
              return (nv(b.avg_saves) - nv(a.avg_saves)) || (nv(b.velocity) - nv(a.velocity)) || (b.pin_count - a.pin_count);
            });
          }
          st.filteredRows = out;
          const lim = Math.max(25, Number(this.sharedMatrixRenderLimit) || 25);
          this.sharedMatrixTotalFiltered = out.length;
          this.sharedMatrixVisibleRows = out.slice(0, lim);

          if (!out.length) { this.selectSharedMatrixRow(null); return null; }
          const prevKey = this.sharedMatrixSelectedKey;
          const target = (prevKey && out.find((r) => r.key === prevKey)) || out[0];
          if (options.forceSelect || target.key !== prevKey || !this.sharedMatrixSelectedRow) {
            this.selectSharedMatrixRow(target);
          } else {
            this.sharedMatrixSelectedRow = target;
          }
          return target;
        },
        sharedMatrixShowMore() {
          const st = this._sharedMatrixGetStore();
          this.sharedMatrixRenderLimit = (Number(this.sharedMatrixRenderLimit) || 25) + 50;
          this.sharedMatrixVisibleRows = st.filteredRows.slice(0, this.sharedMatrixRenderLimit);
        },
        sharedMatrixToggleTagSearch(tag) {
          const clean = this.sharedMatrixDecode(tag || '').trim();
          if (!clean) return;
          this.sharedMatrixSearch = String(this.sharedMatrixSearch || '').trim().toLowerCase() === clean.toLowerCase() ? '' : clean;
          this.sharedMatrixRenderLimit = 25;
          this._recomputeSharedMatrixView({ forceSelect: true });
        },
        onSharedMatrixFilterChange() {
          this.sharedMatrixRenderLimit = 25;
          this._recomputeSharedMatrixView({ forceSelect: true });
        },
        getSharedMatrixTabs() { this._ensureSharedMatrixIngested(); return this.sharedMatrixTabs; },
        getSharedMatrixRows() {
          this._ensureSharedMatrixIngested(); const st = this._sharedMatrixGetStore();
          if (!st.filteredRows.length && st.tabs.length) this._recomputeSharedMatrixView({ forceSelect: false });
          return st.filteredRows;
        },
        getSelectedSharedMatrixRow() { return this.sharedMatrixSelectedRow; },
        get sharedMatrixSel() { return this.sharedMatrixSelectedRow; },
        setSharedMatrixTab(key) {
          const next = String(key || '').trim(); if (!next || next === 'colors' || next === 'dominant_colors') return;
          this.sharedMatrixTab = next; this.sharedMatrixSelectedKey = ''; this.sharedMatrixSelectedRow = null;
          this.sharedMatrixInspectorPins = []; this.sharedMatrixInspectorLoading = false; this.sharedMatrixRenderLimit = 25; this._sharedMatrixReqSeq += 1;
          this._ensureSharedMatrixIngested(); this._recomputeSharedMatrixView({ forceSelect: true });
        },
        setSharedMatrixTreeFilter(tree) { this.sharedMatrixTreeFilter = String(tree || '').trim(); this.sharedMatrixRenderLimit = 25; this._ensureSharedMatrixIngested(); this._recomputeSharedMatrixView({ forceSelect: true }); },
        handleSharedMatrixTreeClick(tree) {
          const clean = String(tree || '').trim(); if (!clean) return;
          this.sharedMatrixTreeFilter = this.sharedMatrixTreeFilter === clean ? '' : clean;
          if (typeof this.onSharedMatrixTreeClick === 'function') this.onSharedMatrixTreeClick(this.sharedMatrixTreeFilter);
          this.sharedMatrixRenderLimit = 25; this._ensureSharedMatrixIngested(); this._recomputeSharedMatrixView({ forceSelect: true });
        },
        async selectSharedMatrixRow(row) {
          const reqSeq = ++this._sharedMatrixReqSeq;
          this.sharedMatrixExpandedPinKey = '';
          if (!row || typeof row !== 'object') {
            this.sharedMatrixSelectedKey = ''; this.sharedMatrixSelectedRow = null;
            this.sharedMatrixInspectorPins = []; this.sharedMatrixInspectorLoading = false; return;
          }
          this.sharedMatrixSelectedKey = String(row.key || '');
          this.sharedMatrixSelectedRow = row;
          const st = this._sharedMatrixGetStore();
          const fetcher = typeof st.fetchInspectorPins === 'function'
            ? st.fetchInspectorPins
            : (typeof this.getSharedMatrixDataSource === 'function' ? this.getSharedMatrixDataSource()?.fetchInspectorPins : null);
          const hasLocal = Array.isArray(row.pins) && row.pins.length > 0;
          if (typeof fetcher !== 'function' || (!row.needsRemotePins && hasLocal)) {
            this.sharedMatrixInspectorLoading = false; this.sharedMatrixInspectorPins = hasLocal ? row.pins : [];
            return;
          }
          this.sharedMatrixInspectorLoading = true; this.sharedMatrixInspectorPins = [];
          try {
            const fetched = await fetcher(row);
            if (reqSeq !== this._sharedMatrixReqSeq) return;
            this.sharedMatrixInspectorPins = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.pins) ? fetched.pins : []);
          } catch (_) {
            if (reqSeq === this._sharedMatrixReqSeq) this.sharedMatrixInspectorPins = [];
          } finally {
            if (reqSeq === this._sharedMatrixReqSeq) this.sharedMatrixInspectorLoading = false;
          }
        },
        syncSharedMatrixSelection() {
          this._ensureSharedMatrixIngested();
          return this._recomputeSharedMatrixView({ forceSelect: true });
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
        formatSharedMatrixUpdated(overrideIso = null) {
          const iso = overrideIso !== null ? overrideIso : this._sharedMatrixGetStore().lastUpdatedAt;
          const ts = Date.parse(iso || '');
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
