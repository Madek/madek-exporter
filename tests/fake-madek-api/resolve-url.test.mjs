import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  FAKE_MEDIA_ENTRY_ID,
  FAKE_MEDIA_ENTRY_SPEAKING,
  FAKE_MEDIA_ENTRY_TITLE,
  FAKE_SET_ID,
  FAKE_SET_SPEAKING,
  FAKE_SET_TITLE,
} from './export-fixtures.mjs';

const TOKEN = process.env.FAKE_MADEK_API_TOKEN || 'test-token';
const base =
  process.env.FAKE_MADEK_API_TEST_URL ||
  `http://127.0.0.1:${process.env.FAKE_MADEK_API_PORT || '9191'}`;

function getHtml(pathname, { followRedirects = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      `${base}${pathname}`,
      {
        headers: {
          Accept: 'text/html',
          Authorization: `token ${TOKEN}`,
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          if (
            followRedirects &&
            [301, 302, 303, 307, 308].includes(res.statusCode) &&
            res.headers.location
          ) {
            const loc = res.headers.location;
            const next = loc.startsWith('http')
              ? new URL(loc).pathname
              : loc;
            getHtml(next, { followRedirects: false, headers })
              .then(resolve)
              .catch(reject);
            return;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
          });
        });
      }
    );
    req.on('error', reject);
  });
}

describe('fake-madek-api HTML speaking-URL stubs', () => {
  it('serves MediaEntryShow HTML for UUID entry path', async () => {
    const res = await getHtml(`/entries/${FAKE_MEDIA_ENTRY_ID}`);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'] || '', /text\/html/);
    assert.match(res.body, /MediaEntryShow/);
    assert.match(
      res.body,
      new RegExp(`&quot;type&quot;:&quot;MediaEntry&quot;,&quot;uuid&quot;:&quot;${FAKE_MEDIA_ENTRY_ID}&quot;`)
    );
    assert.match(res.body, new RegExp(FAKE_MEDIA_ENTRY_TITLE));
  });

  it('serves the same MediaEntry uuid for the speaking slug', async () => {
    const res = await getHtml(`/entries/${FAKE_MEDIA_ENTRY_SPEAKING}`);
    assert.equal(res.status, 200);
    assert.match(
      res.body,
      new RegExp(`&quot;uuid&quot;:&quot;${FAKE_MEDIA_ENTRY_ID}&quot;`)
    );
  });

  it('serves CollectionShow HTML for UUID and speaking set paths', async () => {
    for (const id of [FAKE_SET_ID, FAKE_SET_SPEAKING]) {
      const res = await getHtml(`/sets/${id}`);
      assert.equal(res.status, 200, id);
      assert.match(res.body, /CollectionShow/);
      assert.match(
        res.body,
        new RegExp(`&quot;type&quot;:&quot;Collection&quot;,&quot;uuid&quot;:&quot;${FAKE_SET_ID}&quot;`)
      );
      assert.match(res.body, new RegExp(FAKE_SET_TITLE));
    }
  });

  it('307 from /entries/_redirect_speaking to the speaking entry HTML', async () => {
    const first = await getHtml('/entries/_redirect_speaking');
    assert.equal(first.status, 307);
    assert.equal(
      first.headers.location,
      `${base}/entries/${FAKE_MEDIA_ENTRY_SPEAKING}`
    );

    const followed = await getHtml('/entries/_redirect_speaking', {
      followRedirects: true,
    });
    assert.equal(followed.status, 200);
    assert.match(
      followed.body,
      new RegExp(`&quot;uuid&quot;:&quot;${FAKE_MEDIA_ENTRY_ID}&quot;`)
    );
  });

  it('serves a Cloudflare-shaped block page for resolve failure tests', async () => {
    const res = await getHtml('/entries/_cloudflare_challenge');
    assert.equal(res.status, 403);
    assert.match(String(res.headers.server || ''), /cloudflare/i);
    assert.match(res.body, /Attention Required! \| Cloudflare/);
  });
});
