/**
 * SERP Studio — Tab 3 Row 2: Full-Width 12-Col 6-Surface Switcher, Progressive Horizontal Sub-Niche Rail,
 * Zero-Scan Inline SVGs, Unified Multi-Select Explorer & Minimalist Paginated Branch Pins Grid (< 285 LOC)
 */
const SEL = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';
const PILL = 'px-2.5 py-1 rounded-lg text-[11px] border inline-flex items-center gap-1.5 cursor-pointer kw-rf';
const SVG_EXT = '<svg class="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';
const SVG_ARROW_UR = '<svg class="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M7 7h10v10M7 17 17 7"/></svg>';
const SVG_IMG = '<svg class="w-4 h-4 kw-m shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>';
const SVG_CAL = '<svg class="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';

export function renderIntelTaxonomyExplorerRow() {
  return `<div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
<section id="keyword-taxonomy-explorer" class="kw-bento-12 p-5 rounded-2xl kw-w space-y-3.5" aria-label="Annotation, Search Volume and Category Tree Explorer">
<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
<div class="min-w-0">
<div class="flex items-center gap-2 flex-wrap">
<h3 class="text-sm font-bold kw-i tracking-tight">Annotation &amp; Taxonomy Explorer</h3>
<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] kw-n kw-p"><i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="formatSharedMatrixUpdated()"></span></span>
<span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p" x-text="formatNumber(kwTaxSummaryCounts.mapped) + ' / ' + formatNumber(kwTaxSummaryCounts.total) + ' mapped'"></span>
<template x-if="kwTaxSummaryCounts.pending > 0 || kwTaxSummaryCounts.unmapped > 0">
<span class="px-2 py-0.5 rounded-md text-[10px] kw-n kw-m border kw-b" x-text="(kwTaxSummaryCounts.pending > 0 ? (formatNumber(kwTaxSummaryCounts.pending) + ' pending') : '') + (kwTaxSummaryCounts.pending > 0 && kwTaxSummaryCounts.unmapped > 0 ? ' · ' : '') + (kwTaxSummaryCounts.unmapped > 0 ? (formatNumber(kwTaxSummaryCounts.unmapped) + ' unmapped') : '')"></span>
</template>
</div>
<p class="text-xs kw-m mt-0.5">Explore search volume, Pinterest category branches, standalone interests, and deduplicated branch pins across all six keyword surfaces.</p>
</div>
<div class="flex items-center gap-2 shrink-0 flex-wrap">
<div role="tablist" aria-label="Explorer view" class="inline-flex p-0.5 rounded-xl kw-s text-xs">
<button type="button" role="tab" :aria-selected="kwTaxViewMode === 'terms' ? 'true' : 'false'" @click="kwTaxSetViewMode('terms')" :class="kwTaxSegCls(kwTaxViewMode === 'terms')" class="px-2.5 py-1 rounded-lg inline-flex items-center gap-1 cursor-pointer kw-rf"><span>Matching Terms</span><span class="text-[10px] kw-n opacity-80" x-text="kwTaxFilteredRows.length"></span></button>
<button type="button" role="tab" :aria-selected="kwTaxViewMode === 'pins' ? 'true' : 'false'" @click="kwTaxSetViewMode('pins')" :class="kwTaxSegCls(kwTaxViewMode === 'pins')" class="px-2.5 py-1 rounded-lg inline-flex items-center gap-1 cursor-pointer kw-rf"><span>Branch Pins</span><span class="text-[10px] kw-n opacity-80" x-text="kwTaxBranchPinsTotal"></span></button>
</div>
<button type="button" @click="triggerKeywordTaxonomySync(false)" :disabled="kwTaxSyncBusy || !selectedKeyword?.id" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf"><i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="kwTaxSyncBusy ? 'animate-spin' : ''" aria-hidden="true"></i><span x-text="kwTaxSyncBusy ? 'Syncing…' : 'Sync Taxonomy'">Sync Taxonomy</span></button>
</div>
</div>
<div role="tablist" aria-label="Keyword taxonomy surfaces" class="flex items-center gap-1.5 flex-wrap">
<template x-for="surf in kwTaxSurfaces" :key="surf.key">
<button type="button" role="tab" :aria-selected="kwTaxSurface === surf.key ? 'true' : 'false'" @click="kwTaxSetSurface(surf.key)" :class="kwTaxSurfaceTabCls(surf.key)" class="px-3 py-1.5 rounded-xl text-xs border inline-flex items-center gap-1.5 cursor-pointer kw-rf"><span x-text="surf.label"></span><span class="px-1.5 py-0.2 rounded text-[10px] kw-n opacity-80" x-text="formatNumber(kwTaxSurfaceDisplayCount(surf.key))"></span></button>
</template>
</div>
<div class="p-3 rounded-xl kw-s space-y-2.5" aria-label="Taxonomy hierarchy navigation">
<div class="flex flex-wrap items-center justify-between gap-2">
<nav aria-label="Category hierarchy breadcrumb" class="flex flex-wrap items-center gap-1.5 text-xs min-w-0">
<button type="button" @click="kwTaxClearTreeFilter()" :aria-current="!kwTaxTreeFilter ? 'location' : null" :class="!kwTaxTreeFilter ? 'kw-pri font-semibold' : 'kw-btn'" class="px-2.5 py-1 rounded-lg text-[11px] kw-rf">All</button>
<template x-for="crumb in kwTaxBreadcrumbTrail" :key="crumb.path">
<span class="inline-flex items-center gap-1.5"><span class="text-xs kw-m" aria-hidden="true">&rsaquo;</span><button type="button" @click="kwTaxSelectBranch(crumb.path)" :aria-current="crumb.isCurrent ? 'location' : null" :class="crumb.isCurrent ? 'kw-pri font-semibold' : 'kw-btn'" class="px-2.5 py-1 rounded-lg text-[11px] kw-rf" x-text="crumb.name"></button></span>
</template>
<template x-if="kwTaxTreeFilter"><button type="button" @click="kwTaxClearTreeFilter()" class="px-2 py-1 rounded-lg text-[10px] font-semibold kw-act kw-rf">Clear</button></template>
</nav>
<div class="flex items-center gap-2 text-[11px] kw-n kw-m shrink-0">
<span x-text="kwTaxActiveBranchSummary.terms + ' terms · ' + kwTaxActiveBranchSummary.pins + ' pins'"></span>
<template x-if="kwTaxActiveBranchSummary.velocity !== null"><span class="px-1.5 py-0.5 rounded font-semibold" :class="kwTaxVelCls(kwTaxActiveBranchSummary.velocity)" x-text="formatSharedMatrixVelocity(kwTaxActiveBranchSummary.velocity)"></span></template>
</div>
</div>
<div class="flex flex-wrap items-center gap-1.5 pt-2 border-t kw-b" role="group" aria-label="Filter terms by taxonomy status">
<template x-for="st in kwTaxStatusOptions" :key="st.key">
<button type="button" @click="setKwTaxStatusFilter(st.key)" :aria-pressed="kwTaxStatusFilter === st.key ? 'true' : 'false'" :class="kwTaxStatusPillCls(st.key)" class="${PILL}"><span x-text="st.label"></span><span class="text-[10px] kw-n opacity-80" x-text="kwTaxStatusCounts[st.key]"></span></button>
</template>
</div>
<div x-show="kwTaxLoading" class="pt-2 border-t kw-b flex items-center gap-2 flex-wrap animate-pulse"><div class="h-8 w-32 rounded-xl kw-p"></div><div class="h-8 w-36 rounded-xl kw-p"></div></div>
<template x-if="!kwTaxLoading && kwTaxSubNicheCapsules.length > 0">
<div class="pt-2 border-t kw-b space-y-2" aria-label="Horizontal sub-niche capsule rail">
<div class="flex items-center justify-between gap-2 text-[10px] kw-n uppercase tracking-wider kw-m">
<span x-text="kwTaxTreeFilter ? 'Sub-Niche Capsules' : 'Category Capsules'"></span>
<template x-if="kwTaxFoldedMicroLeafCount > 0"><span x-text="'+' + kwTaxFoldedMicroLeafCount + ' micro-leaves in table'"></span></template>
</div>
<div class="flex flex-wrap items-center gap-2">
<template x-for="cap in kwTaxSubNicheCapsules" :key="cap.path">
<button type="button" @click="setKeywordTreeFilter(cap.path)" :aria-pressed="kwTaxTreeFilter === cap.path ? 'true' : 'false'" :title="kwTaxBranchDisplayLabel(cap.path)" :class="kwTaxCapsuleCls(cap.path)" class="px-3 py-1.5 rounded-xl border inline-flex items-center gap-2 text-xs cursor-pointer kw-rf">
<span class="font-semibold truncate max-w-[200px]" x-text="cap.name"></span>
<span class="text-[10px] kw-n opacity-80 whitespace-nowrap" x-text="cap.pin_count > 0 ? (cap.pin_count + ' pins') : (cap.annotation_count + ' terms')"></span>
<template x-if="cap.velocity_sum !== null"><span class="text-[10px] kw-n font-semibold whitespace-nowrap" :class="kwTaxTreeVelCls(cap.velocity_sum, kwTaxTreeFilter === cap.path)" x-text="formatSharedMatrixVelocity(cap.velocity_sum)"></span></template>
<template x-if="cap.child_count > 0"><span class="text-[11px] opacity-60" aria-hidden="true">&rsaquo;</span></template>
</button>
</template>
</div>
</div>
</template>
<template x-if="!kwTaxLoading && kwTaxSubNicheCapsules.length === 0 && !kwTaxTreeFilter && kwTaxExplorerRows.length === 0">
<p class="pt-2 border-t kw-b text-xs kw-m">No mapped category trees on this surface yet. Click Sync Taxonomy to resolve volumes &amp; trees.</p>
</template>
</div>
<template x-if="kwTaxPatternFilter">
<div class="px-3.5 py-2 rounded-xl kw-s flex items-center justify-between flex-wrap gap-2 text-xs">
<div class="flex items-center gap-2 flex-wrap min-w-0">
<span class="px-2 py-0.5 rounded kw-pri text-[10px] kw-n uppercase font-semibold shrink-0" x-text="kwTaxPatternBadge()"></span>
<span class="font-semibold kw-i break-words" x-text="kwTaxPatternFilter.label"></span>
<span class="text-[11px] kw-n kw-m" x-text="'(' + formatNumber(kwTaxBranchPinsTotal) + ' pins)'"></span>
</div>
<button type="button" @click="kwTaxClearPatternFilter()" class="px-2.5 py-1 rounded-lg kw-btn text-xs font-medium shrink-0 kw-rf">Clear Filter</button>
</div>
</template>
<div class="flex flex-wrap items-center justify-between gap-2">
<div x-show="kwTaxViewMode === 'terms'" class="flex flex-wrap items-center gap-2">
<div class="relative">
<i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
<input type="text" x-model="kwTaxSearch" @input="kwTaxPage = 1; kwTaxPinsPage = 1" aria-label="Search explorer terms" placeholder="Filter terms or trees…" class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-s kw-i kw-rf">
<button type="button" x-show="kwTaxSearch" @click="kwTaxSearch = ''; kwTaxPage = 1; kwTaxPinsPage = 1" aria-label="Clear search" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
</div>
<select x-model="kwTaxSourceFilter" @change="kwTaxPage = 1; kwTaxPinsPage = 1" aria-label="Filter source" class="${SEL}">
<option value="all">All Sources</option><option value="seed">Seed Keyword</option><option value="interest">Related Interests</option><option value="pivot">Guided Pivots</option><option value="expansion">Expansions</option><option value="annotation">SERP Annotations</option>
</select>
<select x-model="kwTaxSort" @change="kwTaxPage = 1" aria-label="Sort explorer" class="${SEL}">
<option value="velocity">Sort: 24h Velocity</option><option value="volume">Sort: Search Volume</option><option value="pin_count">Sort: Discovery Pins</option><option value="label">Sort: Term A-Z</option>
</select>
</div>
<div x-show="kwTaxViewMode === 'pins'" class="w-full flex flex-wrap items-center justify-between gap-2">
<p class="text-xs font-semibold kw-i kw-n" x-text="kwTaxBranchPinsTotal + ' unique discovery pin' + (kwTaxBranchPinsTotal === 1 ? '' : 's') + (kwTaxPatternFilter ? (' matching ' + kwTaxPatternFilter.label) : (kwTaxTreeFilter ? (' in ' + kwTaxBranchDisplayLabel(kwTaxTreeFilter)) : ''))"></p>
<select :value="kwTaxPinsSort" @change="kwTaxSetPinsSort($event.target.value)" aria-label="Sort branch pins" class="${SEL}">
<option value="velocity">Sort: 24h Velocity</option><option value="saves">Sort: Total Saves</option><option value="age">Sort: Newest First</option>
</select>
</div>
</div>
<div x-show="kwTaxViewMode === 'terms'" class="space-y-3">
<div class="p-2.5 rounded-xl kw-s flex flex-wrap items-center justify-between gap-2 text-xs">
<div class="flex items-center gap-2 kw-n">
<span class="px-2 py-0.5 rounded-md kw-p font-semibold text-[11px]" x-text="kwTaxSelectedSlugs.length + ' selected'"></span>
<template x-if="kwTaxSelectedSlugs.length > 0"><button type="button" @click="kwTaxClearSelection()" class="text-[11px] kw-m hover:underline cursor-pointer kw-rf">Clear</button></template>
</div>
<div class="flex flex-wrap items-center gap-1.5">
<button type="button" @click="kwTaxTrackSelected()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-pri inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="plus-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Track Keywords</span></button>
<template x-if="!activeFolderId && folders.length > 0">
<select x-model="kwTaxCampaignFolderId" aria-label="Target campaign" class="px-2 py-1.5 rounded-lg kw-w kw-t text-[11px] cursor-pointer kw-rf max-w-[160px]"><option value="">Target Campaign…</option><template x-for="f in folders" :key="f.id"><option :value="String(f.id)" x-text="decodeText(f.name)"></option></template></select>
</template>
<button type="button" @click="kwTaxAddSelectedToCampaign()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Add to Campaign</span></button>
<button type="button" @click="kwTaxCopySelected()" :disabled="kwTaxSelectedSlugs.length === 0" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="copy" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Copy</span></button>
</div>
</div>
<div class="rounded-xl kw-s overflow-hidden">
<div class="overflow-x-auto max-h-[540px] overflow-y-auto">
<table class="w-full text-left border-collapse text-xs">
<thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m kw-n">
<tr>
<th scope="col" class="py-2.5 px-3 w-9 text-center"><input type="checkbox" aria-label="Select all terms" @click="kwTaxToggleSelectAll()" :checked="kwTaxPaginatedRows.length > 0 && kwTaxPaginatedRows.every(r => kwTaxSelectedSlugs.includes(r.slug))" class="w-3.5 h-3.5 rounded"></th>
<th scope="col" class="py-2.5 px-3 min-w-[180px]">Annotation / Term</th>
<th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">Search Volume</th>
<th scope="col" class="py-2.5 px-3 whitespace-nowrap">Category Tree</th>
<th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">Pins</th>
<th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">24h Velocity</th>
</tr>
</thead>
<tbody class="divide-y kw-d">
<template x-for="row in kwTaxPaginatedRows" :key="row.slug">
<tr class="hover:bg-slate-50 dark:hover:bg-slate-900/60">
<td class="py-2.5 px-3 text-center"><input type="checkbox" :aria-label="'Select ' + decodeText(row.label)" :checked="kwTaxSelectedSlugs.includes(row.slug)" @change="kwTaxToggleSelect(row.slug)" class="w-3.5 h-3.5 rounded"></td>
<td class="py-2.5 px-3">
<div class="flex flex-col gap-1">
<div class="flex items-center gap-1.5 flex-wrap"><span class="font-semibold kw-i leading-snug" x-text="decodeText(row.label)"></span><template x-if="row._modifierChip"><span class="px-1.5 py-0.2 rounded text-[9px] font-medium kw-p" x-text="row._modifierChip"></span></template><template x-if="row.is_tracked"><span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-em kw-n">Tracked</span></template></div>
<div class="flex items-center gap-1 flex-wrap text-[9px] kw-n"><template x-for="src in row.sources" :key="row.slug + '-' + src"><span class="px-1.5 py-0.2 rounded kw-p" x-text="kwTaxFormatSourceLabel(src)"></span></template></div>
</div>
</td>
<td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span :class="kwTaxVolCls(row)" x-text="kwTaxFormatVolume(row)"></span></td>
<td class="py-2.5 px-3 max-w-xs">
<template x-if="row._crumbs && row._crumbs.length > 0">
<div class="flex items-center flex-wrap gap-1">
<template x-for="(seg, sIdx) in row._crumbs" :key="row.slug + '-s-' + sIdx">
<span class="inline-flex items-center gap-1"><template x-if="sIdx > 0"><span class="text-[10px] kw-m" aria-hidden="true">&rsaquo;</span></template><button type="button" @click="setKeywordTreeFilter(seg.branch_path)" :title="'Filter by ' + seg.branch_path" :class="kwTaxCrumbCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer kw-rf" x-text="seg.name"></button></span>
</template>
</div>
</template>
<template x-if="(!row._crumbs || row._crumbs.length === 0) && row._isStandalone">
<div class="inline-flex items-center gap-1"><button type="button" @click="setKeywordTreeFilter(STANDALONE_TREE_KEY)" :class="kwTaxCrumbCls(STANDALONE_TREE_KEY)" class="px-2 py-0.5 rounded text-[10px] font-medium border cursor-pointer kw-rf">Standalone</button><template x-if="row._standaloneUrl"><a :href="row._standaloneUrl" target="_blank" rel="noopener noreferrer" aria-label="Open Pinterest Ideas page" class="inline-flex items-center justify-center w-5 h-5 rounded kw-ico kw-rf">${SVG_EXT}</a></template></div>
</template>
<template x-if="(!row._crumbs || row._crumbs.length === 0) && !row._isStandalone"><span class="text-[11px] kw-n kw-m">&mdash;</span></template>
</td>
<td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span class="font-semibold kw-i" x-text="row.pin_count > 0 ? row.pin_count : '—'"></span></td>
<td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold" :class="kwTaxVelCls(row.daily_save_velocity)" x-text="formatSharedMatrixVelocity(row.daily_save_velocity)"></span></td>
</tr>
</template>
</tbody>
</table>
<div x-show="kwTaxLoading" class="p-8 text-center text-xs kw-m">Loading taxonomy surface…</div>
<div x-show="!kwTaxLoading && kwTaxFilteredRows.length === 0" class="p-8 text-center text-xs kw-m">No terms match the active surface and filter.</div>
</div>
<template x-if="kwTaxTotalPages > 1">
<div class="px-3.5 py-2.5 border-t kw-b kw-w flex items-center justify-between gap-2 text-[11px] kw-n">
<span class="kw-m" x-text="'Page ' + kwTaxEffectivePage + ' of ' + kwTaxTotalPages + ' (' + kwTaxFilteredRows.length + ' terms)'"></span>
<div class="flex items-center gap-1.5">
<button type="button" @click="kwTaxPage = Math.max(1, kwTaxEffectivePage - 1)" :disabled="kwTaxEffectivePage <= 1" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Prev</button>
<button type="button" @click="kwTaxPage = Math.min(kwTaxTotalPages, kwTaxEffectivePage + 1)" :disabled="kwTaxEffectivePage >= kwTaxTotalPages" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Next</button>
</div>
</div>
</template>
</div>
</div>
<div x-show="kwTaxViewMode === 'pins'" class="space-y-3">
<div x-show="kwTaxPinsLoading" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 animate-pulse"><template x-for="i in 3" :key="i"><div class="h-28 rounded-xl kw-p"></div></template></div>
<div x-show="!kwTaxPinsLoading && kwTaxBranchPins.length > 0" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
<template x-for="(pin, pIdx) in kwTaxBranchPins" :key="(pin.pin_id || 'kbp') + '-' + pIdx">
<article class="p-3 rounded-xl kw-s flex flex-col justify-between gap-2.5">
<div class="flex items-start gap-2.5">
<button type="button" @click="openPinInspector(pin)" :aria-label="'Inspect ' + decodeText(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden kw-p shrink-0 block cursor-pointer kw-rf">
<template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
<template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center">${SVG_IMG}</div></template>
</button>
<div class="min-w-0 flex-1 space-y-1">
<button type="button" @click="openPinInspector(pin)" class="text-left text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug cursor-pointer kw-rf" x-text="decodeText(pin.title || ('Pin #' + (pin.pin_id || '')))"></button>
<div class="flex items-center gap-1.5 flex-wrap kw-n text-[10px]">
<span class="px-1.5 py-0.2 rounded font-semibold" :class="kwTaxVelCls(pin.daily_save_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity)"></span>
<span class="kw-m" x-text="sharedMatrixFormatCount(pin.save_count ?? pin.metadata?.raw_saves) + ' saves'"></span>
<template x-if="formatNewbornAge(pin) || formatPinAge(pin)"><span class="inline-flex items-center gap-0.5 kw-m" :title="'Created: ' + formatPinCreated(pin)">${SVG_CAL}<span x-text="formatNewbornAge(pin) || formatPinAge(pin)"></span></span></template>
<span class="px-1.5 py-0.2 rounded text-[9px] kw-p shrink-0" x-text="formatPinCreationMethod(pin)"></span>
</div>
<template x-if="kwTaxPinAllTags(pin).length > 0">
<div class="flex items-center gap-1 flex-wrap">
<span class="px-1.5 py-0.2 rounded text-[9px] kw-p truncate max-w-[140px]" x-text="decodeText(kwTaxPinAllTags(pin)[0])"></span>
<template x-if="kwTaxPinAllTags(pin).length > 1"><button type="button" @click.stop="kwTaxOpenPinTagsPopover(pin, $event)" aria-haspopup="dialog" class="px-1.5 py-0.2 rounded text-[9px] kw-n font-semibold kw-p cursor-pointer kw-rf" :title="'Show ' + (kwTaxPinAllTags(pin).length - 1) + ' more annotations'" x-text="'+' + (kwTaxPinAllTags(pin).length - 1)"></button></template>
</div>
</template>
</div>
</div>
<div class="pt-1.5 border-t kw-b flex items-center justify-between gap-2 text-[10px] kw-n">
<div class="flex items-center gap-1.5 min-w-0 flex-wrap">
<span class="px-1.5 py-0.2 rounded kw-p whitespace-nowrap shrink-0" x-text="pin.surface_badge || kwTaxPinProvenanceBadge(pin) || 'SERP'"></span>
<template x-if="kwTaxPinDestUrl(pin) && kwTaxPinDomainLabel(pin)"><a :href="kwTaxPinDestUrl(pin)" target="_blank" rel="noopener noreferrer" class="kw-m hover:underline truncate max-w-[180px] kw-rf" x-text="kwTaxPinDomainLabel(pin)"></a></template>
<template x-if="!kwTaxPinDestUrl(pin) && kwTaxPinDomainLabel(pin)"><span class="kw-m truncate max-w-[180px]" x-text="kwTaxPinDomainLabel(pin)"></span></template>
</div>
<div class="flex items-center gap-2 shrink-0">
<button type="button" @click="openPinInspector(pin)" class="font-semibold kw-t hover:underline cursor-pointer kw-rf">Inspect</button>
<a :href="getPinDossierUrl(pin)" class="inline-flex items-center gap-0.5 font-semibold kw-i hover:underline kw-rf"><span>Dossier</span>${SVG_ARROW_UR}</a>
</div>
</div>
</article>
</template>
</div>
<div x-show="!kwTaxPinsLoading && kwTaxBranchPins.length === 0" class="py-10 text-center text-xs kw-m rounded-xl kw-s">No discovery pins match the active surface, branch, or term filter.</div>
<template x-if="kwTaxPinsTotalPages > 1">
<div class="px-3.5 py-2.5 rounded-xl kw-s flex items-center justify-between gap-2 text-[11px] kw-n">
<span class="kw-m" x-text="'Page ' + kwTaxPinsEffectivePage + ' of ' + kwTaxPinsTotalPages + ' (' + kwTaxBranchPinsTotal + ' pins)'"></span>
<div class="flex items-center gap-1.5">
<button type="button" @click="kwTaxSetPinsPage(kwTaxPinsEffectivePage - 1)" :disabled="kwTaxPinsEffectivePage <= 1 || kwTaxPinsLoading" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Prev</button>
<button type="button" @click="kwTaxSetPinsPage(kwTaxPinsEffectivePage + 1)" :disabled="kwTaxPinsEffectivePage >= kwTaxPinsTotalPages || kwTaxPinsLoading" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Next</button>
</div>
</div>
</template>
</div>
</section>
</div>`;
}
