import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { describe, it, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FAKE_MEDIA_ENTRY_ID,
  FAKE_MEDIA_ENTRY_TITLE,
  FAKE_MEDIA_FILE_BYTES,
  FAKE_MEDIA_FILE_ID,
  FAKE_SET_ID,
  FAKE_SET_MEDIA_ENTRY_IDS,
  exportPaths,
} from './export-fixtures.mjs';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');

const TOKEN = process.env.FAKE_MADEK_API_TOKEN || 'test-token';
const base =
  process.env.FAKE_MADEK_API_TEST_URL ||
  `http://127.0.0.1:${process.env.FAKE_MADEK_API_PORT || '9191'}`;

function get(pathname) {
  return new Promise((resolve, reject) => {
    http
      .get(
        `${base}${pathname}`,
        {
          headers: {
            Accept: 'application/json-roa+json',
            Authorization: `token ${TOKEN}`,
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }
      )
      .on('error', reject);
  });
}

function getV2(pathname) {
  return new Promise((resolve, reject) => {
    http
      .get(
        `${base}${pathname}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `token ${TOKEN}`,
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }
      )
      .on('error', reject);
  });
}

describe('fake-madek-api export fixtures', () => {
  it('serves media entry and title meta-datum', async () => {
    const paths = exportPaths(base);
    const entry = await get(`/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/`);
    assert.equal(entry.status, 200);

    const meta = await get(`/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/meta-data/`);
    assert.equal(meta.status, 200);
    assert.match(meta.body, /00000000-0000-4000-8000-000000000012/);

    const md = await get(new URL(paths.metaDatumTitle).pathname);
    assert.equal(md.status, 200);
    const parsed = JSON.parse(md.body);
    assert.equal(parsed.value, FAKE_MEDIA_ENTRY_TITLE);
  });

  it('filters meta-data by meta_keys for prefix lookup', async () => {
    const entryMeta = `/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/meta-data/`;
    const titleQuery = encodeURIComponent(JSON.stringify(['madek_core:title']));
    const subtitleQuery = encodeURIComponent(JSON.stringify(['madek_core:subtitle']));

    const unfiltered = await get(entryMeta);
    assert.equal(unfiltered.status, 200);
    assert.match(unfiltered.body, /00000000-0000-4000-8000-000000000012/);

    const withPrefix = await get(`${entryMeta}?meta_keys=${titleQuery}`);
    assert.equal(withPrefix.status, 200);
    assert.match(withPrefix.body, /00000000-0000-4000-8000-000000000012/);

    const withoutValue = await get(`${entryMeta}?meta_keys=${subtitleQuery}`);
    assert.equal(withoutValue.status, 200);
    const empty = JSON.parse(withoutValue.body);
    assert.deepEqual(empty['_json-roa'].collection.relations, {});

    const subtitleKey = await get('/api/meta-keys/madek_core:subtitle/');
    assert.equal(subtitleKey.status, 200);
    const key = JSON.parse(subtitleKey.body);
    assert.equal(key.id, 'madek_core:subtitle');
    assert.equal(key.meta_datum_object_type, 'MetaDatum::Text');
  });

  it('serves vocabularies and meta-keys for schema export', async () => {
    const voc = await get('/api/vocabularies/');
    assert.equal(voc.status, 200);
    const parsed = JSON.parse(voc.body);
    const memberHref =
      parsed['_json-roa'].collection.relations['0'].href;
    assert.match(memberHref, /\/api\/vocabularies\/madek_core\/$/);
    const vocabulary = await get(new URL(memberHref).pathname);
    assert.equal(vocabulary.status, 200);
    const metaKeysHref = JSON.parse(vocabulary.body)['_json-roa'].relations['meta-keys'].href;
    const keys = await get(new URL(metaKeysHref).pathname);
    assert.equal(keys.status, 200);
  });

  it('serves set with three child media entries', async () => {
    const collection = await get(`/api/collections/${FAKE_SET_ID}/`);
    assert.equal(collection.status, 200);
    const children = await get(
      `/api/media-entries/?collection_id=${FAKE_SET_ID}&me_get_full_size=true`
    );
    assert.equal(children.status, 200);
    for (const id of FAKE_SET_MEDIA_ENTRY_IDS) {
      assert.match(children.body, new RegExp(id));
    }
  });
});

describe('fake-madek-api v2 export fixtures', () => {
  it('serves media entry and meta-data-related for dual export', async () => {
    const entry = await getV2(`/api-v2/media-entries/${FAKE_MEDIA_ENTRY_ID}/`);
    assert.equal(entry.status, 200);

    const related = await getV2(
      `/api-v2/media-entries/${FAKE_MEDIA_ENTRY_ID}/meta-data-related/`
    );
    assert.equal(related.status, 200);
    const rows = JSON.parse(related.body);
    assert.ok(Array.isArray(rows));
    assert.equal(rows[0].meta_data.string, FAKE_MEDIA_ENTRY_TITLE);
  });

  it('serves paginated vocabularies and meta-keys', async () => {
    const voc = await getV2('/api-v2/vocabularies/?page=1&size=100');
    assert.equal(voc.status, 200);
    const keys = await getV2('/api-v2/meta-keys/?page=1&size=100');
    assert.equal(keys.status, 200);
    assert.match(keys.body, /madek_core:title/);
  });

  it('serves media-files list and /api file chain as 200 by default', async () => {
    const listed = await getV2(
      `/api-v2/media-entries/${FAKE_MEDIA_ENTRY_ID}/media-files/`
    );
    assert.equal(listed.status, 200);
    assert.match(listed.body, new RegExp(FAKE_MEDIA_FILE_ID));

    const mediaFile = await get(
      `/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/media-file/`
    );
    assert.equal(mediaFile.status, 200);
    const stream = await get(`/api/media-files/${FAKE_MEDIA_FILE_ID}/data-stream/`);
    assert.equal(stream.status, 200);
    assert.match(stream.body, /fake-madek-media-file-bytes/);
  });

  it('serves meta-keys list without pagination query', async () => {
    const keys = await getV2('/api-v2/meta-keys/');
    assert.equal(keys.status, 200);
    assert.match(keys.body, /madek_core:title/);
  });

  it('advertises export stub readiness', async () => {
    const res = await getV2('/api-v2/_export-stubs-ready');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ready, true);
    assert.ok(body.stubs.includes('meta-keys'));
  });

  it('records /api vs /api-v2 hits for wizard-step tests', async () => {
    await new Promise((resolve, reject) => {
      const req = http.request(
        `${base}/_test/requests`,
        { method: 'DELETE' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end();
    });

    await get(`/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/`);
    await getV2(`/api-v2/media-entries/${FAKE_MEDIA_ENTRY_ID}/`);

    const logged = await new Promise((resolve, reject) => {
      http
        .get(`${base}/_test/requests`, (res) => {
          let body = '';
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () =>
            resolve({ status: res.statusCode, body: JSON.parse(body) })
          );
        })
        .on('error', reject);
    });
    assert.equal(logged.status, 200);
    const paths = logged.body.requests.map((r) => r.path);
    assert.ok(paths.some((p) => p.startsWith('/api/') && !p.startsWith('/api-v2')));
    assert.ok(paths.some((p) => p.startsWith('/api-v2/')));
  });
});

function waitFor(url, headers, timeoutMs = 10_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, { headers }, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve(res.statusCode);
        else if (Date.now() - started > timeoutMs) {
          reject(new Error(`timed out waiting for ${url} (${res.statusCode})`));
        } else {
          setTimeout(attempt, 100);
        }
      });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) reject(new Error(`timed out waiting for ${url}`));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

describe('fake-madek-api api-v2 media-files 500 (FAKE_MADEK_MEDIA_FILES_STATUS)', () => {
  let child;
  let failBase;

  before(async () => {
    const port = 21191 + Math.floor(Math.random() * 1000);
    failBase = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        FAKE_MADEK_API_PORT: String(port),
        FAKE_MADEK_API_TOKEN: TOKEN,
        FAKE_MADEK_MEDIA_FILES_STATUS: '500',
      },
      stdio: 'ignore',
    });
    await waitFor(`${failBase}/api-v2/_export-stubs-ready`, {
      Accept: 'application/json',
      Authorization: `token ${TOKEN}`,
    });
  });

  after(() => {
    if (child && !child.killed) child.kill('SIGTERM');
  });

  function getOn(pathname, accept) {
    return new Promise((resolve, reject) => {
      http
        .get(
          `${failBase}${pathname}`,
          {
            headers: {
              Accept: accept,
              Authorization: `token ${TOKEN}`,
            },
          },
          (res) => {
            let body = '';
            res.on('data', (c) => {
              body += c;
            });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        )
        .on('error', reject);
    });
  }

  it('returns 500 for the v2 media-files list and 200 for the /api file chain', async () => {
    const listed = await getOn(
      `/api-v2/media-entries/${FAKE_MEDIA_ENTRY_ID}/media-files/`,
      'application/json'
    );
    assert.equal(listed.status, 500);

    const mediaFile = await getOn(
      `/api/media-entries/${FAKE_MEDIA_ENTRY_ID}/media-file/`,
      'application/json-roa+json'
    );
    assert.equal(mediaFile.status, 200);

    const stream = await getOn(
      `/api/media-files/${FAKE_MEDIA_FILE_ID}/data-stream/`,
      'application/json-roa+json'
    );
    assert.equal(stream.status, 200);
    assert.match(stream.body, /fake-madek-media-file-bytes/);

    const v2Stream = await getOn(
      `/api-v2/media-files/${FAKE_MEDIA_FILE_ID}/data-stream/`,
      'application/json'
    );
    assert.equal(v2Stream.status, 200);
  });
});

describe('fake-madek-api truncated data-stream then Range 206', () => {
  let child;
  let truncBase;

  before(async () => {
    const port = 22191 + Math.floor(Math.random() * 1000);
    truncBase = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        FAKE_MADEK_API_PORT: String(port),
        FAKE_MADEK_API_TOKEN: TOKEN,
        FAKE_MADEK_TRUNCATE_DATA_STREAM: '1',
        FAKE_MADEK_TRUNCATE_AFTER_BYTES: '10',
      },
      stdio: 'ignore',
    });
    await waitFor(`${truncBase}/api-v2/_export-stubs-ready`, {
      Accept: 'application/json',
      Authorization: `token ${TOKEN}`,
    });
  });

  after(() => {
    if (child && !child.killed) child.kill('SIGTERM');
  });

  function getStream(pathname, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const req = http.get(
        `${truncBase}${pathname}`,
        {
          headers: {
            Accept: 'application/octet-stream',
            Authorization: `token ${TOKEN}`,
            ...extraHeaders,
          },
        },
        (res) => {
          const chunks = [];
          const finish = (error) => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
              error: error || null,
            });
          };
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => finish(null));
          res.on('error', (err) => finish(err));
          res.on('aborted', () => finish(new Error('aborted')));
        }
      );
      req.on('error', reject);
    });
  }

  async function assertTruncateThenRange(pathname) {
    const first = await getStream(pathname);
    assert.equal(first.status, 200);
    assert.equal(Number(first.headers['content-length']), FAKE_MEDIA_FILE_BYTES.length);
    assert.ok(
      first.body.length < FAKE_MEDIA_FILE_BYTES.length,
      `first body should be truncated, got ${first.body.length}`
    );
    assert.deepEqual(first.body, FAKE_MEDIA_FILE_BYTES.subarray(0, first.body.length));

    const range = await getStream(pathname, {
      Range: `bytes=${first.body.length}-`,
    });
    assert.equal(range.status, 206);
    assert.equal(
      range.headers['content-range'],
      `bytes ${first.body.length}-${FAKE_MEDIA_FILE_BYTES.length - 1}/${FAKE_MEDIA_FILE_BYTES.length}`
    );
    const joined = Buffer.concat([first.body, range.body]);
    assert.deepEqual(joined, FAKE_MEDIA_FILE_BYTES);
  }

  it('closes the first /api data-stream early and serves the rest as 206', async () => {
    await assertTruncateThenRange(`/api/media-files/${FAKE_MEDIA_FILE_ID}/data-stream/`);
  });

  it('closes the first /api-v2 data-stream early and serves the rest as 206', async () => {
    await assertTruncateThenRange(`/api-v2/media-files/${FAKE_MEDIA_FILE_ID}/data-stream/`);
  });
});
