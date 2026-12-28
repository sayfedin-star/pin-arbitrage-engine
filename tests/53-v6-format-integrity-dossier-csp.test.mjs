/**
 * tests/53-v6-format-integrity-dossier-csp.test.mjs
 *
 * Wave-1 Vertical 3 (`format-dossier-csp`) Behavioral Regression Suite (`< 450 LOC`, 0 node:fs):
 * 1. Pure L0 `isTrueIdeaPin`, `hasValidVideoSignal`, `resolveCanonicalPinFormat` & `window.PAE` mirror
 * 2. All 6 Surfaces format integrity + badge declutter (Dossier, Campaign, Keyword Studio, PinRow, Newborn, Watchlist Related)
 * 3. Pin Dossier bottom-up anti-chain dominant trees (Pin 1104648614905636505), `Standalone` badge & honest `null` volume
 * 4. Cloudflare RUM CSP, `/originals/` image fallback ladder & Promoted Ads lazy `236x` thumbnails
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../src/domain/pin-format.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import { extractCreationMethodAndMedia } from '../src/core/pinterest/pin-formatter-helpers.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import {
  buildPinCategoryRows,
  computePinTaxonomySummaryStats
} from '../src/modules/pins/dossier-taxonomy.mjs';
import { fetchPinterestInterestTaxonomyOutcome, clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import { resolveCanonicalMediaFormat } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { formatDisplacedPinRow } from '../src/modules/keywords/displaced-helpers.mjs';
import { normalizeSurfaceCandidatePin } from '../src/modules/newborn/surface-normalizers.mjs';
import { classifyPinProvenance } from '../src/modules/newborn/intelligence.mjs';
import { upsertCandidateGraphEdges } from '../src/modules/related-pins/graph-writer.mjs';
import { buildPageHtmlHeaders } from '../src/http/security-and-response.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { renderPinRowTemplate } from '../src/ui/pin-row.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { renderSerpStudioPromotedTab } from '../src/ui/keywords/serp-studio-promoted-tab.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }
];

describe('53.1 — Pure L0 isTrueIdeaPin, hasValidVideoSignal & resolveCanonicalPinFormat + PAE Shell Mirror', () => {
  it('enforces hard outbound veto BEFORE story_pin_data and strict non-empty video signal detection', () => {
    // Outbound blog pin with single-page story_pin_data + stale IDEA PIN metadata MUST NEVER be Idea Pin
    const outboundBlogPin = {
      pin_id: '1104648614905636505',
      domain: 'mybakingblog.com',
      destination_url: 'https://mybakingblog.com/christmas-cookies/',
      is_linkless: false,
      creation_method: 'idea_pin',
      story_pin_data: { id: '991', pages: [{ blocks: [{ block_type: 1 }] }] },
      metadata: { format: 'IDEA PIN', is_idea_pin: true }
    };
    assert.equal(isTrueIdeaPin(outboundBlogPin), false);
    assert.equal(resolveCanonicalPinFormat(outboundBlogPin), 'STANDARD IMAGE');
    assert.equal(resolveCanonicalPinFormat(outboundBlogPin, { style: 'title' }), 'Standard Image');

    // Hard outbound veto via external URL alone or is_linkless === false alone
    assert.equal(isTrueIdeaPin({ is_linkless: false, story_pin_data: { pages: [{}, {}] } }), false);
    assert.equal(isTrueIdeaPin({ clean_domain: 'recipes.com', is_idea_pin: true }), false);
    assert.equal(isTrueIdeaPin({ article_url: 'https://recipes.com/soup', story_pin_data_id: '12345' }), false);

    // Authentic linkless Idea Pin (with story_pin_data, is_go_linkless, or persisted linkless IDEA PIN)
    assert.equal(isTrueIdeaPin({ is_linkless: true, domain: 'Uploaded by user', story_pin_data: { id: '55', pages: [{ blocks: [{ block_type: 1 }] }] } }), true);
    assert.equal(isTrueIdeaPin({ is_go_linkless: true, link: 'https://ignored.com/x', domain: 'pinterest.com', story_pin_data_id: '888' }), true);
    assert.equal(isTrueIdeaPin({ is_linkless: true, domain: '', metadata: { format: 'IDEA PIN' } }), true);
    assert.equal(resolveCanonicalPinFormat({ is_linkless: true, is_idea_pin: true }), 'IDEA PIN');
    assert.equal(resolveCanonicalPinFormat({ is_linkless: true, is_idea_pin: true }, { style: 'title' }), 'Idea Pin');

    // Plain linkless uploaded image or empty {} story_pin_data is NOT an Idea Pin
    assert.equal(isTrueIdeaPin({ is_linkless: true, domain: '', story_pin_data: {} }), false);
    assert.equal(resolveCanonicalPinFormat({ is_linkless: true, domain: '' }), 'STANDARD IMAGE');

    // Strict hasValidVideoSignal: NEVER truthy on empty {} or image-only story_pin_data
    assert.equal(hasValidVideoSignal({}), false);
    assert.equal(hasValidVideoSignal({ videos: {} }), false);
    assert.equal(hasValidVideoSignal({ videos: { video_list: {} } }), false);
    assert.equal(hasValidVideoSignal({ story_pin_data: {} }), false);
    assert.equal(hasValidVideoSignal({ story_pin_data: { pages: [{ blocks: [{ block_type: 1, video: {} }] }] } }), false);
    assert.equal(hasValidVideoSignal({ is_video: true }), true);
    assert.equal(hasValidVideoSignal({ video_url: 'https://v.pinimg.com/test.mp4' }), true);
    assert.equal(hasValidVideoSignal({ videos: { video_list: { V_720P: { url: 'https://v.pinimg.com/a.mp4' } } } }), true);
    assert.equal(hasValidVideoSignal({ story_pin_data: { total_video_duration: 12000 } }), true);
    assert.equal(hasValidVideoSignal({ story_pin_data: { pages: [{ blocks: [{ video: { duration: 4000 } }] }] } }), true);
    assert.equal(resolveCanonicalPinFormat({ is_video: true, domain: 'blog.com', creation_method: 'idea_pin' }), 'VIDEO PIN');
  });

  it('mirrors isTrueIdeaPin, resolvePinFormat, hardened formatPinMethod, and /originals/ ladder on window.PAE', () => {
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('pin-details').code,
      factoryExpr: "window.pinDetailApp('1104648614905636505')",
      pathname: '/pin/1104648614905636505'
    });
    const pae = rig.win.PAE;
    const outbound = { domain: 'foodblog.com', destination_url: 'https://foodblog.com/post', creation_method: 'idea_pin', metadata: { format: 'IDEA PIN' } };
    const linklessIdea = { is_linkless: true, is_idea_pin: true, domain: '', creation_method: 'idea_pin' };

    assert.equal(pae.isTrueIdeaPin(outbound), false);
    assert.equal(pae.isTrueIdeaPin(linklessIdea), true);
    assert.equal(pae.resolvePinFormat(outbound), 'STANDARD IMAGE');
    assert.equal(pae.resolvePinFormat(linklessIdea, { style: 'title' }), 'Idea Pin');
    assert.equal(pae.formatPinMethod('idea_pin', outbound), 'Standard');
    assert.equal(pae.formatPinMethod('idea_pin', linklessIdea), 'Idea Pin');

    // Pin Dossier client telemetry left-rail format label
    const app = rig.appInstance;
    app.dossier = { creative: { ...outbound, is_linkless: false, clean_domain: 'foodblog.com' } };
    assert.equal(app.getMediaFormatLabel(), 'Standard Image');
    assert.equal(app.formatCreationMethodLabel, undefined);
    assert.equal(app.formatPinCreationMethod(app.dossier?.creative), 'Pinterest Platform');
    assert.equal(app.formatPinCreationMethod({ creation_method: 'tailwind' }), 'Tailwind');

    app.dossier = { creative: { ...linklessIdea } };
    assert.equal(app.getMediaFormatLabel(), 'Idea Pin');
    app.dossier = { creative: { is_video: true, clean_domain: 'foodblog.com', is_linkless: false } };
    assert.equal(app.getMediaFormatLabel(), 'Video Pin');

    // /originals/ 403 fallback ladder: /originals/ -> /1200x/ -> /736x/ -> /564x/ -> /474x/ -> /236x/ -> SVG
    const img = { src: 'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg', dataset: {}, onerror: () => {} };
    const visited = [];
    for (let step = 0; step < 6; step++) {
      rig.win.handlePinImgError(img);
      visited.push(img.src);
    }
    assert.deepEqual(visited.slice(0, 5), [
      'https://i.pinimg.com/1200x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/736x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/564x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/474x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/236x/aa/bb/cc/hash.jpg'
    ]);
    assert.ok(visited[5].startsWith('data:image/svg+xml;utf8,'));
    assert.equal(img.onerror, null);
  });
});

describe('53.2 — All 6 Surfaces Format Integrity, Badge Declutter & Watchlist Related Guard', () => {
  it('enforces canonical truth across Formatter, Meta, Ingest, Dossier, Campaign, Keyword Studio, Newborn & PinRow', () => {
    // 1. Formatter + Meta + Ingest + Dossier
    const blogWithStory = {
      pin_id: '1104648614905636505',
      title: 'Easy Holiday Cookies',
      domain: 'bakingblog.com',
      link: 'https://bakingblog.com/cookies',
      videos: {},
      story_pin_data: { pages: [{ blocks: [{ block_type: 1 }] }] },
      creation_method: 'idea_pin',
      metadata: { format: 'IDEA PIN' }
    };
    const fmtMedia = extractCreationMethodAndMedia(blogWithStory, { hasExplicitSaves: true, isUnhydratedStub: false });
    assert.equal(fmtMedia.isIdeaPin, false);
    assert.equal(fmtMedia.isVideoPin, false);
    assert.notEqual(fmtMedia.method, 'idea_pin');

    const scrubbedMeta = buildRichPinMetadataPayload(blogWithStory, { format: 'IDEA PIN', is_idea_pin: true });
    assert.equal(scrubbedMeta.format, 'STANDARD IMAGE');
    assert.equal('is_idea_pin' in scrubbedMeta, false);
    assert.equal(scrubbedMeta.is_video, undefined);

    const linklessIdeaMeta = buildRichPinMetadataPayload({
      pin_id: '1104648614905636506',
      is_linkless: true,
      domain: 'Uploaded by user',
      story_pin_data: { id: 's1', pages: [{ blocks: [{ block_type: 1 }] }] }
    });
    assert.equal(linklessIdeaMeta.is_idea_pin, true, 'Must persist compact is_idea_pin before stripping story_pin_data');
    assert.equal('story_pin_data' in linklessIdeaMeta, false);

    const batch = prepareBatchIngestionPayload([blogWithStory], { pillar: 'keyword' });
    assert.equal(batch.rows[0].is_video, false);
    assert.notEqual(batch.rows[0].creation_method, 'idea_pin');
    assert.equal(batch.rows[0].metadata.format, 'STANDARD IMAGE');

    const dossier = buildUnifiedDossier({
      pin: { ...blogWithStory, is_linkless: false, clean_domain: 'bakingblog.com', destination_url: 'https://bakingblog.com/cookies', save_count: 120, metadata: { format: 'IDEA PIN', creation_method: 'idea_pin' } },
      cleanPinId: '1104648614905636505'
    });
    assert.equal(dossier.creative.is_idea_pin, false);
    assert.equal(dossier.creative.is_video, false);
    assert.notEqual(dossier.creative.creation_method, 'idea_pin');

    // 2. Campaign Overview format model + decluttered table HTML
    assert.equal(resolveCanonicalMediaFormat({ domain: 'bakingblog.com', is_linkless: false }, { format: 'IDEA PIN' }), 'Standard Image');
    assert.equal(resolveCanonicalMediaFormat({ is_linkless: true, domain: '' }, { format: 'IDEA PIN' }), 'Idea Pin');
    const campTableHtml = getFoldersCrossoverTableHtml();
    assert.equal(campTableHtml.includes("sp.format || 'Standard Image'"), false);
    assert.equal(campTableHtml.includes('sp.aspect_ratio'), false);
    assert.ok(campTableHtml.includes("resolvePinImageUrl(sp.image_url, '236x')"));

    // 3. Keyword Studio displaced + client inspector + cards/table/drawer/promoted HTML
    const displaced = formatDisplacedPinRow({
      pin_id: '1104648614905636505',
      domain: 'bakingblog.com',
      destination_url: 'https://bakingblog.com/cookies',
      videos: {},
      creation_method: 'idea_pin',
      metadata: { format: 'IDEA PIN', is_idea_pin: true }
    });
    assert.equal(displaced.is_video, false);
    assert.notEqual(displaced.creation_method, 'idea_pin');
    assert.equal(displaced.metadata.format, 'STANDARD IMAGE');
    assert.equal('is_idea_pin' in displaced.metadata, false);

    const kwHtml = getKeywordsPageHtml();
    assert.ok(kwHtml.includes('<option value="STANDARD IMAGE">Standard Image</option>'));
    assert.ok(kwHtml.includes("resolvePinImageUrl(pin.image_url, '236x')"));
    assert.ok(kwHtml.includes("resolvePinImageUrl(dossierData?.creative?.image_url || activeInspectorPin?.image_url, '474x')"));
    assert.equal(kwHtml.includes("|| 'Standard Image'"), false, 'Cards must not render Standard Image pill clutter');

    const promotedHtml = renderSerpStudioPromotedTab();
    assert.ok(promotedHtml.includes("resolvePinImageUrl(ad.image_url, '236x')"));
    assert.ok(promotedHtml.includes('loading="lazy"'));
    assert.ok(promotedHtml.includes('onerror="window.handlePinImgError&&window.handlePinImgError(this)"'));

    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords'
    });
    assert.equal(kwRig.appInstance.getCanonicalPinFormat(blogWithStory), 'STANDARD IMAGE');
    assert.equal(kwRig.appInstance.getNonStandardFormatBadge, undefined);
    assert.equal(kwRig.appInstance.getCanonicalPinFormat({ is_linkless: true, is_idea_pin: true }, 'title'), 'Idea Pin');

    // 4. Shared PinRow declutter
    const rowHtml = renderPinRowTemplate();
    assert.equal(rowHtml.includes("|| 'Standard'"), false);
    assert.ok(rowHtml.includes("window.PAE.resolvePinFormat(pin, { style: 'title' })"));

    // 5. Newborn surface normalizer + intelligence + client formatter
    const nbCand = normalizeSurfaceCandidatePin({
      id: '1104648614905636505',
      title: 'Blog Recipe',
      domain: 'bakingblog.com',
      link: 'https://bakingblog.com/cookies',
      videos: {},
      story_pin_data: { pages: [{ blocks: [{ block_type: 1 }] }] },
      creation_method: 'idea_pin'
    });
    assert.equal(nbCand.is_video, false);
    assert.equal(nbCand.is_idea_pin, false);
    assert.notEqual(nbCand.raw_creation_method, 'idea_pin');
    assert.notEqual(classifyPinProvenance({ ...nbCand, upload_provenance: 'IDEA_PIN' }).upload_provenance, 'IDEA_PIN');
    assert.equal(classifyPinProvenance({ is_linkless: true, is_idea_pin: true, domain: '' }).upload_provenance, 'IDEA_PIN');

    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: 'newbornStudioApp()',
      pathname: '/discover'
    });
    assert.equal(nbRig.appInstance.formatCreationMethodLabel, undefined);
    assert.equal(nbRig.appInstance.getPinCanonicalFormat, undefined);
    assert.equal(nbRig.appInstance.formatPinCreationMethod('idea_pin'), 'Pinterest Platform');
    assert.equal(nbRig.appInstance.formatPinCreationMethod('tailwind'), 'Tailwind');
    assert.equal(nbRig.appInstance.formatPinMethod('idea_pin', blogWithStory), 'Standard');
    assert.equal(nbRig.appInstance.formatPinMethod('idea_pin', { is_linkless: true, is_idea_pin: true }), 'Idea Pin');
    assert.equal(nbRig.win.PAE.resolvePinFormat({ is_linkless: true, is_idea_pin: true }, { style: 'title' }), 'Idea Pin');
  });

  it('retires POST /api/watchlist/pins/extract-related (404, 0 egress) and prevents empty {} videos/story_pin_data from setting is_video:true on candidate_graph_nodes writes', async () => {
    const insertedEdgeCalls = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/INSERT INTO candidate_graph_nodes/i.test(q)) insertedEdgeCalls.push({ q, vals });
      return [];
    });
    const app = makeTestApp({ sql });
    let fetchCalls = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
        async () => {
          const res = await app.inject({
            method: 'POST',
            url: '/api/watchlist/pins/extract-related',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ pin_id: '1104648614905636505', execution_mode: 'direct' })
          });
          assert.equal(res.statusCode, 404, 'Retired direct watchlist related-pins route must return 404');
          assert.equal(fetchCalls, 0, 'Retired route must execute 0 outbound Pinterest calls');
          assert.equal(insertedEdgeCalls.length, 0);
        }
      );
    } finally {
      await app.close();
    }

    const rawCandidate = {
      id: '1104648614905636999',
      type: 'pin',
      title: 'Outbound Blog Candidate',
      domain: 'cookies.com',
      link: 'https://cookies.com/recipe',
      videos: {},
      story_pin_data: {},
      images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/abc.jpg' } }
    };
    const isVideo = hasValidVideoSignal(rawCandidate);
    assert.equal(isVideo, false, 'Empty videos:{} and story_pin_data:{} must NEVER produce is_video=true');
    const out = await upsertCandidateGraphEdges(sql, [{
      seed_pin_id: '1104648614905636505',
      candidate_pin_id: rawCandidate.id,
      title: rawCandidate.title,
      domain: rawCandidate.domain,
      destination_url: rawCandidate.link,
      image_url: rawCandidate.images.orig.url,
      is_video: isVideo
    }], { mode: 'deep' });
    assert.equal(out.upsertedCount, 1);
    assert.equal(insertedEdgeCalls.length, 1);
    const payloadJson = insertedEdgeCalls[0].vals.find((v) => typeof v === 'string' && v.includes(rawCandidate.id));
    const rows = JSON.parse(payloadJson || '[]');
    assert.equal(rows[0].is_video, false);
  });
});

describe('53.3 — Pin Dossier Flat Taxonomy Rows, Standalone Badge & Honest Null Volume', () => {
  it('builds deduplicated pin_category_rows and summary stats for Pin 1104648614905636505', () => {
    const rows = buildPinCategoryRows({
      visualAnnotations: [
        'Christmas Sugar Cookies',
        'Easy Holiday Cookies',
        'Sugar Cookie Recipes'
      ],
      taxonomyCacheRows: [
        { filter_key: 'christmas-sugar-cookies', payload: { seo_breadcrumbs: ['Christmas Cookies'], internal_search_count: 14000 } },
        { filter_key: 'easy-holiday-cookies', payload: { seo_breadcrumbs: ['Christmas Cookies', 'Easy Baking'], internal_search_count: 9200 } },
        { filter_key: 'sugar-cookie-recipes', payload: { seo_breadcrumbs: ['Dessert', 'Cookie Recipes'], internal_search_count: 7998 } }
      ]
    });
    assert.equal(rows.length, 3);
    const stats = computePinTaxonomySummaryStats(rows);
    assert.equal(stats.total_search_volume, 31198);
    assert.equal(stats.resolved_count, 3);

    const pinHtml = getPinDetailPageHtml('1104648614905636505');
    assert.ok(pinHtml.includes('pinTaxBubbles') && pinHtml.includes('pinTaxClickBubble(cap)'));
    assert.ok(pinHtml.includes('row.is_standalone') && pinHtml.includes('>Standalone</a>'));
    assert.ok(pinHtml.includes("row.search_volume !== null && row.search_volume !== undefined"));
  });

  it('emits Standalone badge metadata on Christmas Cookies 2026 and honest null volume vs explicit 0', async () => {
    clearInterestVolumeCachesForTest();
    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('easy-xmas-cookies')) {
        return new Response(JSON.stringify({ resource_response: { data: { id: '911111', key: 'easy xmas cookies', url_name: 'easy-xmas-cookies', seo_breadcrumbs: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ resource_response: { data: { id: '922222', key: 'explicit zero term', url_name: 'explicit-zero-term', internal_search_count: '0', seo_breadcrumbs: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      const missingVol = await fetchPinterestInterestTaxonomyOutcome('easy xmas cookies', { force: true });
      assert.equal(missingVol.outcome, 'mapped');
      assert.equal(missingVol.data.search_volume, null);
      assert.equal(missingVol.data.has_explicit_volume, false);

      const explicitZero = await fetchPinterestInterestTaxonomyOutcome('explicit zero term', { force: true });
      assert.equal(explicitZero.outcome, 'mapped');
      assert.equal(explicitZero.data.search_volume, 0);
      assert.equal(explicitZero.data.has_explicit_volume, true);
    });

    const pinCategoryRows = buildPinCategoryRows({
      visualAnnotations: ['Christmas Cookies 2026', 'easy-xmas-cookies', 'Explicit Zero Term'],
      taxonomyCacheRows: [
        { filter_key: 'christmas-cookies-2026', payload: { id: '945678901', url_name: 'christmas-cookies-2026', internal_search_count: 7478, has_explicit_volume: true, seo_breadcrumbs: [] } },
        { filter_key: 'easy-xmas-cookies', payload: { id: '911111', url_name: 'easy-xmas-cookies', internal_search_count: 0, has_explicit_volume: false, seo_breadcrumbs: [] } },
        { filter_key: 'explicit-zero-term', payload: { id: '922222', url_name: 'explicit-zero-term', internal_search_count: 0, has_explicit_volume: true, seo_breadcrumbs: [] } }
      ]
    });
    const stats = computePinTaxonomySummaryStats(pinCategoryRows);
    const standalone = pinCategoryRows.find((a) => a.term === 'Christmas Cookies 2026');
    const unindexed = pinCategoryRows.find((a) => a.term === 'easy-xmas-cookies');
    const zeroRow = pinCategoryRows.find((a) => a.term === 'Explicit Zero Term');
    assert.equal(standalone.taxonomy_status, 'mapped');
    assert.equal(standalone.breadcrumbs.length, 0);
    assert.equal(standalone.idea_url, 'https://www.pinterest.com/ideas/christmas-cookies-2026/945678901/');
    assert.equal(standalone.search_volume, 7478);
    assert.equal(unindexed.search_volume, null, 'Legacy unverified 0 must become null (-> — in UI)');
    assert.equal(zeroRow.search_volume, 0, 'Explicit Pinterest 0 must stay numeric 0');
    assert.equal(stats.total_search_volume, 7478);
  });
});

describe('53.4 — Cloudflare RUM CSP', () => {
  it('permits Cloudflare RUM origins in CSP while preserving strict self-first directives', () => {
    const csp = String(buildPageHtmlHeaders()['Content-Security-Policy'] || '');
    assert.match(csp, /script-src 'self' 'unsafe-inline' 'unsafe-eval' https:\/\/static\.cloudflareinsights\.com;/);
    assert.match(csp, /connect-src 'self' https:\/\/cloudflareinsights\.com https:\/\/static\.cloudflareinsights\.com;/);
    assert.equal(csp.includes('cdn.tailwindcss.com'), false);
  });
});
