/**
 * Shared Hierarchical Category Tree, Honest Volume/Status Helpers & Prefix Index Mixin (< 320 LOC)
 * Embedded by `folders-client-taxonomy.mjs`, `keywords-client-taxonomy.mjs`, and single-pin taxonomy views.
 */
export function getTaxonomyTreeClientMembers() {
  return `        STANDALONE_TREE_KEY: '__standalone__',
        _taxDecode(val) {
          if (val === null || val === undefined) return '';
          if (typeof this.decodeText === 'function') return this.decodeText(String(val));
          return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') ? window.PAE.decodeHtmlEntities(String(val)) : String(val);
        },
        _taxSlugify(term) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.slugifyInterestTerm === 'function') return window.PAE.slugifyInterestTerm(term);
          return this._taxDecode(term || '').toLowerCase().replace(/['\\u2019\\u2018\\u201B\\u02BC\`\\u00B4]+/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        },
        formatUnmappedPendingCapsuleLabel(pendingCount, unmappedCount) {
          const p = Number(pendingCount || 0);
          const u = Number(unmappedCount || 0);
          if (p <= 0 && u > 0) return 'Unmapped';
          if (u <= 0 && p > 0) return 'Pending';
          return 'Pending / Unmapped';
        },
        taxRowHasMapping(row) {
          if (!row || typeof row !== 'object') return false;
          if (row.is_standalone === true || row._isStandalone === true || row.mapped === true || row.has_taxonomy === true) return true;
          if (String(row.taxonomy_status || '').trim().toLowerCase() === 'mapped') return true;
          const id = String(row.interest_id || '').trim();
          if (id && id !== '0') return true;
          if (row.standalone_url || (typeof row.canonical_url === 'string' && /\\/ideas\\//i.test(row.canonical_url)) || (typeof row.idea_url === 'string' && /\\/ideas\\//i.test(row.idea_url))) return true;
          if ((Array.isArray(row._crumbs) && row._crumbs.length > 0) || (Array.isArray(row.display_links) && row.display_links.length > 0) || (Array.isArray(row.category_tree_links) && row.category_tree_links.length > 0)) return true;
          return Boolean(String(row.parent_branch || row.category_tree || '').trim());
        },
        _taxSafeIdeasUrl(rawUrl, slug = '', id = '') {
          const clean = String(rawUrl || '').trim();
          if (clean) {
            const exp = clean.startsWith('/ideas/') ? ('https://www.pinterest.com' + clean) : clean;
            const safe = typeof this.safeUrl === 'function' ? this.safeUrl(exp) : ((typeof window !== 'undefined' && window.PAE?.safeUrl) ? window.PAE.safeUrl(exp) : '');
            if (/^https:\\/\\/(?:[a-z0-9-]+\\.)?pinterest\\.(?:com|co\\.[a-z]{2}|com\\.[a-z]{2}|[a-z]{2,3})\\/ideas\\//i.test(safe)) return safe;
          }
          const cleanSlug = this._taxSlugify(slug);
          const cleanId = String(id || '').trim();
          if (cleanSlug && /^\\d{4,30}$/.test(cleanId)) return 'https://www.pinterest.com/ideas/' + encodeURIComponent(cleanSlug) + '/' + cleanId + '/';
          return cleanSlug ? ('https://www.pinterest.com/ideas/' + encodeURIComponent(cleanSlug) + '/') : '';
        },
        taxSplitSegments(tree) {
          const clean = this._taxDecode(tree || '').trim();
          return clean ? clean.split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean) : [];
        },
        taxMatchesBranch(rowTree, filterTree, isStandalone = false) {
          const f = String(filterTree || '').trim();
          if (!f) return true;
          if (f === this.STANDALONE_TREE_KEY) return Boolean(isStandalone);
          if (isStandalone) return false;
          const rSegs = this.taxSplitSegments(rowTree).map((s) => s.toLowerCase());
          const fSegs = this.taxSplitSegments(f).map((s) => s.toLowerCase());
          if (!rSegs.length || !fSegs.length) return false;
          return rSegs.length >= fSegs.length && fSegs.every((s, i) => rSegs[i] === s);
        },
        taxIsStandaloneRow(row) {
          if (!row || typeof row !== 'object') return false;
          if (row.is_standalone === true) return true;
          if (row.is_standalone === false) return false;
          const st = String(row.taxonomy_status || '').trim().toLowerCase();
          const hasMapped = st === 'mapped' || row.mapped === true || row.has_taxonomy === true || Boolean(row.interest_id)
            || Boolean(row.standalone_url) || (typeof row.canonical_url === 'string' && /\\/ideas\\//i.test(row.canonical_url))
            || (row.search_volume !== null && row.search_volume !== undefined && row.search_volume !== '');
          if (!hasMapped) return false;
          if ((Array.isArray(row.display_links) && row.display_links.length > 0) || String(row.parent_branch || '').trim()) return false;
          const segs = (Array.isArray(row.category_tree_links) && row.category_tree_links.length)
            ? row.category_tree_links.map((l) => this._taxDecode(typeof l === 'string' ? l : (l?.name || '')).trim()).filter(Boolean)
            : this.taxSplitSegments(row.category_tree);
          if (segs.length === 0) return true;
          if (segs.length === 1) {
            const rs = this._taxSlugify(row.slug || row.label || '');
            return Boolean(rs && this._taxSlugify(segs[0]) === rs);
          }
          return false;
        },
        taxStandaloneUrl(row) {
          if (!row || typeof row !== 'object') return '';
          return this._taxSafeIdeasUrl(row.standalone_url || row.canonical_url || row.idea_url || '', this._taxSlugify(row.slug || row.label || ''), row.interest_id || row.id || '');
        },
        taxBreadcrumbSegments(row) {
          if (!row || typeof row !== 'object' || this.taxIsStandaloneRow(row)) return [];
          const out = []; const seen = new Set();
          const pushSeg = (nameRaw, urlRaw, idRaw, bpRaw) => {
            const name = this._taxDecode(nameRaw || '').trim();
            if (!name) return;
            const k = name.toLowerCase();
            if (seen.has(k)) return;
            seen.add(k);
            out.push({ name, url: this._taxSafeIdeasUrl(urlRaw || '', name, idRaw || ''), branch_path: this._taxDecode(bpRaw || '').trim() });
          };
          const src = (Array.isArray(row.display_links) && row.display_links.length) ? row.display_links
            : (Array.isArray(row.category_tree_links) && row.category_tree_links.length ? row.category_tree_links : null);
          if (src) {
            for (const l of src) {
              if (typeof l === 'string') pushSeg(l, '', '', '');
              else if (l && typeof l === 'object') pushSeg(l.name || l.label, l.url || l.href, l.id || l.interest_id, l.branch_path);
            }
          } else {
            for (const seg of this.taxSplitSegments(row.parent_branch || row.category_tree || '')) pushSeg(seg, '', '', '');
          }
          if (!out.length) return [];
          const rs = this._taxSlugify(row.slug || row.label || '');
          if (rs && out.length >= 2 && this._taxSlugify(out[out.length - 1].name) === rs) out.pop();
          else if (rs && out.length === 1 && this._taxSlugify(out[0].name) === rs) return [];
          return out.map((seg, idx) => ({ name: seg.name, url: seg.url, branch_path: seg.branch_path || out.slice(0, idx + 1).map((s) => s.name).join(' > ') }));
        },
        taxBuildBranchIndex(rows) {
          const idx = new Map();
          const push = (k, r) => { let arr = idx.get(k); if (!arr) { arr = []; idx.set(k, arr); } arr.push(r); };
          for (let i = 0; i < (Array.isArray(rows) ? rows.length : 0); i++) {
            const r = rows[i];
            if (!r || typeof r !== 'object') continue;
            if (r._isStandalone) { push(this.STANDALONE_TREE_KEY, r); continue; }
            const segs = Array.isArray(r._crumbs) && r._crumbs.length
              ? r._crumbs.map((c) => String(c?.name || '').trim().toLowerCase()).filter(Boolean)
              : this.taxSplitSegments(r._branchPath || r.parent_branch || r.category_tree || '').map((s) => s.toLowerCase());
            let prefix = '';
            for (let j = 0; j < segs.length; j++) {
              prefix = j === 0 ? segs[j] : (prefix + ' > ' + segs[j]);
              push(prefix, r);
            }
          }
          return idx;
        },
        taxBranchLabel(tree) {
          const clean = String(tree || '').trim();
          if (!clean) return '';
          return clean === this.STANDALONE_TREE_KEY ? 'Standalone Interests' : (this.taxSplitSegments(clean).join(' › ') || this._taxDecode(clean));
        },
        taxFindHierarchyNode(roots, treePath) {
          const target = this.taxSplitSegments(treePath || '').map((s) => s.toLowerCase()).join(' > ');
          if (!target || !Array.isArray(roots) || !roots.length) return null;
          const stack = roots.slice();
          while (stack.length) {
            const n = stack.shift();
            if (!n || typeof n !== 'object') continue;
            const np = this.taxSplitSegments(n.path || n.category_tree || n.name || '').map((s) => s.toLowerCase()).join(' > ');
            if (np === target) return n;
            if (Array.isArray(n.children) && n.children.length) {
              for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
            }
          }
          return null;
        },
        taxActiveBreadcrumbTrail(treeFilter) {
          const clean = String(treeFilter || '').trim();
          if (!clean) return [];
          if (clean === this.STANDALONE_TREE_KEY) return [{ name: 'Standalone Interests', path: this.STANDALONE_TREE_KEY, isCurrent: true }];
          const segs = this.taxSplitSegments(clean);
          return segs.map((name, i) => ({ name, path: segs.slice(0, i + 1).join(' > '), isCurrent: i === segs.length - 1 }));
        },
        taxProgressiveChildCapsules(hierarchy, treeFilter) {
          const h = (hierarchy && typeof hierarchy === 'object') ? hierarchy : { roots: [], standalone: null };
          const roots = Array.isArray(h.roots) ? h.roots : [];
          const clean = String(treeFilter || '').trim();
          const mapCap = (n, isSt = false) => ({
            path: String(n.path || n.category_tree || n.name || '').trim(),
            name: this._taxDecode(n.name || n.leaf_name || n.path || ''),
            depth: Number(n.depth || 0),
            annotation_count: Number(n.annotation_count ?? n.term_count ?? 0),
            pin_count: Number(n.pin_count ?? 0),
            velocity_sum: n.velocity_sum ?? null,
            max_search_volume: Number(n.max_search_volume ?? 0),
            child_count: Array.isArray(n.children) ? n.children.length : 0,
            is_standalone: isSt
          });
          if (!clean) {
            const out = roots.map((r) => mapCap(r, false));
            const st = h.standalone;
            if (st && Number(st.annotation_count || 0) > 0) {
              out.push(mapCap({ ...st, path: this.STANDALONE_TREE_KEY, name: 'Standalone', depth: 0, children: [] }, true));
            }
            return out;
          }
          if (clean === this.STANDALONE_TREE_KEY) return [];
          const active = this.taxFindHierarchyNode(roots, clean);
          const kids = (active && Array.isArray(active.children)) ? active.children : [];
          return kids.map((c) => mapCap(c, false));
        },
        taxBuildClientHierarchy(rows, pinLookupMap = null) {
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const makeB = (path, name, depth) => ({
            path, name, depth, termSet: new Set(), termOv: 0, pinVel: new Map(), hasPinMap: false,
            fbPins: 0, fbVelSum: 0, fbVelN: 0, maxVol: 0, totalVol: 0, childMap: new Map()
          });
          const getRowPins = (row) => {
            if (!pinLookupMap || typeof pinLookupMap.get !== 'function') return null;
            if (Array.isArray(row.pin_keys) || Array.isArray(row.pin_ids)) {
              return (Array.isArray(row.pin_keys) ? row.pin_keys : row.pin_ids).map((k) => {
                const m = pinLookupMap.get(k);
                return { id: String(k), vel: m ? toNum(m.vel ?? m.daily_save_velocity) : null };
              });
            }
            const slug = String(row.slug || this._taxSlugify(row.label || '')).trim();
            const hit = slug ? pinLookupMap.get(slug) : null;
            const list = Array.isArray(hit) ? hit : (Array.isArray(hit?.pins) ? hit.pins : null);
            return list ? list.map((p) => ({ id: String(p?.pin_id ?? p?.id ?? ''), vel: toNum(p?.daily_save_velocity ?? p?.vel) })).filter((x) => x.id) : null;
          };
          const rec = (b, tk, rPins, rPc, rVel, rVol, annOv) => {
            b.termSet.add(tk);
            if (annOv > 0) b.termOv += annOv;
            if (rVol !== null) { if (rVol > b.maxVol) b.maxVol = rVol; b.totalVol += rVol; }
            if (rPins !== null) {
              b.hasPinMap = true;
              for (const p of rPins) { if (!b.pinVel.has(p.id) || (b.pinVel.get(p.id) === null && p.vel !== null)) b.pinVel.set(p.id, p.vel); }
            } else {
              b.fbPins += Math.max(0, Number(rPc || 0));
              if (rVel !== null) { b.fbVelSum += Math.max(0, rVel); b.fbVelN += 1; }
            }
          };
          const fin = (b) => {
            let pinCount = b.fbPins; let velSum = b.fbVelN > 0 ? Math.round(b.fbVelSum * 10) / 10 : null;
            if (b.hasPinMap) {
              pinCount = b.pinVel.size; let sum = 0; let vn = 0;
              for (const v of b.pinVel.values()) { if (v !== null) { sum += Math.max(0, v); vn += 1; } }
              velSum = vn > 0 ? Math.round(sum * 10) / 10 : null;
            }
            return {
              path: b.path, name: b.name, depth: b.depth, annotation_count: b.termOv > 0 ? b.termOv : b.termSet.size,
              pin_count: pinCount, velocity_sum: velSum, max_search_volume: b.maxVol, total_search_volume: b.totalVol
            };
          };
          const cmp = (a, b) => ((b.velocity_sum ?? -1) - (a.velocity_sum ?? -1)) || (b.pin_count - a.pin_count)
            || (b.annotation_count - a.annotation_count) || (b.max_search_volume - a.max_search_volume) || a.name.localeCompare(b.name);
          const nodeMap = new Map(); const rootKeys = new Set();
          const st = makeB(this.STANDALONE_TREE_KEY, 'Standalone Interests', 0);
          for (const row of (Array.isArray(rows) ? rows : [])) {
            if (!row || typeof row !== 'object') continue;
            const tk = String(row.slug || row.key || this._taxSlugify(row.label || '') || '').trim();
            if (!tk) continue;
            const rVol = toNum(row.search_volume ?? row.max_search_volume);
            const rVel = toNum(row.daily_save_velocity ?? row.velocity_sum ?? row.velocity_avg);
            const rPins = getRowPins(row); const annOv = Number(row._legacyAnnCount || 0);
            if (this.taxIsStandaloneRow(row)) { rec(st, tk, rPins, row.pin_count, rVel, rVol, annOv); continue; }
            const segs = this.taxBreadcrumbSegments(row);
            if (!segs.length) continue;
            let parent = null;
            for (let i = 0; i < segs.length; i++) {
              const pStr = segs.slice(0, i + 1).map((s) => s.name).join(' > ');
              const key = segs.slice(0, i + 1).map((s) => s.name.toLowerCase()).join(' > ');
              let node = nodeMap.get(key);
              if (!node) { node = makeB(pStr, segs[i].name, i); nodeMap.set(key, node); }
              rec(node, tk, rPins, row.pin_count, rVel, rVol, annOv);
              if (i === 0) rootKeys.add(key); else if (parent) parent.childMap.set(key, node);
              parent = node;
            }
          }
          const isMicro = (n) => n.depth >= 1 && n.children.length === 0 && n.annotation_count <= 1 && n.pin_count <= 1;
          const allNodes = [];
          const build = (key) => {
            const raw = nodeMap.get(key); if (!raw) return null;
            const builtKids = Array.from(raw.childMap.keys()).map((ck) => build(ck)).filter(Boolean);
            const kids = builtKids.filter((c) => !isMicro(c)).sort(cmp);
            const folded = builtKids.length - kids.length;
            const node = { ...fin(raw), children: kids, ...(folded > 0 ? { folded_micro_leaf_count: folded } : {}) };
            allNodes.push(node); return node;
          };
          const roots = Array.from(rootKeys).map((rk) => build(rk)).filter(Boolean).sort(cmp);
          const pool = allNodes.filter((n) => (n.depth >= 1 || n.children.length === 0) && !isMicro(n));
          const fallbackPool = allNodes.filter((n) => n.depth >= 1 || n.children.length === 0);
          const ranked = (pool.length ? pool : (fallbackPool.length ? fallbackPool : roots)).slice().sort(cmp).slice(0, 20);
          const maxScore = Math.max(1, ...ranked.map((n) => (n.pin_count > 0 ? n.pin_count : n.annotation_count)));
          const top_niches = ranked.map((n) => ({
            path: n.path, name: n.name, depth: n.depth, annotation_count: n.annotation_count, pin_count: n.pin_count,
            velocity_sum: n.velocity_sum, max_search_volume: n.max_search_volume,
            share_pct: Math.max(8, Math.round(((n.pin_count > 0 ? n.pin_count : n.annotation_count) / maxScore) * 100))
          }));
          return { roots, top_niches, standalone: st.termSet.size > 0 ? fin(st) : null };
        },
        taxNormalizeHierarchy(serverHier, fallbackRows = [], fallbackTrees = [], pinLookupMap = null) {
          if (serverHier && typeof serverHier === 'object') {
            const roots = Array.isArray(serverHier.roots) ? serverHier.roots : [];
            const rawN = Array.isArray(serverHier.top_niches) ? serverHier.top_niches : [];
            const st = serverHier.standalone && typeof serverHier.standalone === 'object' ? serverHier.standalone : null;
            const stCnt = Number(st?.annotation_count ?? st?.term_count ?? st?.count ?? 0);
            if (roots.length > 0 || stCnt > 0 || rawN.length > 0) {
              const maxS = Math.max(1, ...rawN.map((n) => Number(n.pin_count || n.annotation_count || n.term_count || 0)));
              const top_niches = rawN.map((n) => {
                const p = String(n.path || n.category_tree || n.name || '').trim();
                const ac = Number(n.annotation_count ?? n.term_count ?? 0); const pc = Number(n.pin_count ?? 0);
                return {
                  path: p, name: this._taxDecode(n.name || n.leaf_name || this.taxSplitSegments(p).slice(-1)[0] || p),
                  depth: Number(n.depth ?? Math.max(0, this.taxSplitSegments(p).length - 1)), annotation_count: ac, pin_count: pc,
                  velocity_sum: n.velocity_sum ?? null, max_search_volume: Number(n.max_search_volume ?? 0),
                  share_pct: Number(n.share_pct) || Math.max(8, Math.round(((pc > 0 ? pc : ac) / maxS) * 100))
                };
              });
              const standalone = stCnt > 0 ? {
                path: this.STANDALONE_TREE_KEY, name: 'Standalone Interests', annotation_count: stCnt,
                pin_count: Number(st.pin_count ?? 0), velocity_sum: st.velocity_sum ?? null, max_search_volume: Number(st.max_search_volume ?? 0)
              } : null;
              return { roots, top_niches, standalone };
            }
          }
          if (Array.isArray(fallbackRows) && fallbackRows.length > 0) {
            const fromRows = this.taxBuildClientHierarchy(fallbackRows, pinLookupMap);
            if (fromRows.roots.length > 0 || fromRows.standalone) return fromRows;
          }
          if (Array.isArray(fallbackTrees) && fallbackTrees.length > 0) {
            return this.taxBuildClientHierarchy(fallbackTrees.map((t, i) => ({
              slug: 'legacy-tree-' + i, label: '', category_tree: t?.category_tree || '', pin_count: Number(t?.pin_count || 0),
              velocity_sum: t?.velocity_sum ?? null, max_search_volume: Number(t?.max_search_volume || 0),
              _legacyAnnCount: Math.max(1, Number(t?.annotation_count ?? t?.term_count ?? 1))
            })), null);
          }
          return { roots: [], top_niches: [], standalone: null };
        }`;
}
