/**
 * tests/53-v6-format-integrity-dossier-csp.test.mjs
 *
 * Wave-1 Vertical 3 (`format-dossier-csp`) Behavioral Regression Suite (`< 450 LOC`, 0 node:fs):
 * 1. Pure L0 `isTrueIdeaPin`, `hasValidVideoSignal`, `resolveCanonicalPinFormat` & `window.PAE` mirror
 * 2. All 6 Surfaces format integrity + badge declutter (Dossier, Campaign, Keyword Studio, PinRow, Newborn, Watchlist Related)
 * 3. Pin Dossier bottom-up anti-chain dominant trees (Pin 1104648614905636505), `Standalone` badge & honest `null` volume
 * 4. Cloudflare RUM CSP, `/originals/` image fallback ladder & Promoted Ads lazy `236x` thumbnails
 * 5. Idempotent Zero-DDL PG16 hygiene script `runPinFormatAndTaxonomyDataHygiene` (dry-run + write)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../src/domain/pin-format.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import { extractCreationMethodAndMedia } from '../src/core/pinterest/pin-formatter-helpers.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { synthesizeCanonicalMasterRecord } from '../src/modules/pins/dossier-normalizers.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { buildDominantCategoryTrees } from '../src/modules/pins/dossier-taxonomy.mjs';
import { resolveAnnotationsIntel } from '../src/modules/pins/annotations-intel.mjs';
import { fetchPinterestInterestTaxonomyOutcome, clearInterestVolumeCaches } from '../src/modules/keywords/trends-interest.mjs';
import { resolveCanonicalMediaFormat } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { formatDisplacedPinRow } from '../src/modules/keywords/displaced-helpers.mjs';
import { normalizeSurfaceCandidatePin } from '../src/modules/newborn/surface-normalizers.mjs';
import { classifyPinProvenance } from '../src/modules/newborn/intelligence.mjs';
import { HTML_HEADERS } from '../src/http/security-and-response.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { renderPinRowTemplate } from '../src/ui/pin-row.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { renderSerpStudioPromotedTab } from '../src/ui/keywords/serp-studio-promoted-tab.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { runPinFormatAndTaxonomyDataHygiene } from '../scripts/hygiene-pin-formats-and-taxonomy.mjs';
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
    assert.equal(app.formatCreationMethodLabel(), 'Pinterest Platform');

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
    assert.equal(scrubbedMeta.is_video, false);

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

    const synth = synthesizeCanonicalMasterRecord({ pin: { ...blogWithStory, is_linkless: false, clean_domain: 'bakingblog.com', destination_url: 'https://bakingblog.com/cookies', metadata: { format: 'IDEA PIN', creation_method: 'idea_pin' } } });
    assert.equal(synth.is_idea_pin, false);
    assert.equal(synth.is_video, false);
    assert.equal(synth.metadata.format, 'STANDARD IMAGE');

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
    assert.equal(kwRig.appInstance.getNonStandardFormatBadge(blogWithStory), '');
    assert.equal(kwRig.appInstance.getNonStandardFormatBadge({ is_linkless: true, is_idea_pin: true }), 'Idea Pin');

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
    assert.notEqual(nbRig.appInstance.formatCreationMethodLabel('idea_pin', blogWithStory), 'Idea Pin');
    assert.equal(nbRig.appInstance.formatCreationMethodLabel('idea_pin', { is_linkless: true, is_idea_pin: true }), 'Idea Pin');
  });

  it('prevents empty {} videos/story_pin_data from setting is_video:true on Watchlist Related Pins direct extraction', async () => {
    const insertedEdgeCalls = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'direct', pin_graph_rules: {} }];
      if (/FROM workspace_watchlist/i.test(q)) return [{ entity_key: '1104648614905636505' }];
      if (/INSERT INTO candidate_graph_nodes/i.test(q)) insertedEdgeCalls.push({ q, vals });
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(
        async () => new Response(JSON.stringify({
          resource_response: {
            data: [{
              id: '1104648614905636999',
              type: 'pin',
              title: 'Outbound Blog Candidate',
              domain: 'cookies.com',
              link: 'https://cookies.com/recipe',
              videos: {},
              story_pin_data: {},
              images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/abc.jpg' } }
            }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => {
          const res = await app.inject({
            method: 'POST',
            url: '/api/watchlist/pins/extract-related',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ pin_id: '1104648614905636505', execution_mode: 'direct' })
          });
          assert.equal(res.statusCode, 200, res.body);
          assert.ok(insertedEdgeCalls.length >= 1, 'Expected candidate_graph_nodes upsert');
          const hasFalseVideo = insertedEdgeCalls.some((c) => c.vals.some((v) => Array.isArray(v) ? v.includes(true) : v === true));
          assert.equal(hasFalseVideo, false, 'Empty videos:{} and story_pin_data:{} must NEVER produce is_video=true');
        }
      );
    } finally {
      await app.close();
    }
  });
});

describe('53.3 — Pin Dossier Anti-Chain Dominance, Standalone Badge & Honest Null Volume', () => {
  it('prunes nested parent/child prefixes into a strict anti-chain on Pin 1104648614905636505 (4 distinct branches)', () => {
    const trees = buildDominantCategoryTrees({
      visualAnnotations: [
        'Christmas Sugar Cookies',
        'Easy Holiday Cookies',
        'Christmas Cookies',
        'Christmas Party Snacks',
        'Holiday Finger Food',
        'Sugar Cookie Recipes',
        'Cookie Exchange Gifts'
      ],
      taxonomyCacheRows: [
        { filter_key: 'christmas-sugar-cookies', payload: { seo_breadcrumbs: ['Christmas Cookies'], internal_search_count: 14000 } },
        { filter_key: 'easy-holiday-cookies', payload: { seo_breadcrumbs: ['Christmas Cookies', 'Easy Baking'], internal_search_count: 9200 } },
        { filter_key: 'christmas-party-snacks', payload: { seo_breadcrumbs: ['Finger Food'], internal_search_count: 11000 } },
        { filter_key: 'holiday-finger-food', payload: { seo_breadcrumbs: ['Finger Food', 'Party Snacks'], internal_search_count: 6800 } },
        { filter_key: 'sugar-cookie-recipes', payload: { seo_breadcrumbs: ['Dessert', 'Cookie Recipes'], internal_search_count: 7998 } },
        { filter_key: 'cookie-exchange-gifts', payload: { seo_breadcrumbs: ['Gifts', 'Christmas Gifts', 'Christmas Cookie Exchange Gifts'], internal_search_count: 1720 } },
        // Deep parent/child stacking stress tag: should NEVER cause both 'Gifts' and 'Gifts > ...' to stack
        { filter_key: 'christmas-cookies-2026', payload: { seo_breadcrumbs: [], internal_search_count: 7478 } }
      ]
    });

    assert.equal(trees.length, 4);
    assert.deepEqual(trees.map((t) => [t.path_text, t.hit_count]), [
      ['Christmas Cookies', 2],
      ['Finger Food', 2],
      ['Dessert > Cookie Recipes', 1],
      ['Gifts > Christmas Gifts > Christmas Cookie Exchange Gifts', 1]
    ]);
    assert.equal(trees[2].max_search_volume, 7998);
    assert.equal(trees[3].max_search_volume, 1720);

    // Anti-chain invariant check: ZERO nested pairs even when a 3-tag chain exists
    const nestedTrees = buildDominantCategoryTrees({
      visualAnnotations: ['T1', 'T2', 'T3'],
      taxonomyCacheRows: [
        { filter_key: 't1', payload: { seo_breadcrumbs: ['Food and Drink'], internal_search_count: 100 } },
        { filter_key: 't2', payload: { seo_breadcrumbs: ['Food and Drink', 'Dessert'], internal_search_count: 200 } },
        { filter_key: 't3', payload: { seo_breadcrumbs: ['Food and Drink', 'Dessert', 'Cookies'], internal_search_count: 300 } }
      ]
    });
    for (const x of nestedTrees) {
      for (const y of nestedTrees) {
        assert.equal(y.path_text.startsWith(`${x.path_text} > `), false, `Nested stacking forbidden: ${x.path_text} vs ${y.path_text}`);
      }
    }
    assert.equal(nestedTrees.length, 1);
    assert.equal(nestedTrees[0].path_text, 'Food and Drink > Dessert');

    const pinHtml = getPinDetailPageHtml('1104648614905636505');
    assert.ok(pinHtml.includes('pinTaxBubbles') && pinHtml.includes('pinTaxClickBubble(cap)'));
    assert.ok(pinHtml.includes('row.is_standalone') && pinHtml.includes('>Standalone</a>'));
    assert.ok(pinHtml.includes("row.search_volume !== null && row.search_volume !== undefined"));
  });

  it('emits Standalone badge metadata on Christmas Cookies 2026 and honest null volume vs explicit 0', async () => {
    clearInterestVolumeCaches();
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

    const intel = await resolveAnnotationsIntel({
      annotations: [
        { name: 'Christmas Cookies 2026', idea_id: null, url: null },
        { name: 'easy-xmas-cookies', idea_id: null, url: null },
        { name: 'Explicit Zero Term', idea_id: null, url: null }
      ],
      fetchInterestFn: async (term) => {
        if (term === 'Christmas Cookies 2026') {
          return { success: true, id: '945678901', url_name: 'christmas-cookies-2026', internal_search_count: 7478, has_explicit_volume: true, seo_breadcrumbs: [] };
        }
        if (term === 'easy-xmas-cookies') {
          return { success: true, id: '911111', url_name: 'easy-xmas-cookies', internal_search_count: 0, has_explicit_volume: false, seo_breadcrumbs: [] };
        }
        return { success: true, id: '922222', url_name: 'explicit-zero-term', internal_search_count: 0, has_explicit_volume: true, seo_breadcrumbs: [] };
      }
    });

    const standalone = intel.annotations.find((a) => a.annotation === 'Christmas Cookies 2026');
    const unindexed = intel.annotations.find((a) => a.annotation === 'easy-xmas-cookies');
    const zeroRow = intel.annotations.find((a) => a.annotation === 'Explicit Zero Term');
    assert.equal(standalone.is_standalone, true);
    assert.equal(standalone.standalone_url, 'https://www.pinterest.com/ideas/christmas-cookies-2026/945678901/');
    assert.equal(standalone.search_volume, 7478);
    assert.equal(unindexed.search_volume, null, 'Legacy unverified 0 must become null (-> — in UI)');
    assert.equal(zeroRow.search_volume, 0, 'Explicit Pinterest 0 must stay numeric 0');
    assert.equal(intel.total_search_volume, 7478);
  });
});

describe('53.4 — Cloudflare RUM CSP & Idempotent Zero-DDL PG16 Hygiene Script', () => {
  it('permits Cloudflare RUM origins in CSP while preserving strict self-first directives', () => {
    const csp = String(HTML_HEADERS['Content-Security-Policy'] || '');
    assert.match(csp, /script-src 'self' 'unsafe-inline' 'unsafe-eval' https:\/\/static\.cloudflareinsights\.com;/);
    assert.match(csp, /connect-src 'self' https:\/\/cloudflareinsights\.com https:\/\/static\.cloudflareinsights\.com;/);
    assert.equal(csp.includes('cdn.tailwindcss.com'), false);
  });

  it('executes dry-run and idempotent transactional write repairs in runPinFormatAndTaxonomyDataHygiene', async () => {
    const drySql = createMockSql((q) => {
      if (/FROM universal_master_pins/i.test(q)) return [{ cnt: 14 }];
      if (/FROM trends_cache/i.test(q)) return [{ cnt: 27 }];
      return [];
    });
    const dryRes = await runPinFormatAndTaxonomyDataHygiene(drySql, { dryRun: true });
    assert.deepEqual(dryRes, {
      dryRun: true,
      repairedIdeaPinRows: 0,
      candidateIdeaPinRows: 14,
      normalizedZeroVolumeRows: 0,
      candidateZeroVolumeRows: 27
    });
    assert.equal(drySql.calls.some((c) => /\bUPDATE\b/i.test(c.sql)), false, 'dryRun must execute zero UPDATEs');

    let pass = 0;
    const writeSql = createMockSql((q) => {
      if (/UPDATE universal_master_pins/i.test(q)) return [{ cnt: pass === 1 ? 14 : 0 }];
      if (/UPDATE trends_cache/i.test(q)) return [{ cnt: pass === 1 ? 27 : 0 }];
      return [];
    });
    pass = 1;
    const run1 = await runPinFormatAndTaxonomyDataHygiene(writeSql, { dryRun: false });
    assert.equal(run1.dryRun, false);
    assert.equal(run1.repairedIdeaPinRows, 14);
    assert.equal(run1.normalizedZeroVolumeRows, 27);

    const umpSql = writeSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql))?.sql || '';
    const umpVals = writeSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql))?.values || [];
    assert.ok(umpSql.includes("jsonb_set(") && umpSql.includes("to_jsonb(") && umpSql.includes("'VIDEO PIN'::text"));
    assert.ok(umpSql.includes("is_linkless = FALSE") && umpSql.includes("clean_domain") && umpSql.includes("destination_url"));
    assert.ok(umpSql.includes("is_go_linkless"), 'P1-1: must honor metadata.is_go_linkless authentic Idea Pins');
    assert.ok(umpSql.includes("!~*") && umpVals.some((v) => String(v).includes('pinterest') && String(v).includes('pin\\.it')), 'P1-1: must exclude Pinterest-internal destination_url/clean_domain hosts');

    const tcSql = writeSql.calls.find((c) => /UPDATE trends_cache/i.test(c.sql))?.sql || '';
    assert.ok(tcSql.includes("cache_kind = 'interest_taxonomy'") && tcSql.includes("jsonb_build_object('search_volume', NULL") && tcSql.includes("has_explicit_volume"));
    assert.equal(tcSql.includes("to_jsonb(NULL"), false, 'Must never pass SQL NULL to STRICT jsonb_set');
    assert.ok(tcSql.includes("internal_search_count"), 'P1-2: must also null legacy internal_search_count = 0 when has_explicit_volume is false');

    pass = 2;
    const run2 = await runPinFormatAndTaxonomyDataHygiene(writeSql, { dryRun: false });
    assert.equal(run2.repairedIdeaPinRows, 0);
    assert.equal(run2.normalizedZeroVolumeRows, 0);
  });
});
