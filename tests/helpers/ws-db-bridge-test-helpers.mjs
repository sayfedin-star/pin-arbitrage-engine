/**
 * tests/helpers/ws-db-bridge-test-helpers.mjs
 *
 * Pure loopback TCP & RFC 6455 wire test helpers for `tests/102-ws-db-bridge-codec-and-tunnel.test.mjs`.
 * Zero filesystem reads, zero public-IP dials.
 */

import { randomBytes } from 'node:crypto';
import net from 'node:net';

const PG_SSL_PROBE_PACKET = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);

const CRLF_CRLF = Buffer.from('\r\n\r\n', 'latin1');

/**
 * Allocates an ephemeral loopback port that is immediately closed (guaranteed unreachable).
 */
export async function getEphemeralClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
  });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

/**
 * Local mock PostgreSQL wire server:
 * - Replies `'N'` (`0x4e`) to an 8-byte PostgreSQL SSLRequest packet.
 * - Echoes all subsequent binary stream bytes back to the client.
 * - Tracks live/closed socket counts for zero-zombie verification.
 */
export async function startMockPgWireServer({ onData = null } = {}) {
  let totalConnections = 0;
  let activeConnections = 0;
  let closedConnections = 0;
  const sockets = new Set();

  const server = net.createServer((sock) => {
    totalConnections += 1;
    activeConnections += 1;
    sockets.add(sock);
    sock.setNoDelay(true);
    let sawFirstChunk = false;

    sock.on('data', (chunk) => {
      if (!sawFirstChunk && chunk.length >= 8 && chunk.subarray(0, 8).equals(PG_SSL_PROBE_PACKET)) {
        sawFirstChunk = true;
        sock.write(Buffer.from([0x4e])); // 'N' (SSL not supported)
        const rest = chunk.subarray(8);
        if (rest.length > 0) {
          if (typeof onData === 'function') onData(sock, rest);
          else sock.write(rest);
        }
        return;
      }
      sawFirstChunk = true;
      if (typeof onData === 'function') onData(sock, chunk);
      else sock.write(chunk);
    });

    const onEnd = () => {
      if (!sockets.has(sock)) return;
      sockets.delete(sock);
      activeConnections = Math.max(0, activeConnections - 1);
      closedConnections += 1;
    };
    sock.once('close', onEnd);
    sock.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
  });
  const port = server.address().port;

  return {
    host: '127.0.0.1',
    port,
    getStats: () => ({ totalConnections, activeConnections, closedConnections }),
    close: () => new Promise((resolve) => {
      for (const s of [...sockets]) { try { s.destroy(); } catch (_) {} }
      server.close(() => resolve());
    })
  };
}

/**
 * Sends a raw HTTP/1.1 Upgrade request (with optional pipelined bytes in the same write)
 * and parses the HTTP status line, headers, and any trailing bytes after `\r\n\r\n`.
 */
export function sendRawUpgradeRequest({
  host = '127.0.0.1',
  port,
  method = 'GET',
  path = '/api/internal/db-bridge',
  headers = {},
  pipelinedBytes = null,
  timeoutMs = 3_000
}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error('Timed out waiting for raw upgrade response'));
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        resolve(res);
      }
    };

    const parseAndResolve = () => {
      const idx = buf.indexOf(CRLF_CRLF);
      if (idx === -1) return false;
      const headStr = buf.subarray(0, idx).toString('latin1');
      const trailing = buf.subarray(idx + 4);
      const lines = headStr.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(lines[0] || '');
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      const respHeaders = {};
      for (let i = 1; i < lines.length; i++) {
        const c = lines[i].indexOf(':');
        if (c > 0) respHeaders[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
      }
      if (statusCode === 101) {
        sock.pause();
        finish(null, { statusCode, headers: respHeaders, body: '', trailing, socket: sock });
        return true;
      }
      const contentLength = Number(respHeaders['content-length'] || 0);
      if (contentLength > 0 && trailing.length < contentLength) return false;
      const body = trailing.subarray(0, contentLength || trailing.length).toString('utf8');
      sock.destroy();
      finish(null, { statusCode, headers: respHeaders, body, trailing: Buffer.alloc(0), socket: null });
      return true;
    };

    function onData(chunk) {
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
      parseAndResolve();
    }
    function onError(err) { finish(err); }
    function onClose() {
      if (!parseAndResolve()) finish(new Error(`Socket closed before HTTP header end (bytes=${buf.length})`));
    }

    sock.on('data', onData);
    sock.on('error', onError);
    sock.on('close', onClose);

    sock.once('connect', () => {
      sock.setNoDelay(true);
      const merged = {
        Host: `${host}:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...headers
      };
      let reqStr = `${method} ${path} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && v !== null) reqStr += `${k}: ${v}\r\n`;
      }
      reqStr += '\r\n';
      const reqBuf = Buffer.from(reqStr, 'latin1');
      if (pipelinedBytes && pipelinedBytes.length > 0) {
        sock.write(Buffer.concat([reqBuf, pipelinedBytes]));
      } else {
        sock.write(reqBuf);
      }
    });
  });
}

/**
 * Transparent TCP pass-through spy sitting between client tunnel and server bridge
 * that inspects every RFC 6455 frame header after HTTP 101 to record max payload frame size.
 */
export async function startWsFrameSizeSpyProxy(upstreamPort) {
  let maxClientToServerFrame = 0;
  let maxServerToClientFrame = 0;
  let clientFrameCount = 0;
  let serverFrameCount = 0;
  const activeSockets = new Set();

  const inspectStream = (onFrameSize) => {
    let upgraded = false;
    let accum = Buffer.alloc(0);
    return (chunk) => {
      accum = accum.length === 0 ? Buffer.from(chunk) : Buffer.concat([accum, chunk]);
      if (!upgraded) {
        const idx = accum.indexOf(CRLF_CRLF);
        if (idx === -1) return;
        upgraded = true;
        accum = accum.subarray(idx + 4);
      }
      let pos = 0;
      while (accum.length - pos >= 2) {
        const b1 = accum[pos + 1];
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let hdr = 2;
        if (len === 126) {
          if (accum.length - pos < 4) break;
          len = accum.readUInt16BE(pos + 2);
          hdr = 4;
        } else if (len === 127) {
          if (accum.length - pos < 10) break;
          len = accum.readUInt32BE(pos + 2) * 4294967296 + accum.readUInt32BE(pos + 6);
          hdr = 10;
        }
        const total = hdr + (masked ? 4 : 0) + len;
        if (accum.length - pos < total) break;
        const opcode = accum[pos] & 0x0f;
        if (opcode === 0x02) onFrameSize(len);
        pos += total;
      }
      if (pos > 0) accum = accum.subarray(pos);
    };
  };

  const server = net.createServer((down) => {
    const up = net.connect({ host: '127.0.0.1', port: upstreamPort });
    activeSockets.add(down);
    activeSockets.add(up);
    const spyC2S = inspectStream((sz) => {
      clientFrameCount += 1;
      if (sz > maxClientToServerFrame) maxClientToServerFrame = sz;
    });
    const spyS2C = inspectStream((sz) => {
      serverFrameCount += 1;
      if (sz > maxServerToClientFrame) maxServerToClientFrame = sz;
    });
    down.on('data', (c) => { spyC2S(c); if (!up.destroyed && !up.write(c)) down.pause(); });
    up.on('drain', () => { if (!down.destroyed) down.resume(); });
    up.on('data', (c) => { spyS2C(c); if (!down.destroyed && !down.write(c)) up.pause(); });
    down.on('drain', () => { if (!up.destroyed) up.resume(); });
    const drop = () => {
      activeSockets.delete(down);
      activeSockets.delete(up);
      if (!down.destroyed) down.destroy();
      if (!up.destroyed) up.destroy();
    };
    down.on('close', drop);
    down.on('error', drop);
    up.on('close', drop);
    up.on('error', drop);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
  });
  return {
    port: server.address().port,
    getStats: () => ({ maxClientToServerFrame, maxServerToClientFrame, clientFrameCount, serverFrameCount }),
    close: () => new Promise((resolve) => {
      for (const s of [...activeSockets]) { try { s.destroy(); } catch (_) {} }
      server.close(() => resolve());
    })
  };
}

/**
 * Streams a full binary buffer over a TCP socket and reads back `expectedBytes` exact response bytes
 * (with optional throttled receiver backpressure pauses).
 */
export function roundTripTcpBytes(port, payload, { throttlePauseMs = 0, sendSslProbeFirst = false } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const chunks = [];
    let received = 0;
    let sawSslReply = !sendSslProbeFirst;
    let settled = false;

    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      if (err) reject(err);
      else resolve(buf);
    };

    sock.on('error', (err) => finish(err));
    sock.on('close', () => {
      if (!settled) finish(new Error(`TCP stream closed early (${received}/${payload.length} bytes)`));
    });

    sock.on('data', (chunk) => {
      let data = chunk;
      if (!sawSslReply) {
        if (data[0] !== 0x4e) return finish(new Error(`Expected PG SSL 'N' byte, got 0x${data[0].toString(16)}`));
        sawSslReply = true;
        data = data.subarray(1);
        if (data.length === 0) return;
      }
      chunks.push(data);
      received += data.length;
      if (received >= payload.length) {
        finish(null, Buffer.concat(chunks).subarray(0, payload.length));
        return;
      }
      if (throttlePauseMs > 0) {
        sock.pause();
        setTimeout(() => { if (!settled && !sock.destroyed) sock.resume(); }, throttlePauseMs);
      }
    });

    sock.once('connect', () => {
      sock.setNoDelay(true);
      if (sendSslProbeFirst) sock.write(PG_SSL_PROBE_PACKET);
      sock.write(payload);
    });
  });
}
