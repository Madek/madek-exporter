import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRepoEnv } from './load-env.mjs';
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
