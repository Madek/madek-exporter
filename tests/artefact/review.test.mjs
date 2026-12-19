import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStreamRedactor, loadRepoEnv, redactText } from './load-env.mjs';
import { downloadDurationMs, hasFailedMadekRequest } from './requests.mjs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { WS_PONG, connectSente, downloadFinishedForTarget, wsPongFor } from './sente.mjs';
import { DEFAULT_JVM_REQUEST_TIMEOUT_MS, makeJvmClient } from './jvm.mjs';

test('dotenv preserves empty values and loads absent values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = ['ARTEFACT_TEST_EMPTY', 'ARTEFACT_TEST_ABSENT'];
  const previous = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  }));
  fs.writeFileSync(path.join(dir, '.env'), `${keys[0]}=configured\n${keys[1]}=loaded\n`);
  process.env[keys[0]] = '';
  delete process.env[keys[1]];
  loadRepoEnv(dir);
  assert.equal(process.env[keys[0]], '');
  assert.equal(process.env[keys[1]], 'loaded');
});

test('finished target comparison resolves symlinks and rejects missing paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-target-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const actual = path.join(dir, 'actual');
  const link = path.join(dir, 'link');
  fs.mkdirSync(actual);
  fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
  const db = { download: { 'download-finished': true, 'target-directory': actual } };
  assert.equal(downloadFinishedForTarget(db, link), true);
  assert.equal(downloadFinishedForTarget(db, dir), false);
  assert.equal(downloadFinishedForTarget(db, path.join(dir, 'missing')), false);
});

test('body errors only correlate streams compatible with known file and API', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-analysis-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const route = path.join(dir, 'routes', '1');
  fs.mkdirSync(route, { recursive: true });
  const write = (name, value) => fs.writeFileSync(path.join(route, name), JSON.stringify(value));
  const state = {
    download: {
      'download-finished': true,
      errors: { 'download-error': 'expected: 100; received: 10' },
      items: { 'api:entry': { state: 'failed', 'media-files': { failed: {} } } },
    },
  };
  const stream = (api, id, size) => ({
    url: `https://example.invalid/${api}/media-files/${id}/data-stream`,
    status: 200,
    headers: { 'content-length': size },
  });
  write('state.json', state);
  const analyze = (entries) => {
    write('performance.json', { entries });
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('./analyze.mjs', import.meta.url)), dir,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    return result.stdout;
  };
  const unrelated = stream('api', 'unrelated', 100);
  const wrongApi = stream('api-v2', 'failed', 100);
  const matchingId = stream('api', 'failed', 200);
  assert.match(analyze([unrelated, matchingId]), /GET ERR\s+https:\/\/example\.invalid\/api\/media-files\/failed\/data-stream/);
  assert.doesNotMatch(analyze([unrelated, wrongApi]), /GET ERR\s+https:/);
  assert.doesNotMatch(analyze([stream('api', 'not-failed', 100)]), /GET ERR\s+https:/);
  assert.match(analyze([unrelated, stream('api', 'failed', 100)]), /GET ERR\s+https:\/\/example\.invalid\/api\/media-files\/failed\/data-stream/);
  state.download.items = {
    'api:entry': { state: 'failed', 'media-files': { failed: {} } },
    'api-v2:entry': { state: 'passed', 'media-files': { failed: {} } },
  };
  write('state.json', state);
  assert.doesNotMatch(analyze([unrelated, wrongApi]), /GET ERR\s+https:/);
  state.download.items = {};
  write('state.json', state);
  assert.match(analyze([unrelated]), /GET ERR\s+https:\/\/example\.invalid\/api\/media-files\/unrelated\/data-stream/);
});

test('preview stream failures are not attributed to the original file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const route = path.join(dir, 'routes', '1');
  fs.mkdirSync(route, { recursive: true });
  const write = (name, value) => fs.writeFileSync(path.join(route, name), JSON.stringify(value));
  write('state.json', {
    download: {
      'download-finished': true,
      errors: { 'download-error': 'expected: 100; received: 10' },
      items: {
        'api:entry': {
          state: 'failed',
          'media-files': { orig: { previews: { prev: {} } } },
        },
      },
    },
  });
  write('performance.json', {
    entries: [
      { url: 'https://example.invalid/api/media-files/orig/data-stream', status: 200,
        headers: { 'content-length': 500 } },
      { url: 'https://example.invalid/api/previews/prev/data-stream', status: 200,
        headers: { 'content-length': 100 } },
    ],
  });
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('./analyze.mjs', import.meta.url)), dir,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /GET ERR\s+https:\/\/example\.invalid\/api\/previews\/prev\/data-stream/);
  assert.doesNotMatch(result.stdout, /GET ERR\s+https:\/\/example\.invalid\/api\/media-files\/orig/);
});

test('text logs are redacted, including the JVM Basic-auth header value', (t) => {
  const secret = 'jvm-secret-value';
  const basic = Buffer.from(`e2e:${secret}`).toString('base64');
  assert.equal(
    redactText(`password ${secret} auth ${basic} ok`, [secret]),
    'password ***redacted*** auth ***redacted*** ok'
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-redact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'app.log');
  const dest = path.join(dir, 'electron.log');
  fs.writeFileSync(src, `app ${secret}\n`);
  fs.writeFileSync(dest, `electron ${secret}\n`);
  const script = fileURLToPath(new URL('./redact-log.mjs', import.meta.url));
  const env = { ...process.env, MADEK_JVM_PASSWORD: secret };
  spawnSync(process.execPath, [script, src, dest], { env });
  spawnSync(process.execPath, [script, dest], { env });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'electron ***redacted***\napp ***redacted***\n');
});

test('JVM requests are bounded by a default timeout and forward cancellation', async (t) => {
  const http = await import('node:http');
  const sockets = new Set();
  const server = http.createServer(() => {});
  server.on('connection', (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const client = makeJvmClient(String(server.address().port), 'secret');
  await assert.rejects(client.request('/hang', { timeoutMs: 50 }));
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(client.request('/hang', { signal: ac.signal }));
  assert.ok(DEFAULT_JVM_REQUEST_TIMEOUT_MS > 0 && Number.isFinite(DEFAULT_JVM_REQUEST_TIMEOUT_MS));
});

test('capture treats recovered Madek 5xx entries as failed requests', () => {
  const ok = { url: 'https://example.invalid/api/media-entries/a', status: 200 };
  assert.equal(hasFailedMadekRequest([ok]), false);
  assert.equal(
    hasFailedMadekRequest([ok, { url: 'https://example.invalid/api-v2/x', status: 500 }]),
    true
  );
  assert.equal(
    hasFailedMadekRequest([{ url: 'https://example.invalid/other', status: 500 }]),
    false
  );
});

test('text redaction covers the empty-username Basic-auth value used by Electron', () => {
  const secret = 'jvm-secret-value';
  const basic = Buffer.from(`:${secret}`).toString('base64');
  assert.equal(redactText(`Authorization: Basic ${basic}`, [secret]), 'Authorization: Basic ***redacted***');
});

test('stream redactor catches secrets split across chunks and flushes the rest', () => {
  const secret = 'jvm-secret-value';
  const basic = Buffer.from(`:${secret}`).toString('base64');
  const redactor = createStreamRedactor(() => [secret]);
  for (const text of [`pw ${secret} end`, `auth ${basic} end`]) {
    for (let cut = 1; cut < text.length; cut += 1) {
      const r = createStreamRedactor(() => [secret]);
      const out = r.push(text.slice(0, cut)) + r.push(text.slice(cut)) + r.flush();
      assert.equal(out.includes(secret) || out.includes(basic), false, `cut ${cut}`);
      assert.match(out, /\*\*\*redacted\*\*\* end$/);
    }
  }
  assert.equal(redactor.push('plain text') + redactor.flush(), 'plain text');
});

test('a 416 bytes */N is accepted only when the JVM flagged it verified-eof', () => {
  const url = 'https://example.invalid/api-v2/media-files/1/data-stream';
  const eof = { url, status: 416, headers: { 'content-range': 'bytes */27' } };
  assert.equal(hasFailedMadekRequest([eof]), true, 'headers alone do not prove delivery');
  assert.equal(
    hasFailedMadekRequest([{ url, status: 200, headers: { 'content-length': '27' } }, eof]),
    true,
    'a truncated 200 advertising the same length is not evidence'
  );
  assert.equal(hasFailedMadekRequest([{ ...eof, 'verified-eof': true }]), false);
  assert.equal(
    hasFailedMadekRequest([{ ...eof, 'verified-eof': true, headers: {} }]),
    true,
    'flag without Content-Range */N'
  );
  assert.equal(
    hasFailedMadekRequest([{ url, status: 416, 'verified-eof': true, headers: { 'content-range': 'bytes 1-2/3' } }]),
    true
  );
});

test('export duration comes from download timestamps, not header-arrival times', () => {
  assert.equal(
    downloadDurationMs({ 'download-started-at': 1_000, 'download-finished-at': 181_000 }),
    180_000
  );
  assert.equal(
    downloadDurationMs({ download: null, 'download-started-at': 5, 'download-finished-at': null }),
    null
  );
  assert.equal(downloadDurationMs({ 'download-started-at': 9, 'download-finished-at': 1 }), null);
});

test(
  'global WebSocket sends Authorization and Cookie via the headers init object',
  { timeout: 15_000 },
  async () => {
    const server = http.createServer();
    let ws;
    try {
      const seen = new Promise((resolve, reject) => {
        server.on('upgrade', (req, socket) => {
          resolve({ auth: req.headers.authorization, cookie: req.headers.cookie });
          socket.destroy();
        });
        server.on('error', reject);
        setTimeout(() => reject(new Error('no upgrade request within 10s')), 10_000).unref();
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/chsk`, {
        headers: { Authorization: 'Basic abc', Cookie: 'a=b' },
      });
      // The server destroys the socket after the upgrade request, so an error
      // event is expected; only a pre-upgrade failure must fail the test.
      const failedEarly = new Promise((_, reject) => {
        ws.addEventListener('error', (ev) => setTimeout(() => reject(new Error(ev?.message || 'WebSocket error before upgrade')), 1000));
      });
      const headers = await Promise.race([seen, failedEarly]);
      assert.deepEqual(headers, { auth: 'Basic abc', cookie: 'a=b' });
    } finally {
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }
);

test('server ws-ping is answered with a ws-pong, other messages are not', () => {
  assert.equal(wsPongFor('-:chsk/ws-ping'), WS_PONG);
  assert.equal(WS_PONG, '-[:chsk/ws-pong]');
  assert.equal(wsPongFor('-[:madek/db {}]'), null);
  assert.equal(wsPongFor('-[:chsk/handshake [nil nil nil true]]'), null);
  assert.equal(wsPongFor(''), null);
});

test('Sente client keeps following the JVM over AJAX after an unexpected WebSocket close', { timeout: 30_000 }, async () => {
  const frame = (text) => {
    const payload = Buffer.from(text);
    assert.ok(payload.length < 126);
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  };
  const handshake = '-[:chsk/handshake [nil nil nil true]]';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('handshake?') === 'true') {
      res.end(handshake);
    } else if (!server.polled) {
      server.polled = true;
      res.end('-[:chsk/recv [:madek/db {:marker "ajax"}]]');
    } else {
      setTimeout(() => res.end('-:chsk/timeout'), 200);
    }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(frame(handshake));
    socket.write(frame('-[:chsk/recv [:madek/db {:marker "ws"}]]'));
    setTimeout(() => socket.destroy(), 300);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let sente;
  try {
    sente = await connectSente({ port: server.address().port, authHeader: 'Basic abc' });
    assert.equal(sente.transport(), 'ws');
    const deadline = Date.now() + 10_000;
    while (sente.getDb()?.marker !== 'ajax' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(sente.getDb()?.marker, 'ajax', 'state follows the JVM after the socket dropped');
  } finally {
    await sente?.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

function wsDropServer(onAjax) {
  const frame = (text) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);
  const server = http.createServer(onAjax);
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(frame('-[:chsk/handshake [nil nil nil true]]'));
    socket.write(frame('-[:chsk/recv [:madek/db {:marker "ws"}]]'));
    setTimeout(() => socket.destroy(), 300);
  });
  return server;
}

async function stopServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

test('Sente AJAX recovery retries a failed handshake until the endpoint is back', { timeout: 30_000 }, async () => {
  let handshakes = 0;
  const server = wsDropServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('handshake?') === 'true') {
      handshakes += 1;
      if (handshakes < 3) {
        res.statusCode = 500;
        res.end('boom');
      } else {
        res.end('-[:chsk/handshake [nil nil nil true]]');
      }
    } else if (!server.polled) {
      server.polled = true;
      res.end('-[:chsk/recv [:madek/db {:marker "ajax"}]]');
    } else {
      setTimeout(() => res.end('-:chsk/timeout'), 200);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let sente;
  try {
    sente = await connectSente({ port: server.address().port, authHeader: 'Basic abc' });
    const deadline = Date.now() + 15_000;
    while (sente.getDb()?.marker !== 'ajax' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(sente.getDb()?.marker, 'ajax');
    assert.ok(handshakes >= 3, 'handshake was retried after failures');
  } finally {
    await sente?.close();
    await stopServer(server);
  }
});

test('Sente close() aborts a pending AJAX recovery handshake', { timeout: 30_000 }, async () => {
  let aborted = false;
  let received = false;
  const server = wsDropServer((req) => {
    // Never answer: the handshake stays pending until the client aborts it.
    received = true;
    req.on('close', () => {
      aborted = true;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let sente;
  try {
    sente = await connectSente({ port: server.address().port, authHeader: 'Basic abc' });
    const deadline = Date.now() + 10_000;
    while (!received && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(received, 'recovery handshake reached the server');
    const started = Date.now();
    await sente.close();
    assert.ok(Date.now() - started < 2_000, 'close returns promptly');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(aborted, 'the pending handshake request was aborted');
  } finally {
    await stopServer(server);
  }
});
