import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStreamRedactor, loadRepoEnv, redactText } from './load-env.mjs';
import { hasFailedMadekRequest } from './requests.mjs';
import { downloadFinishedForTarget } from './sente.mjs';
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

test('a 416 bytes */N after a 206 reaching byte N is a verified EOF, any other 416 fails', () => {
  const url = 'https://example.invalid/api-v2/media-files/1/data-stream';
  const partial = { url, status: 206, headers: { 'content-range': 'bytes 10-26/*' } };
  const eof = { url, status: 416, headers: { 'content-range': 'bytes */27' } };
  assert.equal(hasFailedMadekRequest([partial, eof]), false);
  assert.equal(hasFailedMadekRequest([eof]), true, 'no earlier delivery of those bytes');
  assert.equal(
    hasFailedMadekRequest([{ ...partial, headers: { 'content-range': 'bytes 10-19/*' } }, eof]),
    true,
    'earlier bytes stop short of the confirmed total'
  );
  assert.equal(
    hasFailedMadekRequest([partial, { url, status: 416, headers: {} }]),
    true,
    '416 without Content-Range */N'
  );
  assert.equal(
    hasFailedMadekRequest([partial, { ...eof, url: `${url}2` }]),
    true,
    'different URL'
  );
});
