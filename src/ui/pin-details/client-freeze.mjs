/**
 * Pin Details Client App — Strict-Mode Safe Shallow Row-Freezing & Precomputation Leaf
 * (`src/ui/pin-details/client-freeze.mjs`, <= 120 LOC)
 *
 * Precomputes derived visual-tag and keyword preview slices/counts/flags BEFORE shallow-freezing
 * immutable leaf row collections (`daily_rows`, `ranking_keywords`, `related_pins.nodes`,
 * `annotations`). Never freezes the root dossier or mutable summary sub-objects.
 */

export function getPinDetailsClientFreezeMembers() {
  return `        _freezeLeafRows(rows) {
          if (!Array.isArray(rows)) return rows;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') {
            return window.PAE.freezeRows(rows);
          }
          return rows;
        },

        _freezeLeafRow(row) {
          if (!row || typeof row !== 'object') return row;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeShallow === 'function') {
            return window.PAE.freezeShallow(row);
          }
          return row;
        },

        _extractTagNames(rawTags) {
          if (!Array.isArray(rawTags)) return [];
          const out = [];
          for (const t of rawTags) {
            const name = typeof t === 'object' && t !== null
              ? String(t.name || t.tag || t.label || t.term || '').trim()
              : String(t || '').trim();
            if (name) out.push(name);
          }
          return out;
        },

        _prepareRelatedNodeForFreeze(node) {
          if (!node || typeof node !== 'object') return node;
          const tags = this._extractTagNames(node.visual_annotations || node.tags);
          const preview = tags.slice(0, 5);
          return {
            ...node,
            _visual_tags_preview: this._freezeLeafRows(preview),
            _visual_tags_count: tags.length,
            _visual_tags_extra_count: Math.max(0, tags.length - preview.length),
            _has_visual_tags: tags.length > 0
          };
        },

        _prepareRelatedNodes(nodes) {
          if (!Array.isArray(nodes)) return [];
          return nodes.map((n) => this._prepareRelatedNodeForFreeze(n));
        },

        _prepareDailyRows(rows) {
          if (!Array.isArray(rows)) return [];
          return rows.map((day) => {
            if (!day || typeof day !== 'object') return day;
            const kws = Array.isArray(day.ranking_keywords)
              ? this._freezeLeafRows(day.ranking_keywords)
              : this._freezeLeafRows([]);
            const preview = this._freezeLeafRows(kws.slice(0, 4));
            return {
              ...day,
              ranking_keywords: kws,
              _keywords_preview: preview,
              _keywords_count: kws.length,
              _keywords_extra_count: Math.max(0, kws.length - preview.length),
              _has_keywords: kws.length > 0
            };
          });
        },

        _prepareAnnotationIntelRows(rows) {
          if (!Array.isArray(rows)) return [];
          return rows.map((row) => {
            if (!row || typeof row !== 'object') return row;
            const treeDisp = row.category_tree_text || (Array.isArray(row.category_tree) ? row.category_tree.join(' > ') : '');
            return {
              ...row,
              _has_category_tree: Boolean(treeDisp),
              _category_tree_display: treeDisp,
              _has_search_volume: row.search_volume !== null && row.search_volume !== undefined
            };
          });
        }`;
}
