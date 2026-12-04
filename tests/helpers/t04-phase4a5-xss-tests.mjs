/**
 * tests/helpers/t04-phase4a5-xss-tests.mjs
 *
 * Suite 04: Phase 4A.5 P2-2 XSS URL sanitization across pin dossier and related-pin boundaries.
 */

import assert from 'node:assert/strict';
import { formatPin, sanitizeDestinationUrl } from '../../src/core/pinterest/pins.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import {
  decodeSafeOptionalUrl,
  sanitizeWireUrlOrRelativePath,
  sanitizeDossierSnapMeta
} from '../../src/modules/pins/dossier-normalizers.mjs';
import { assertPinInWorkspace } from '../../src/modules/pins/snapshot-service.mjs';
import { buildIdeasLink } from '../../src/modules/pins/annotations-intel.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runPhase4A5PinXssSanitizationTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';
  const validBoard = '/chef/board/';
  const validIdea = '/ideas/safe-tag/9876543/';

  // Direct helper coverage
  assert.equal(decodeSafeOptionalUrl('javascript:alert(1)'), null);
  assert.equal(decodeSafeOptionalUrl('&#106;avascript:alert(1)'), null);
  assert.equal(decodeSafeOptionalUrl('java&#x09;script:alert(1)'), null);
  assert.equal(decodeSafeOptionalUrl(validImg), validImg);
  assert.equal(sanitizeWireUrlOrRelativePath('java&#x09;script:alert(1)'), null);
  assert.equal(sanitizeWireUrlOrRelativePath('data:text/html,<script>1</script>'), null);
  assert.equal(sanitizeWireUrlOrRelativePath('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeWireUrlOrRelativePath('/\\evil.com/x'), null);
  assert.equal(sanitizeWireUrlOrRelativePath('//i.pinimg.com/736x/proto.jpg'), 'https://i.pinimg.com/736x/proto.jpg');
  assert.equal(sanitizeWireUrlOrRelativePath(validBoard), validBoard);
  assert.equal(sanitizeWireUrlOrRelativePath(validIdea), validIdea);

  const cleanedMeta = sanitizeDossierSnapMeta({
    pinner: { username: 'chef', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)', profile_url: '/chef/' },
    board_url: '&#106;avascript:alert(2)',
    board_cover_url: validImg
  });
  assert.equal(cleanedMeta.pinner.full_name, 'Chef & Co');
  assert.equal(cleanedMeta.pinner.image_small_url, undefined);
  assert.equal(cleanedMeta.pinner.profile_url, '/chef/');
  assert.equal(cleanedMeta.board_url, undefined);
  assert.equal(cleanedMeta.board_cover_url, validImg);

  // End-to-end GET /api/pins/:pin_id with poisoned wire columns + metadata
  const xssDossierSql = createMockSql((q) => {
    if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '777888999000111',
        title: 'Poisoned &amp; Pin',
        image_url: '&#106;avascript:alert(1)',
        destination_url: 'java&#x09;script:alert(2)',
        creator_username: 'chef',
        board_name: 'Chef &amp; Board',
        save_count: 120,
        repin_count: 30,
        visual_annotations: ['Boho &amp; Chic', 'Safe Tag'],
        metadata: {
          pinner: {
            username: 'chef',
            full_name: 'Chef &amp; Co',
            image_small_url: 'javascript:alert(3)',
            avatar_url: '&#106;avascript:alert(4)',
            profile_url: 'javascript:alert(5)'
          },
          origin_pinner: { image_large_url: 'data:text/html,xss' },
          board_url: '&#106;avascript:alert(6)',
          board_cover_url: 'javascript:alert(7)',
          board_thumbnail_url: 'java&#x09;script:alert(8)',
          canonical_pin_url: 'javascript:alert(9)',
          seo_canonical_url: '&#106;avascript:alert(10)',
          video_url: 'javascript:alert(11)',
          utm_link: 'javascript:alert(12)',
          tracked_link: '&#106;avascript:alert(13)',
          annotations_with_links: [
            { name: 'Boho &amp; Chic', url: 'javascript:alert(14)', idea_id: '12345' },
            { name: 'Safe Tag', url: validIdea, idea_id: '9876543' }
          ]
        }
      }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{
        id: 91,
        username: 'chef',
        display_name: 'Chef &amp; Co',
        avatar_url: '&#106;avascript:alert(15)',
        is_active: true,
        metadata: { website_url: 'javascript:alert(16)', image_url: validImg }
      }];
    }
    if (q.includes('FROM keyword_serp_positions')) {
      return [{
        keyword_id: 5,
        keyword_name: 'boho decor',
        rank_position: 3,
        crawled_at: '2026-11-28T10:00:00Z',
        metadata: { pinner: { image_small_url: 'javascript:alert(17)' } }
      }];
    }
    if (q.includes('FROM pins_daily_metrics')) {
      return [{
        snapshot_date: '2026-11-28',
        save_count: 120,
        repin_count: 30,
        metadata: { image_url: 'javascript:alert(18)' }
      }];
    }
    return [];
  });

  const xssApp = makeTestApp({ sql: xssDossierSql });
  try {
    const res = await xssApp.inject({
      method: 'GET',
      url: '/api/pins/777888999000111',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    const wire = JSON.stringify(body);
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(wire), false, 'Pin dossier wire JSON must contain 0 dangerous URL schemes');
    assert.equal(body.creative.image_url, '');
    assert.equal(body.creative.destination_url, '');
    assert.equal(body.creative.metadata.pinner.image_small_url, undefined);
    assert.equal(body.algorithmic_intelligence.board_metrics.board_url, null);
    assert.equal(body.algorithmic_intelligence.board_metrics.cover_url, null);
    assert.equal(body.algorithmic_intelligence.board_metrics.thumbnail_url, null);
    assert.equal(body.pillar_1_creator_context.competitor_profile.avatar_url, null);
    assert.equal(body.pillar_1_creator_context.competitor_profile.metadata.image_url, validImg);
    const bohoAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Boho & Chic');
    const safeAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Safe Tag');
    assert.equal(bohoAnn.url, undefined);
    assert.equal(safeAnn.url, validIdea);
  } finally {
    await xssApp.close();
  }

  // Safe URLs remain intact end-to-end
  const safeDossierSql = createMockSql((q) => {
    if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '777888999000222',
        title: 'Safe Pin',
        image_url: validImg,
        destination_url: 'https://example.com/recipe',
        creator_username: 'chef',
        board_name: 'Board',
        save_count: 50,
        metadata: {
          pinner: { username: 'chef', image_small_url: validAvatar, profile_url: '/chef/' },
          board_url: validBoard,
          board_cover_url: validImg,
          board_thumbnail_url: validImg
        }
      }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{ id: 92, username: 'chef', display_name: 'Chef', avatar_url: validAvatar, is_active: true }];
    }
    return [];
  });
  const safeApp = makeTestApp({ sql: safeDossierSql });
  try {
    const res = await safeApp.inject({
      method: 'GET',
      url: '/api/pins/777888999000222',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.creative.image_url, validImg);
    assert.equal(body.creative.metadata.pinner.image_small_url, validAvatar);
    assert.equal(body.algorithmic_intelligence.board_metrics.board_url, validBoard);
    assert.equal(body.algorithmic_intelligence.board_metrics.cover_url, validImg);
    assert.equal(body.pillar_1_creator_context.board_url, validBoard);
    assert.equal(body.pillar_1_creator_context.competitor_profile.avatar_url, validAvatar);
  } finally {
    await safeApp.close();
  }

  // Phase 4A.6 + 4A.8 P2-8: destination_url rejects /relative paths while sanitizeWireUrlOrRelativePath preserves safe /chef/board/
  assert.equal(sanitizeDestinationUrl('/chef/board/'), '');
  assert.equal(sanitizeWireUrlOrRelativePath('/chef/board/'), '/chef/board/');
  assert.equal(sanitizeDestinationUrl('/chef\\evil.com'), '');
  assert.equal(sanitizeDestinationUrl('foo.bar:payload'), '');
  assert.equal(sanitizeDestinationUrl('//i.pinimg.com/736x/ok.jpg'), 'https://i.pinimg.com/736x/ok.jpg');
  assert.equal(sanitizeDestinationUrl('//evil.example.com/xss'), '');
  assert.equal(sanitizeDestinationUrl('//pinterest.co.evil.io/x'), '');
  assert.equal(sanitizeWireUrlOrRelativePath('//i.pinimg.com/736x/ok.jpg'), 'https://i.pinimg.com/736x/ok.jpg');
  assert.equal(sanitizeWireUrlOrRelativePath('//evil.example.com/xss'), null);
  assert.equal(sanitizeWireUrlOrRelativePath('//pinterest.co.evil.io/xss'), null);

  const formattedOkImg = formatPin({ id: '777888999000333', image_url: '//i.pinimg.com/736x/ok.jpg' });
  const formattedBadImg = formatPin({ id: '777888999000334', image_url: '//evil.example.com/xss.jpg' });
  const formattedSpoofImg = formatPin({ id: '777888999000335', image_url: '//pinterest.co.evil.io/xss.jpg' });
  assert.equal(formattedOkImg.image_url, 'https://i.pinimg.com/736x/ok.jpg');
  assert.equal(formattedBadImg.image_url, '');
  assert.equal(formattedSpoofImg.image_url, '');

  const metaWithCheckpoints = sanitizeDossierSnapMeta({
    discovery_board_url: '//evil.example.com/board',
    pin_board_url: '/chef/dinner/',
    idea_url: 'javascript:alert(1)',
    thumbnail_url: '&#106;avascript:alert(1)',
    custom_href: 'vbscript:msgbox(1)',
    intraday_checkpoints: [
      { recorded_at: '2026-11-28T10:00:00Z', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }
    ]
  });
  assert.equal(metaWithCheckpoints.discovery_board_url, undefined);
  assert.equal(metaWithCheckpoints.pin_board_url, '/chef/dinner/');
  assert.equal(metaWithCheckpoints.idea_url, undefined);
  assert.equal(metaWithCheckpoints.thumbnail_url, undefined);
  assert.equal(metaWithCheckpoints.custom_href, undefined);
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.image_url, undefined);
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.thumbnail_url, undefined);
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.board_url, '/chef/ok/');

  const badIdeaLink = buildIdeasLink({ fallbackUrl: '&#106;avascript:alert(1)', term: 'boho decor' });
  assert.equal(/javascript:/i.test(badIdeaLink), false);
  assert.match(badIdeaLink, /^https:\/\/www\.pinterest\.com\/ideas\/boho-decor\//);
  const badSlashIdea = buildIdeasLink({ fallbackUrl: '/ideas/boho\\evil/', term: 'boho' });
  assert.equal(badSlashIdea.includes('\\'), false);

  // WS1 ungrouped keyword serp_positions & source_folder_id creator branches in dossier-queries & snapshot-service
  const ws1DossierSql = createMockSql((q) => {
    if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{ pin_id: '777888999000444', title: 'WS1 Ungrouped Pin', save_count: 10 }];
    }
    return [];
  });
  await assertPinInWorkspace(ws1DossierSql, '777888999000444', 1);
  const pinWsCte = ws1DossierSql.calls.find((c) => c.sql.includes('WITH pin_workspaces AS'))?.sql || '';
  assert.match(pinWsCte, /SELECT 1 AS wid FROM keyword_serp_positions ksp_ug/i);
  assert.match(pinWsCte, /cp_s\.source_folder_id/i);
  assert.match(pinWsCte, /workspace_watchlist ww_c/i);

  await fetchUniversalPinDossier({ sql: ws1DossierSql, pinId: '777888999000444', workspaceId: 1 });
  const serpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM keyword_serp_positions ksp') && c.sql.includes('vacuum_opportunity_score'))?.sql || '';
  const cpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'))?.sql || '';
  assert.match(serpQuery, /NOT EXISTS \(\s*SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any\.keyword_id = ksp\.keyword_id/i);
  assert.match(cpQuery, /kf_src\.id = cp\.source_folder_id/i);
}
