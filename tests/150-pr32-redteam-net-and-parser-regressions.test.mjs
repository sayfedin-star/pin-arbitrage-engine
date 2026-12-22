/**
 * tests/150-pr32-redteam-net-and-parser-regressions.test.mjs
 *
 * PR #32 Red-Team Behavioral Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  - P1-RT1: Dual-stack c-ares partial-error classification (ENODATA + AAAA timeout -> TimeoutError,
 *            preserving ad-network-http bare<->www fallback), AAAA/A blackhole sibling grace window,
 *            and immediate fail-closed SsrfBlockedError when either family returns a private IP.
 *  - P1-RT2: Stage-3 `__PWS_RELAY_PREFETCHED_QUERIES__` multi-occurrence / balanced JSON scanning.
 *  - P2-RT2: UTF-8 BOM JSON parity across streaming ReadableStream (with split multi-byte chunks),
 *            `.text()` mocks, and `.arrayBuffer()` mocks.
 *  - P2-RT3: `safeExternalFetch` HTTP 304/300/305 non-redirect passthrough & `lookupOpts.all` isolation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import { resolveAndValidateHost } from '../src/lib/net-guard-policy.mjs';
import { resolveHostViaCares } from '../src/lib/net-guard-dns.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import { fetchAdsTxt } from '../src/modules/domains/ad-network-http.mjs';
import { extractPinFromHtml } from '../src/core/pinterest/pin-html-extractor.mjs';
import { readBoundedResponseText, readBoundedResponseJson } from '../src/lib/bounded-response.mjs';

const QTYPE_A = 1;
const QTYPE_AAAA = 28;
const IPV6_PUBLIC_CF = [0x26, 0x06, 0x47, 0x00, 0x47, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11];
const IPV6_LOOPBACK = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
const IPV6_ULA = [0xfc, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];

function parseDnsQuery(msg) {
  let offset = 12;
  const labels = [];
  while (offset < msg.length && msg[offset] !== 0) {
    const len = msg[offset];
    labels.push(msg.toString('ascii', offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  const qnameEnd = offset + 1;
  return {
    id: msg.readUInt16BE(0),
    name: labels.join('.').toLowerCase(),
    qtype: msg.readUInt16BE(qnameEnd),
    questionBuf: msg.subarray(12, qnameEnd + 4)
  };
}

function buildDnsResponse(query, { rcode = 0, answers = [] } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.id, 0);
  header.writeUInt16BE(0x8180 | (rcode & 0x0f), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  const parts = [header, query.questionBuf];
  for (const ans of answers) {
    const rrHead = Buffer.alloc(12);
    rrHead.writeUInt16BE(0xc00c, 0);
    rrHead.writeUInt16BE(ans.type, 2);
    rrHead.writeUInt16BE(1, 4);
    rrHead.writeUInt32BE(60, 6);
    rrHead.writeUInt16BE(ans.rdata.length, 10);
    parts.push(rrHead, Buffer.from(ans.rdata));
  }
  return Buffer.concat(parts);
}

async function withLoopbackDnsStub(handler, fn) {
  const sock = dgram.createSocket('udp4');
  const timers = new Set();
  let closed = false;

  sock.on('message', (msg, rinfo) => {
    const query = parseDnsQuery(msg);
    const action = handler(query);
    if (!action || action === 'drop') return;
    const send = () => {
      if (closed) return;
      const pkt = buildDnsResponse(query, action);
      sock.send(pkt, rinfo.port, rinfo.address);
    };
    if (action.delayMs > 0) {
      const t = setTimeout(() => {
        timers.delete(t);
        send();
      }, action.delayMs);
      t.unref?.();
      timers.add(t);
    } else {
      send();
    }
  });

  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  const { port } = sock.address();
  try {
    return await fn(`127.0.0.1:${port}`);
  } finally {
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    await new Promise((resolve) => sock.close(resolve));
  }
}

describe('150A. P1-RT1 Dual-Stack c-ares Partial Errors, AAAA Blackholes & SSRF Fail-Closed', () => {
  it('throws TimeoutError (not SsrfBlockedError) on ENODATA + AAAA timeout and preserves ad-network bare<->www fallback', async () => {
    await withLoopbackDnsStub((q) => {
      if (q.name === 'v6-timeout.example.org' || q.name === 'bare-v6-hang.example.org') {
        return q.qtype === QTYPE_A ? { rcode: 0, answers: [] } : 'drop';
      }
      if (q.name === 'www.bare-v6-hang.example.org') {
        return q.qtype === QTYPE_A
          ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] }
          : { rcode: 0, answers: [] };
      }
      if (q.name === 'both-nodata.example.org') {
        return { rcode: 0, answers: [] };
      }
      return 'drop';
    }, async (stubServer) => {
      // 1. Direct c-ares native ETIMEOUT on AAAA while A returns ENODATA BEFORE overallTimer fires
      await assert.rejects(
        () => resolveHostViaCares('v6-timeout.example.org', {
          timeoutMs: 2500,
          perTryTimeoutMs: 80,
          tries: 1,
          resolverServers: [stubServer],
          createLookupFailedError: (h, e) => new SsrfBlockedError(`failed ${h}: ${e}`, { host: h, reason: 'DNS_LOOKUP_FAILED' })
        }),
        (err) => !(err instanceof SsrfBlockedError) && err?.name === 'TimeoutError' && err?.code === 'ETIMEDOUT'
      );

      // 2. resolveAndValidateHost outer deadline on ENODATA + AAAA blackhole throws TimeoutError
      await assert.rejects(
        () => resolveAndValidateHost('v6-timeout.example.org', {
          timeoutMs: 160,
          resolverServers: [stubServer]
        }),
        (err) => !(err instanceof SsrfBlockedError) && err?.name === 'TimeoutError' && err?.code === 'ETIMEDOUT'
      );

      // 3. Genuine ENODATA on both A and AAAA still fails closed with SsrfBlockedError
      await assert.rejects(
        () => resolveAndValidateHost('both-nodata.example.org', {
          timeoutMs: 1000,
          resolverServers: [stubServer]
        }),
        (err) => err instanceof SsrfBlockedError && err.reason === 'DNS_LOOKUP_FAILED'
      );

      // 4. End-to-end ad-network-http bare<->www fallback MUST NOT be blocked by _ssrfBlocked
      await closeSafeExternalFetch();
      const fetchedUrls = [];
      try {
        const result = await fetchAdsTxt('bare-v6-hang.example.org', {
          fetchImpl: (url, opts) => safeExternalFetch(url, {
            ...opts,
            timeoutMs: 160,
            resolverServers: [stubServer],
            fetchFn: async (targetUrl) => {
              fetchedUrls.push(String(targetUrl));
              return new Response('google.com, pub-987654, DIRECT\n', {
                status: 200,
                headers: { 'content-type': 'text/plain' }
              });
            }
          })
        });
        assert.equal(result.ok, true);
        assert.equal(result.status, 'resolved');
        assert.match(result.content, /pub-987654/);
        assert.deepEqual(fetchedUrls, ['https://www.bare-v6-hang.example.org/ads.txt']);
      } finally {
        await closeSafeExternalFetch();
      }
    });
  });

  it('resolves valid IPv4/IPv6 quickly on sibling blackhole while failing closed if either family returns a private IP', async () => {
    await withLoopbackDnsStub((q) => {
      if (q.name === 'v4-aaaa-blackhole.example.org') {
        return q.qtype === QTYPE_A ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] } : 'drop';
      }
      if (q.name === 'v6-a-blackhole.example.org') {
        return q.qtype === QTYPE_AAAA ? { rcode: 0, answers: [{ type: QTYPE_AAAA, rdata: IPV6_PUBLIC_CF }] } : 'drop';
      }
      if (q.name === 'v4-fast-v6-nodata.example.org') {
        return q.qtype === QTYPE_A
          ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] }
          : { rcode: 0, answers: [] };
      }
      if (q.name === 'dual-stack-public.example.org') {
        return q.qtype === QTYPE_A
          ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] }
          : { rcode: 0, answers: [{ type: QTYPE_AAAA, rdata: IPV6_PUBLIC_CF }], delayMs: 25 };
      }
      if (q.name === 'mixed-loopback-v6.example.org') {
        return q.qtype === QTYPE_A
          ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] }
          : { rcode: 0, answers: [{ type: QTYPE_AAAA, rdata: IPV6_LOOPBACK }], delayMs: 25 };
      }
      if (q.name === 'mixed-ula-v6.example.org') {
        return q.qtype === QTYPE_A
          ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [1, 1, 1, 1] }] }
          : { rcode: 0, answers: [{ type: QTYPE_AAAA, rdata: IPV6_ULA }], delayMs: 25 };
      }
      if (q.name === 'private-v4-v6-blackhole.example.org') {
        return q.qtype === QTYPE_A ? { rcode: 0, answers: [{ type: QTYPE_A, rdata: [127, 0, 0, 1] }] } : 'drop';
      }
      return 'drop';
    }, async (stubServer) => {
      // 1. Valid IPv4 + AAAA blackhole resolves cleanly within grace window (NOT stalling 4000ms)
      const t0 = performance.now();
      const v4Only = await resolveAndValidateHost('v4-aaaa-blackhole.example.org', {
        timeoutMs: 4000,
        resolverServers: [stubServer]
      });
      const v4Ms = performance.now() - t0;
      assert.deepEqual(v4Only, [{ address: '1.1.1.1', family: 4 }]);
      assert.ok(v4Ms < 1200, `Expected AAAA-blackhole grace resolution < 1200ms, took ${v4Ms.toFixed(1)}ms`);

      // 2. Symmetric: valid IPv6 + A blackhole resolves cleanly within grace window
      const t1 = performance.now();
      const v6Only = await resolveAndValidateHost('v6-a-blackhole.example.org', {
        timeoutMs: 4000,
        resolverServers: [stubServer]
      });
      const v6Ms = performance.now() - t1;
      assert.deepEqual(v6Only, [{ address: '2606:4700:4700::1111', family: 6 }]);
      assert.ok(v6Ms < 1200, `Expected A-blackhole grace resolution < 1200ms, took ${v6Ms.toFixed(1)}ms`);

      // 3. Fast path: valid IPv4 + immediate ENODATA on AAAA skips grace timer wait
      const t2 = performance.now();
      const fastV4 = await resolveAndValidateHost('v4-fast-v6-nodata.example.org', {
        timeoutMs: 4000,
        resolverServers: [stubServer]
      });
      assert.deepEqual(fastV4, [{ address: '1.1.1.1', family: 4 }]);
      assert.ok(performance.now() - t2 < 250, 'Immediate ENODATA sibling must resolve without waiting for grace timer');

      // 4. Both public families arriving within grace window are combined & returned
      const dual = await resolveAndValidateHost('dual-stack-public.example.org', {
        timeoutMs: 4000,
        resolverServers: [stubServer]
      });
      assert.deepEqual(dual, [
        { address: '1.1.1.1', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 }
      ]);

      // 5. Public IPv4 + private IPv6 (::1 or fc00::1) arriving quickly MUST fail closed
      for (const host of ['mixed-loopback-v6.example.org', 'mixed-ula-v6.example.org']) {
        await assert.rejects(
          () => resolveAndValidateHost(host, { timeoutMs: 4000, resolverServers: [stubServer] }),
          (err) => err instanceof SsrfBlockedError && err.reason === 'RESOLVED_TO_BLOCKED_IP'
        );
      }

      // 6. Private IPv4 + AAAA blackhole MUST reject immediately without waiting for grace/timeout
      const t3 = performance.now();
      await assert.rejects(
        () => resolveAndValidateHost('private-v4-v6-blackhole.example.org', {
          timeoutMs: 4000,
          resolverServers: [stubServer]
        }),
        (err) => err instanceof SsrfBlockedError && err.reason === 'RESOLVED_TO_BLOCKED_IP'
      );
      assert.ok(performance.now() - t3 < 250, 'Blocked first-family IP must reject immediately');
    });
  });
});

describe('150B. P1-RT2 Stage-3 __PWS_RELAY_PREFETCHED_QUERIES__ Semantic Parity', () => {
  it('ignores earlier typeof/fallback/empty-array guards and extracts balanced JSON payload from later script or statement', () => {
    const htmlSeparateScripts = [
      '<html><head>',
      '<script>if (typeof window.__PWS_RELAY_PREFETCHED_QUERIES__ === "undefined") { window.__PWS_RELAY_PREFETCHED_QUERIES__ = window.__PWS_RELAY_PREFETCHED_QUERIES__ || []; }</script>',
      '<script>window.__PWS_RELAY_PREFETCHED_QUERIES__ = [];</script>',
      '<script>window.__PWS_RELAY_PREFETCHED_QUERIES__ = [{"pin":{"id":"555555555555","title":"Prefetched Cozy Kitchen","repin_count":88}}]; window.__NEXT__ = 1;</script>',
      '</head></html>'
    ].join('');

    const pin1 = extractPinFromHtml(htmlSeparateScripts, '555555555555');
    assert.equal(pin1?.pin_id, '555555555555');
    assert.equal(pin1?.title, 'Prefetched Cozy Kitchen');
    assert.equal(pin1?.repins, 88);

    const htmlSameScript = [
      '<html><body><script>',
      'if (window.__PWS_RELAY_PREFETCHED_QUERIES__ == null) { window.__PWS_RELAY_PREFETCHED_QUERIES__ = window.__PWS_RELAY_PREFETCHED_QUERIES__ || []; }',
      'window.__PWS_RELAY_PREFETCHED_QUERIES__\n\t = \r\n {"data":{"pin":{"id":"777777777777","title":"Quoted } ] \\" Title","repin_count":31}}};',
      'window.__TRAILING_MARKER__ = true;',
      '</script></body></html>'
    ].join('\n');

    const pin2 = extractPinFromHtml(htmlSameScript, '777777777777');
    assert.equal(pin2?.pin_id, '777777777777');
    assert.equal(pin2?.title, 'Quoted } ] " Title');
    assert.equal(pin2?.repins, 31);

    // O(N) guardrail against repeated unclosed prefetch assignments
    const advPrefetch = `<script>${'window.__PWS_RELAY_PREFETCHED_QUERIES__ = {'.repeat(15_000)}</script>`;
    const t0 = performance.now();
    assert.equal(extractPinFromHtml(advPrefetch, '123456789012'), null);
    assert.ok(performance.now() - t0 < 250, 'Adversarial prefetch storm must complete in O(N) (< 250ms)');
  });
});

describe('150C. P2-RT2 Bounded Response UTF-8 BOM & Split Multi-Byte Decoding', () => {
  it('strips UTF-8 BOM across streaming ReadableStream (split BOM + split 4-byte emoji), .text(), and .arrayBuffer() mocks', async () => {
    const rawJsonBytes = Buffer.from('{"ok":true,"label":"Café 🚀"}', 'utf8');
    const bomBytes = Buffer.from([0xef, 0xbb, 0xbf]);
    const fullBytes = Buffer.concat([bomBytes, rawJsonBytes]);

    // Split inside BOTH the 3-byte BOM (after byte 2) AND the 4-byte UTF-8 emoji sequence
    const emojiOffset = fullBytes.indexOf(Buffer.from('🚀', 'utf8'));
    assert.ok(emojiOffset > 3);
    const chunks = [
      fullBytes.subarray(0, 2),
      fullBytes.subarray(2, emojiOffset + 2),
      fullBytes.subarray(emojiOffset + 2)
    ];

    const makeSplitStreamRes = () => {
      let idx = 0;
      return new Response(new ReadableStream({
        pull(ctrl) {
          if (idx < chunks.length) ctrl.enqueue(new Uint8Array(chunks[idx++]));
          else ctrl.close();
        }
      }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
    };

    const decodedText = await readBoundedResponseText(makeSplitStreamRes(), 4096);
    assert.equal(decodedText, '{"ok":true,"label":"Café 🚀"}');
    assert.equal(decodedText.charCodeAt(0), 0x7b);

    const streamedJson = await readBoundedResponseJson(makeSplitStreamRes(), 4096);
    assert.deepEqual(streamedJson, { ok: true, label: 'Café 🚀' });

    // Lightweight .text() mock with leading U+FEFF BOM
    const textMockJson = await readBoundedResponseJson(
      { ok: true, status: 200, text: async () => '\uFEFF{"ok":true,"source":"text-mock"}' },
      4096
    );
    assert.deepEqual(textMockJson, { ok: true, source: 'text-mock' });

    // Lightweight .arrayBuffer() mock with leading UTF-8 BOM bytes
    const abBuf = fullBytes.buffer.slice(fullBytes.byteOffset, fullBytes.byteOffset + fullBytes.byteLength);
    const abMockJson = await readBoundedResponseJson(
      { ok: true, status: 200, arrayBuffer: async () => abBuf },
      4096
    );
    assert.deepEqual(abMockJson, { ok: true, label: 'Café 🚀' });
  });
});

describe('150D. P2-RT3 safeExternalFetch 304 Passthrough & lookupOpts.all Alias Isolation', () => {
  it('returns 304/300/305 cleanly without Location header, keeps 302 missing-Location strict, and isolates lookupOpts.all mutations', async () => {
    await closeSafeExternalFetch();
    const dualLookup = async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 }
    ];

    try {
      // 1. 304 Not Modified (and 300 / 305) without Location must return res cleanly
      for (const status of [304, 300, 305]) {
        const res = await safeExternalFetch('https://publisher.example.org/cached', {
          timeoutMs: 2000,
          lookupFn: dualLookup,
          fetchFn: async () => new Response(null, { status, headers: { etag: '"v1"' } })
        });
        assert.equal(res.status, status);
      }

      // 2. True redirect statuses (301/302/303/307/308) without Location still throw
      await assert.rejects(
        () => safeExternalFetch('https://publisher.example.org/broken-redirect', {
          timeoutMs: 2000,
          lookupFn: dualLookup,
          fetchFn: async () => new Response(null, { status: 302 })
        }),
        /Redirect HTTP 302 missing Location header/
      );

      // 3. Mutating the array or record returned by pinnedLookup({ all: true }) must NOT corrupt store.records
      await safeExternalFetch('https://publisher.example.org/alias-check', {
        timeoutMs: 2000,
        lookupFn: dualLookup,
        fetchFn: async (_url, init) => {
          const optsSym = Object.getOwnPropertySymbols(init.dispatcher).find((s) => s.description === 'options');
          const pinnedLookup = init.dispatcher[optsSym].connect.lookup;
          const runLookup = (opts) => new Promise((resolve, reject) => {
            pinnedLookup('publisher.example.org', opts, (err, ...args) => (err ? reject(err) : resolve(args)));
          });

          const [firstAll] = await runLookup({ all: true });
          assert.deepEqual(firstAll, [
            { address: '1.1.1.1', family: 4 },
            { address: '2606:4700:4700::1111', family: 6 }
          ]);

          // Attempt to poison the returned array & element object in place
          firstAll[0].address = '127.0.0.1';
          firstAll.push({ address: '169.254.169.254', family: 4 });
          firstAll.splice(1, 1);

          const [secondAll] = await runLookup({ all: true });
          assert.notEqual(secondAll, firstAll);
          assert.deepEqual(secondAll, [
            { address: '1.1.1.1', family: 4 },
            { address: '2606:4700:4700::1111', family: 6 }
          ]);

          const [singleAddr, singleFam] = await runLookup({});
          assert.equal(singleAddr, '1.1.1.1');
          assert.equal(singleFam, 4);

          return new Response('ok', { status: 200 });
        }
      });
    } finally {
      await closeSafeExternalFetch();
    }
  });
});
