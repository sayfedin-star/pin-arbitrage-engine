/**
 * tests/145-pr32-netguard-parsers-and-bounded-reads.test.mjs
 *
 * PR #32 Worker 1 Behavioral & Adversarial Hardening Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  1. `net-guard` c-ares DNS timeout/abort, combined `safeExternalFetch` deadline with caller `signal`,
 *     shared `connectSafeTcpSocket` DNS+TCP budget, malformed redirect `Location`, and `server.mjs` `onClose`.
 *  2. Shared `bounded-response.mjs` overshoot rejection/cancellation + Undici body drains.
 *  3. O(N) linear-time HTML/Relay/SSR/RSS/JSONP/SQL-LIKE/CI-redaction/shared-head parsers,
 *     strict `pin.it` shortlink slug validation (400 on `..`), and AST regex guardrail **R5**.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';

import { resolveAndValidateHost } from '../src/lib/net-guard-policy.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch, connectSafeTcpSocket } from '../src/lib/net-guard.mjs';
import { readBoundedResponseText, readBoundedResponseJson, cancelResponseBody } from '../src/lib/bounded-response.mjs';
import { dispatchGitHubWorkflow, cancelGitHubWorkflowRun } from '../src/http/github-workflow.mjs';
import { notifyVpsCacheInvalidate } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { ensureCloudflaredBinary } from '../scripts/lib/db-cloudflared-binary.mjs';
import { extractPinFromHtml, extractRelayCompletedPayloads } from '../src/core/pinterest/pin-html-extractor.mjs';
import { unwrapXmlCdata } from '../src/core/pinterest/html-scan-helpers.mjs';
import { extractPwsInitialProps } from '../src/core/pinterest/pin-ssr-tree.mjs';
import { fetchUserProfileUnauth, fetchBoardDetailUnauth } from '../src/core/pinterest/creators-ssr.mjs';
import { parseRssItemsXml, fetchCreatorRssXml } from '../src/core/pinterest/creators-rss.mjs';
import { fetchUrlGlobalSaves, resolvePinterestShortlink } from '../src/core/pinterest/urls.mjs';
import { fetchPinFromPinterest } from '../src/core/pinterest/pins.mjs';
import { globalPinterestCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { sqlLikeMatchesLinkless } from '../src/modules/domains/rollup-workspace-scope.mjs';
import { redactText } from '../src/lib/ci-redaction.mjs';
import { compactHtmlFragment } from '../src/ui/shared-head.mjs';
import { inspectRegexPatternForTest } from '../scripts/lib/dag-regex-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import {
  TEST_API_KEY, TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp,
  withMockedGlobalFetch, withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

function makeInfiniteStreamResponse(chunkBytes = 256 * 1024, status = 200, headers = {}) {
  let cancelled = false;
  let pulls = 0;
  const res = new Response(new ReadableStream({
    pull(ctrl) { pulls += 1; ctrl.enqueue(new Uint8Array(chunkBytes).fill(65)); },
    cancel() { cancelled = true; }
  }), { status, headers });
  return { res, getState: () => ({ cancelled, pulls }) };
}

function makeTrackedBodyResponse(bodyText = '{"ok":true}', status = 200) {
  let cancelled = false;
  let sent = false;
  const res = new Response(new ReadableStream({
    pull(ctrl) {
      if (!sent) { sent = true; ctrl.enqueue(new TextEncoder().encode(bodyText)); }
      else ctrl.close();
    },
    cancel() { cancelled = true; }
  }), { status, headers: { 'content-type': 'application/json' } });
  return { res, wasCancelled: () => cancelled };
}

async function withLoopbackBlackholeDns(fn) {
  const sock = dgram.createSocket('udp4');
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  const { port } = sock.address();
  try {
    return await fn(`127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => sock.close(resolve));
  }
}

async function withRefKeepAlive(fn) {
  const keepAlive = setTimeout(() => {}, 10_000);
  try { return await fn(); } finally { clearTimeout(keepAlive); }
}

describe('145A. PR #32 Net-Guard P1 (c-ares DNS, Combined Deadlines, Redirect URL & Agent Close)', () => {
  it('enforces c-ares dns.Resolver timeout and AbortSignal cancellation via resolver.cancel()', async () => {
    await withLoopbackBlackholeDns(async (blackholeServer) => {
      const t0 = performance.now();
      await assert.rejects(
        () => resolveAndValidateHost('slow-cares.example.org', {
          timeoutMs: 90,
          resolverServers: [blackholeServer]
        }),
        (err) => err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT'
      );
      const timeoutElapsed = performance.now() - t0;
      assert.ok(timeoutElapsed < 600, `c-ares timeout should abort quickly, took ${timeoutElapsed.toFixed(1)}ms`);

      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(new DOMException('caller stop', 'AbortError')), 40);
      const t1 = performance.now();
      try {
        await assert.rejects(
          () => resolveAndValidateHost('abort-cares.example.org', {
            timeoutMs: 4000,
            signal: ac.signal,
            resolverServers: [blackholeServer]
          }),
          (err) => err?.name === 'AbortError'
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.ok(performance.now() - t1 < 600, 'c-ares AbortSignal must cancel immediately');
    });

    // Mixed A + blocked AAAA record must still reject with SsrfBlockedError
    await assert.rejects(
      () => resolveAndValidateHost('dual-stack.example.org', {
        lookupFn: async () => [{ address: '1.1.1.1', family: 4 }, { address: '::1', family: 6 }]
      }),
      (err) => err instanceof SsrfBlockedError && err.reason === 'RESOLVED_TO_BLOCKED_IP'
    );
  });

  it('enforces safeExternalFetch timeout EVEN when caller supplies an active AbortSignal', () => withRefKeepAlive(async () => {
    await closeSafeExternalFetch();
    const okLookup = async () => [{ address: '1.1.1.1', family: 4 }];
    const neverEndingFetch = (_url, init) => new Promise((_resolve, reject) => {
      const onAbort = () => reject(init.signal.reason || new DOMException('aborted', 'AbortError'));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const callerAc = new AbortController();
      const t0 = performance.now();
      await assert.rejects(
        () => safeExternalFetch('https://publisher.example.org/slow', {
          timeoutMs: 80, signal: callerAc.signal, lookupFn: okLookup, fetchFn: neverEndingFetch
        }),
        (err) => err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT'
      );
      assert.ok(performance.now() - t0 < 600, 'timeoutMs must not be bypassed when caller signal is passed');

      const t1 = performance.now();
      await assert.rejects(
        () => safeExternalFetch('https://dns-hang.example.org/slow', {
          timeoutMs: 80, signal: callerAc.signal, lookupFn: () => new Promise(() => {}), fetchFn: neverEndingFetch
        }),
        (err) => err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT'
      );
      assert.ok(performance.now() - t1 < 600, 'DNS hang must respect combined timeout budget');

      const earlyAc = new AbortController();
      const earlyTimer = setTimeout(() => earlyAc.abort(new DOMException('user cancelled', 'AbortError')), 30);
      try {
        await assert.rejects(
          () => safeExternalFetch('https://publisher.example.org/cancel', {
            timeoutMs: 5000, signal: earlyAc.signal, lookupFn: okLookup, fetchFn: neverEndingFetch
          }),
          (err) => err?.name === 'AbortError'
        );
      } finally {
        clearTimeout(earlyTimer);
      }

      await assert.rejects(
        () => safeExternalFetch('https://publisher.example.org/start', {
          timeoutMs: 2000, lookupFn: okLookup,
          fetchFn: async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } })
        }),
        (err) => err instanceof SsrfBlockedError && err.reason === 'INVALID_REDIRECT_URL'
      );
    } finally {
      await closeSafeExternalFetch();
    }
  }));

  it('bounds connectSafeTcpSocket DNS + TCP under a shared timeoutMs budget and closes cleanly on server onClose', () => withRefKeepAlive(async () => {
    let tcpCalls = 0;
    const t0 = performance.now();
    await assert.rejects(
      () => connectSafeTcpSocket({
        host: 'whois.example.org',
        port: 43,
        timeoutMs: 80,
        lookupFn: () => new Promise(() => {}),
        createConnectionFn: () => { tcpCalls += 1; return new EventEmitter(); }
      }),
      (err) => err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT'
    );
    assert.equal(tcpCalls, 0);
    assert.ok(performance.now() - t0 < 600);

    // Slow DNS consuming almost entire budget leaves tight remaining TCP timeout
    const t1 = performance.now();
    await assert.rejects(
      () => connectSafeTcpSocket({
        host: 'whois.example.org',
        port: 43,
        timeoutMs: 110,
        lookupFn: async () => {
          await new Promise((r) => setTimeout(r, 70));
          return [{ address: '1.1.1.1', family: 4 }];
        },
        createConnectionFn: () => {
          const fakeSock = new EventEmitter();
          fakeSock.destroy = () => {};
          return fakeSock;
        }
      }),
      (err) => err?.code === 'ETIMEDOUT'
    );
    assert.ok(performance.now() - t1 < 600);

    // server.mjs onClose exercises closeSafeExternalFetch cleanly
    const app = makeTestApp({ sql: createMockSql(() => TWO_WORKSPACES_FIXTURE) });
    await assert.rejects(() => safeExternalFetch('http://127.0.0.1/blocked'), SsrfBlockedError);
    await app.close();
  }));
});

describe('145B. PR #32 Bounded Response Reader & Undici Body Drains', () => {
  it('rejects stream overshoot, cancels body immediately, honors Content-Length & supports mocks', async () => {
    const { res: bigStream, getState } = makeInfiniteStreamResponse(128 * 1024);
    await assert.rejects(
      () => readBoundedResponseText(bigStream, 300 * 1024),
      (err) => err?.code === 'RESPONSE_TOO_LARGE'
    );
    assert.equal(getState().cancelled, true);
    assert.ok(getState().pulls <= 4);

    // Declared Content-Length > cap cancels before pulling any chunk
    const { res: clStream, getState: clState } = makeInfiniteStreamResponse(64 * 1024, 200, {
      'content-length': String(10 * 1024 * 1024)
    });
    await assert.rejects(
      () => readBoundedResponseJson(clStream, 1024 * 1024),
      (err) => err?.code === 'RESPONSE_TOO_LARGE'
    );
    assert.equal(clState().cancelled, true);
    assert.equal(clState().pulls, 0);

    // Lightweight mocks without .body still work and enforce byte caps
    assert.deepEqual(
      await readBoundedResponseJson({ ok: true, status: 200, json: async () => ({ a: 1 }) }, 1024),
      { a: 1 }
    );
    await assert.rejects(
      () => readBoundedResponseJson({ ok: true, status: 200, json: async () => ({ big: 'x'.repeat(2048) }) }, 512),
      (err) => err?.code === 'RESPONSE_TOO_LARGE'
    );
    await assert.rejects(
      () => readBoundedResponseText({ ok: true, status: 200, text: async () => 'x'.repeat(2048) }, 512),
      (err) => err?.code === 'RESPONSE_TOO_LARGE'
    );

    const tracked = makeTrackedBodyResponse('{"drain":true}', 200);
    await cancelResponseBody(tracked.res);
    assert.equal(tracked.wasCancelled(), true);
  });

  it('drains Undici bodies in github-workflow, taxonomy-harvester-sync, db-cloudflared-binary & bounds Pinterest readers', async () => {
    const ghOk = makeTrackedBodyResponse('{"accepted":true}', 202);
    const ghCancel = makeTrackedBodyResponse('{"message":"already done"}', 409);
    await withMockedGlobalFetch(async (url) => (String(url).includes('/cancel') ? ghCancel.res : ghOk.res), async () => {
      const d = await dispatchGitHubWorkflow(
        { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'org/repo' },
        { workflowFile: 'ci.yml', inputs: { mode: 'verify_only' } }
      );
      assert.equal(d.ok, true);
      assert.equal(ghOk.wasCancelled(), true);

      const c = await cancelGitHubWorkflowRun(
        { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'org/repo' },
        { runId: 42 }
      );
      assert.equal(c.ok, true);
      assert.equal(c.alreadyCompleted, true);
      assert.equal(ghCancel.wasCancelled(), true);
    });

    const vps200 = makeTrackedBodyResponse('{"ok":true}', 200);
    const vpsRes = await notifyVpsCacheInvalidate({
      appPublicUrl: 'https://edge.example.test',
      apiSecretKey: 'secret-key',
      fetchImpl: async () => vps200.res,
      retryBaseMs: 0,
      logger: { log() {}, warn() {} }
    });
    assert.equal(vpsRes.ok, true);
    assert.equal(vps200.wasCancelled(), true);

    const cf500 = makeTrackedBodyResponse('err', 503);
    await assert.rejects(
      () => ensureCloudflaredBinary({
        env: { CI: 'true' },
        binary: 'nonexistent-cloudflared-bin-pr32',
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => cf500.res,
        logger: { log() {} }
      }),
      /HTTP 503/
    );
    assert.equal(cf500.wasCancelled(), true);

    // Oversized RSS & SSR HTML responses fail closed with body cancelled
    globalPinterestCircuitBreaker.reset();
    const { res: bigRss, getState: rssState } = makeInfiniteStreamResponse(512 * 1024);
    const { res: bigPinHtml, getState: pinHtmlState } = makeInfiniteStreamResponse(512 * 1024);
    try {
      await withMockedGlobalFetch(async () => bigRss, async () => {
        await assert.rejects(
          () => fetchCreatorRssXml('oversizeduser', { circuitBreaker: globalPinterestCircuitBreaker }),
          (err) => err?.code === 'RESPONSE_TOO_LARGE'
        );
      });
      assert.equal(rssState().cancelled, true);

      await withMockedGlobalFetch(async () => bigPinHtml, async () => {
        const pinOut = await fetchPinFromPinterest('123456789012', { circuitBreaker: globalPinterestCircuitBreaker });
        assert.equal(pinOut.ok, false);
      });
      assert.equal(pinHtmlState().cancelled, true);
    } finally {
      globalPinterestCircuitBreaker.reset();
    }
  });
});

describe('145C. PR #32 O(N) Parsers, Shortlink Validation & Regex Gate R5', () => {
  it('runs HTML/Relay/SSR/RSS/JSONP/LIKE/redaction/shared-head parsers in O(N) (< 250ms) on adversarial payloads', async () => {
    // Warm up JIT
    extractPinFromHtml('<meta property="og:title" content="Warmup">', '123456789012');
    extractPwsInitialProps('<script id="__PWS_DATA__">{"a":1}</script>');
    parseRssItemsXml('<rss><item><guid>https://www.pinterest.com/pin/123456789012/</guid><title>Hi</title></item></rss>');
    sqlLikeMatchesLinkless('%by%');
    redactText('test.com', { force: true });
    compactHtmlFragment('<script>1</script><!--x--><div>a</div>');

    const advScriptStorm = '<script>'.repeat(25_000);
    const advPwsStorm = '<script id="__PWS_DATA__">'.repeat(15_000);
    const advMetaStorm = '<meta name="pinterest:saves" '.repeat(20_000);
    const advRelayOpen = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__('.repeat(15_000);
    const advRelayBrace = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__(a,{'.repeat(15_000);
    const advRssStorm = '<item><title><![CDATA['.repeat(15_000);
    const advRssAngle = `<item><guid>https://www.pinterest.com/pin/123456789012/</guid><title>${'<'.repeat(30_000)}</title></item>`;
    const advJsonp = 'receiveCount({'.repeat(50_000);
    const advDomain = `${'a.'.repeat(5000)}invalid`;

    const assertFast = (label, fn, limitMs = 250) => {
      const start = performance.now();
      const out = fn();
      const ms = performance.now() - start;
      assert.ok(ms < limitMs, `${label} expected < ${limitMs}ms, took ${ms.toFixed(2)}ms`);
      return out;
    };

    assert.equal(assertFast('pin-html script storm', () => extractPinFromHtml(advScriptStorm, '123456789012')), null);
    assert.equal(assertFast('pin-html pws storm', () => extractPinFromHtml(advPwsStorm, '123456789012')), null);
    assert.equal(assertFast('pin-html meta storm', () => extractPinFromHtml(advMetaStorm, '123456789012')), null);
    assert.deepEqual(assertFast('relay open storm', () => extractRelayCompletedPayloads(advRelayOpen)), []);
    assert.deepEqual(assertFast('relay brace storm', () => extractRelayCompletedPayloads(advRelayBrace)), []);
    assert.equal(assertFast('pin-ssr-tree storm', () => extractPwsInitialProps('<script id="__PWS_INITIAL_PROPS__">'.repeat(15_000))), null);
    assert.equal(assertFast('creators-rss cdata storm', () => parseRssItemsXml(advRssStorm)).pubDatesByPinId.size, 0);
    assert.equal(assertFast('creators-rss angle storm', () => parseRssItemsXml(advRssAngle)).titlesByPinId.size, 0);
    assert.equal(assertFast('sqlLike 50x %', () => sqlLikeMatchesLinkless(`${'%'.repeat(50)}z`)), false);
    assert.equal(assertFast('sqlLike 30x %_', () => sqlLikeMatchesLinkless(`${'%_'.repeat(30)}z`)), false);
    assert.equal(assertFast('ci-redaction domain storm', () => redactText(advDomain, { force: true })), advDomain);
    assert.equal(assertFast('shared-head comment/script storm', () => compactHtmlFragment('<script>'.repeat(15_000) + '<!--'.repeat(15_000))).length > 0, true);

    // Valid semantic parity checks
    assert.equal(sqlLikeMatchesLinkless('%%%UPLOADED%%%'), true);
    assert.equal(sqlLikeMatchesLinkless('uploaded_by_user'), true);
    assert.equal(sqlLikeMatchesLinkless('uploaded\\_by\\_user'), false);
    assert.equal(redactText('Hit hidden.co.uk and api.pinterest.com', { force: true }), 'Hit [redacted-domain] and api.pinterest.com');
    const compacted = compactHtmlFragment('<!-- drop me --><script>const x = 1;  </script>  <div>  ok  </div>');
    assert.ok(compacted.includes('<script>const x = 1;  </script>') && !compacted.includes('drop me'));

    // Turkish dotted İ (\u0130 -> 'i\u0307' under .toLowerCase()) must NEVER shift offsets in HTML/XML/CDATA/SSR
    const trPinHtml = '<html><head><title>İstanbul Decor</title></head><body>' +
      '<script id="__PWS_DATA__" type="application/json">{"props":{"initialReduxState":{"pins":{"123456789012":{"id":"123456789012","title":"İstanbul Decor","repin_count":15}}}}}</script></body></html>';
    const trPin = extractPinFromHtml(trPinHtml, '123456789012');
    assert.equal(trPin?.pin_id, '123456789012');
    assert.equal(trPin?.title, 'İstanbul Decor');
    const trRss = parseRssItemsXml(
      '<rss><channel><title>İstanbul</title><item><guid>https://www.pinterest.com/pin/123456789012/</guid>' +
      '<pubDate>Wed, 18 Nov 2026 12:00:00 GMT</pubDate><title><![CDATA[İzmir Soup]]></title></item></channel></rss>'
    );
    assert.equal(trRss.pubDatesByPinId.get('123456789012'), '2026-11-18T12:00:00.000Z');
    assert.equal(trRss.titlesByPinId.get('123456789012'), 'İzmir Soup');
    assert.equal(unwrapXmlCdata('İ<![CDATA[hello]]>'), 'İhello');
    const trCompacted = compactHtmlFragment('<div>İstanbul İzmir İçerik</div>\n<script>const msg = "keep  spaces";</script><!-- drop me --><div>ok</div>');
    assert.ok(trCompacted.includes('<script>const msg = "keep  spaces";</script>') && !trCompacted.includes('drop me'));

    const validRss = parseRssItemsXml(
      '<rss><channel><item><guid><![CDATA[https://www.pinterest.com/pin/987654321012/]]></guid>' +
      '<pubDate>Wed, 18 Nov 2026 12:00:00 GMT</pubDate><title><![CDATA[<b>Cozy Soup</b> | Pinterest]]></title></item></channel></rss>'
    );
    assert.equal(validRss.pubDatesByPinId.get('987654321012'), '2026-11-18T12:00:00.000Z');
    assert.equal(validRss.titlesByPinId.get('987654321012'), 'Cozy Soup');

    // Async adversarial JSONP & creators-ssr checks (< 250ms)
    globalPinterestCircuitBreaker.reset();
    try {
      await withMockedGlobalFetch(async () => new Response(advJsonp, { status: 200 }), async () => {
        const tj = performance.now();
        const jsonpRes = await fetchUrlGlobalSaves('https://publisher.example.org/jsonp-adv', { bypassCache: true });
        const jsonpMs = performance.now() - tj;
        assert.equal(jsonpRes.ok, false);
        assert.equal(jsonpRes.error, 'jsonp_parse_failed');
        assert.ok(jsonpMs < 250, `Adversarial JSONP took ${jsonpMs.toFixed(2)}ms`);
      });

      await withMockedGlobalFetch(async () => new Response(advScriptStorm, { status: 200 }), async () => {
        const ts = performance.now();
        const uRes = await fetchUserProfileUnauth('advuser', { circuitBreaker: globalPinterestCircuitBreaker });
        const bRes = await fetchBoardDetailUnauth('advuser', 'adv-board', { circuitBreaker: globalPinterestCircuitBreaker });
        const ssrMs = performance.now() - ts;
        assert.equal(uRes.ok, false);
        assert.equal(bRes.ok, false);
        assert.ok(ssrMs < 250, `Adversarial creators-ssr took ${ssrMs.toFixed(2)}ms`);
      });
    } finally {
      globalPinterestCircuitBreaker.reset();
    }
  });

  it('rejects dot-segment & malformed pin.it shortlink slugs with 0 fetches and HTTP 400 on /api/pins/resolve-shortlink', async () => {
    let outboundCalls = 0;
    await withMockedGlobalFetch(async () => {
      outboundCalls += 1;
      return new Response(null, { status: 302, headers: { location: 'https://www.pinterest.com/pin/123456789012/' } });
    }, async () => {
      for (const bad of ['..', '.', 'https://pin.it/..', 'https://pin.it/.', 'https://pin.it/abc/..', 'https://pin.it/%2e%2e', 'a'.repeat(65), 'https://evil.com/pin.it/abc']) {
        const out = await resolvePinterestShortlink(bad);
        assert.equal(out.ok, false, `Must reject invalid shortlink "${bad}"`);
        assert.equal(out.error, 'invalid_shortlink');
      }
      assert.equal(outboundCalls, 0);

      const app = makeTestApp({ sql: createMockSql(() => TWO_WORKSPACES_FIXTURE) });
      try {
        for (const q of ['..', 'https://pin.it/..', '.']) {
          const r = await app.inject({
            method: 'GET',
            url: `/api/pins/resolve-shortlink?url=${encodeURIComponent(q)}`,
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
          });
          assert.equal(r.statusCode, 400, `Route must return HTTP 400 for "${q}"`);
          assert.equal(r.json().error, 'BAD_REQUEST');
        }
        assert.equal(outboundCalls, 0);
      } finally {
        await app.close();
      }
    });
  });

  it('detects R5 unanchored dotall wildcards via dag-regex-hygiene and verifyAcyclicModuleDag without false positives', async () => {
    for (const [pat, flg] of [
      ['<script[^>]*>([\\s\\S]*?)<\\/script>', 'gi'],
      ['receiveCount\\(\\s*(\\{[\\s\\S]*\\})\\s*\\)', ''],
      ['<item\\b[^>]*>[\\s\\S]*?<\\/item>', 'gi'],
      ['<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>', 'i'],
      ['foo.*bar', 's']
    ]) {
      const rules = inspectRegexPatternForTest(pat, flg);
      assert.ok(rules.includes('R5:unanchored-dotall-wildcard'), `Expected R5 on /${pat}/${flg}, got ${JSON.stringify(rules)}`);
    }

    for (const [pat, flg] of [
      ['^[\\s\\S]*@', ''],
      ['[/?#][\\s\\S]*$', ''],
      ['^(?:BEGIN[\\s\\S]*|COMMIT)$', 'i'],
      ['foo.*bar', '']
    ]) {
      assert.deepEqual(inspectRegexPatternForTest(pat, flg), [], `Expected 0 findings on safe /${pat}/${flg}`);
    }

    await withTempSyntheticRepo('pae-r5-gate-', {
      'src/bad-r5.mjs': 'export const BAD_R5 = /<tag>([\\s\\S]*?)<\\/tag>/gi;\n'
    }, (tmpRoot) => {
      const report = verifyAcyclicModuleDag(tmpRoot, { checkDeadExports: false });
      assert.equal(report.ok, false);
      assert.ok(report.regexReDoSViolations.some((v) => v.includes('src/bad-r5.mjs:1') && v.includes('R5:unanchored-dotall-wildcard')));
    });
  });
});
