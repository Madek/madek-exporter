#!/usr/bin/env node
/**
 * Standalone stub for Madek `/api` (JSON-ROA) and `/api-v2` (REST JSON).
 *
 * Usage: node tests/fake-madek-api/server.mjs
 * Env:   FAKE_MADEK_API_PORT (default 9191)
 *        FAKE_MADEK_API_TOKEN (default test-token)
 *        FAKE_MADEK_MEDIA_FILES_STATUS — HTTP status for
 *          GET /api-v2/media-entries/:id/media-files/ (default 200).
 *          Set to 500 to simulate a v2 file-list failure while /api
 *          media-file and data-stream stay 200.
 *        FAKE_MADEK_TRUNCATE_DATA_STREAM=1 — first GET of each data-stream
 *          without Range closes after FAKE_MADEK_TRUNCATE_AFTER_BYTES
 *          (default 10) while advertising the full Content-Length. A later
 *          Range request returns 206 with the remainder.
 */
import http from 'node:http';
import {
  FAKE_SET_ID,
  FAKE_SET_TITLE,
  FAKE_SET_SPEAKING,
  FAKE_MEDIA_ENTRY_ID,
  FAKE_MEDIA_ENTRY_TITLE,
  FAKE_MEDIA_ENTRY_SPEAKING,
  FAKE_MEDIA_FILE_BYTES,
  findMediaEntry,
  findMediaEntryByFileId,
  findMetaDatum,
  apiV1RootExportRelations,
  mediaEntryResource,
  metaDataCollectionForEntry,
  mediaFileResource,
  collectionResource,
  collectionMetaDataCollection,
  setMediaEntriesCollection,
  emptyChildCollections,
  vocabulariesCollection,
  vocabularyMadekCore,
  vocabularyMetaKeysCollection,
  metaKeysCollection,
  findMetaKey,
  entityShowHtml,
} from './export-fixtures.mjs';
import {
  vocabularyMadekCoreV2,
  metaKeyTitleV2,
  metaKeySubtitleV2,
  mediaEntryV2,
  metaDataRelatedForMediaEntry,
  collectionV2,
  metaDataRelatedForCollection,
  listBody,
} from './export-fixtures-v2.mjs';

const PORT = Number(
  process.env.FAKE_MADEK_API_PORT ?? process.env.FAKE_MADEK_PORT ?? 9191
);
const EXPECTED_TOKEN =
  process.env.FAKE_MADEK_API_TOKEN ?? process.env.FAKE_MADEK_TOKEN ?? 'test-token';
/** When `1`, v2 routes are absent (simulates Madek without /api-v2). */
const V2_DISABLED = process.env.FAKE_MADEK_API_V2_DISABLED === '1';
/**
 * Status for GET /api-v2/media-entries/:id/media-files/.
 * Unset or invalid stays 200 so existing export fixtures keep working.
 * /api media-file and data-stream are unaffected.
 */
function mediaFilesListStatus() {
  const raw = process.env.FAKE_MADEK_MEDIA_FILES_STATUS;
  if (raw == null || String(raw).trim() === '') return 200;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 100 || n > 599) return 200;
  return n;
}
const MEDIA_FILES_STATUS = mediaFilesListStatus();
const TRUNCATE_DATA_STREAM = process.env.FAKE_MADEK_TRUNCATE_DATA_STREAM === '1';
const BASE = `http://127.0.0.1:${PORT}`;
const LOG = '[fake-madek-api]';
const truncatedStreams = new Set();

function truncateAfterBytes(size) {
  const raw = process.env.FAKE_MADEK_TRUNCATE_AFTER_BYTES;
  const fallback = Math.min(10, Math.max(1, size - 1));
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, Math.max(1, size - 1));
}

function parseByteRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const m = String(rangeHeader).trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  const startRaw = m[1];
  const endRaw = m[2];
  if (startRaw === '' && endRaw === '') return null;
  let start;
  let end;
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? size - 1 : Number(endRaw);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (end >= size) end = size - 1;
  }
  if (start < 0 || start >= size || start > end) return { unsatisfiable: true };
  return { start, end };
}

function sendDataStream(req, res, bytes, truncateKey) {
  const total = bytes.length;
  const parsed = parseByteRange(req.headers.range, total);
  if (parsed?.unsatisfiable) {
    res.writeHead(416, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Range': `bytes */${total}`,
      'Accept-Ranges': 'bytes',
    });
    res.end();
    return;
  }
  if (parsed) {
    const slice = bytes.subarray(parsed.start, parsed.end + 1);
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': slice.length,
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
      'Accept-Ranges': 'bytes',
    });
    res.end(slice);
    return;
  }
  if (TRUNCATE_DATA_STREAM && truncateKey && !truncatedStreams.has(truncateKey)) {
    truncatedStreams.add(truncateKey);
    const after = truncateAfterBytes(total);
    const prefix = bytes.subarray(0, after);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
    });
    res.write(prefix, () => {
      req.socket.destroy();
    });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
  });
  res.end(bytes);
}

const CT_JSON_ROA = 'application/json-roa+json; charset=utf-8';
const CT_JSON = 'application/json; charset=utf-8';

const FAKE_USER = {
  login: 'fake-user',
  email: 'fake-user@example.test',
  // Account password: valid for the web UI only, rejected by /api Basic auth.
  password: 'fake-password',
};
const FAKE_API_CLIENT = {
  login: 'fake-api-client',
  password: 'fake-api-client-password',
};

function userAuthInfo(method) {
  return {
    type: 'User',
    id: '00000000-0000-4000-8000-000000000001',
    login: FAKE_USER.login,
    email_address: FAKE_USER.email,
    created_at: '2020-01-01T00:00:00Z',
    'authentication-method': method,
  };
}

function apiClientAuthInfo() {
  return {
    type: 'ApiClient',
    id: '00000000-0000-4000-8000-000000000002',
    login: FAKE_API_CLIENT.login,
    created_at: '2020-01-01T00:00:00Z',
    'authentication-method': 'password',
  };
}

function authInfoFields() {
  return userAuthInfo('token');
}

function roaEnvelope(relations, data = {}) {
  return {
    ...data,
    '_json-roa': {
      version: '1.0.0',
      name: relations.name ?? 'Resource',
      relations: relations.relations ?? relations,
    },
  };
}

function apiV1Root() {
  return roaEnvelope({
    name: 'Root',
    relations: apiV1RootExportRelations(BASE),
  });
}

function apiV1AuthInfo(identity) {
  return roaEnvelope(
    {
      name: 'Root',
      relations: {
        root: { name: 'Root', href: `${BASE}/api/` },
      },
    },
    identity
  );
}

function notFoundForBasic(loginOrEmail) {
  return `Neither User nor ApiClient exists for {:login-or-email-address "${loginOrEmail}"}`;
}

/**
 * v1 auth, mirroring Madek /api:
 * - `token <secret>`
 * - Basic <user login|email>:<api-token>
 * - Basic <api-client login>:<api-client password>
 * A user's account password is not accepted over Basic.
 * @returns {{ok: true, identity: object} | {ok: false, message: string}}
 */
function authenticateV1(req) {
  const h = req.headers.authorization;
  if (!h) return { ok: false, message: 'Authentication failed' };
  if (h.startsWith('token ')) {
    return h === `token ${EXPECTED_TOKEN}`
      ? { ok: true, identity: userAuthInfo('token') }
      : { ok: false, message: 'Authentication failed' };
  }
  if (h.startsWith('Basic ')) {
    const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const username = sep < 0 ? decoded : decoded.slice(0, sep);
    const password = sep < 0 ? '' : decoded.slice(sep + 1);
    const isUser = username === FAKE_USER.login || username === FAKE_USER.email;
    if (isUser && password === EXPECTED_TOKEN) {
      return { ok: true, identity: userAuthInfo('token') };
    }
    if (username === FAKE_API_CLIENT.login && password === FAKE_API_CLIENT.password) {
      return { ok: true, identity: apiClientAuthInfo() };
    }
    return { ok: false, message: notFoundForBasic(username) };
  }
  return { ok: false, message: 'Authentication failed' };
}

/** v2: token only (matches real api-v2; Basic is rejected) */
function authorizedV2(req) {
  const h = req.headers.authorization;
  return h === `token ${EXPECTED_TOKEN}`;
}

function sendJson(res, status, body, contentType = CT_JSON) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function notFound(res, path) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`not found: ${path}`);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const payload = String(html);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Web UI paths used by speaking-URL → UUID resolution (HTML grep).
 * Public (no auth) like real Madek show pages when visible.
 */
function handleEntityHtml(req, res, path) {
  if (req.method !== 'GET') return false;

  // Force Cloudflare-shaped failure for JVM/node resolve tests.
  if (path === '/entries/_cloudflare_challenge') {
    sendHtml(
      res,
      403,
      '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Just a moment…</body></html>',
      { Server: 'cloudflare' }
    );
    return true;
  }

  // Same-host 307 so resolve-url re-GETs with auth headers preserved.
  if (path === '/entries/_redirect_speaking') {
    res.writeHead(307, {
      Location: `${BASE}/entries/${FAKE_MEDIA_ENTRY_SPEAKING}`,
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.end('<html><body>Temporary Redirect</body></html>');
    return true;
  }

  const entryMatch = path.match(/^\/entries\/([^/]+)$/);
  if (entryMatch) {
    const id = entryMatch[1];
    const entry =
      id === FAKE_MEDIA_ENTRY_SPEAKING
        ? findMediaEntry(FAKE_MEDIA_ENTRY_ID)
        : findMediaEntry(id);
    if (!entry) {
      notFound(res, path);
      return true;
    }
    sendHtml(
      res,
      200,
      entityShowHtml('MediaEntry', entry.id, 'entries', entry.title, BASE)
    );
    return true;
  }

  const setMatch = path.match(/^\/sets\/([^/]+)$/);
  if (setMatch) {
    const id = setMatch[1];
    if (id !== FAKE_SET_ID && id !== FAKE_SET_SPEAKING) {
      notFound(res, path);
      return true;
    }
    sendHtml(
      res,
      200,
      entityShowHtml('Collection', FAKE_SET_ID, 'sets', FAKE_SET_TITLE, BASE)
    );
    return true;
  }

  return false;
}

function handleApiV1(req, res, path) {
  if (req.method === 'GET' && (path === '/api' || path === '/api/')) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
    } else {
      sendJson(res, 200, apiV1Root(), CT_JSON_ROA);
    }
    return true;
  }

  if (req.method === 'GET' && path === '/api/auth-info') {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
    } else {
      sendJson(res, 200, apiV1AuthInfo(auth.identity), CT_JSON_ROA);
    }
    return true;
  }

  if (req.method === 'GET' && (path === '/api/media-entries' || path === '/api/media-entries/')) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const collectionId = new URL(req.url ?? '/', BASE).searchParams.get('collection_id');
    if (collectionId === FAKE_SET_ID) {
      sendJson(res, 200, setMediaEntriesCollection(BASE), CT_JSON_ROA);
      return true;
    }
    sendJson(res, 404, { message: 'Media entries not found' }, CT_JSON_ROA);
    return true;
  }

  // UUID or speaking/custom slug (Madek find_by_id_or_custom_url_id).
  const entryMatch = path.match(
    /^\/api\/media-entries\/([^/]+)(?:\/(meta-data|media-file))?\/?$/
  );
  if (req.method === 'GET' && entryMatch) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const idOrSlug = entryMatch[1];
    const sub = entryMatch[2] ?? '';
    const entry =
      idOrSlug === FAKE_MEDIA_ENTRY_SPEAKING
        ? findMediaEntry(FAKE_MEDIA_ENTRY_ID)
        : findMediaEntry(idOrSlug);
    if (!entry) {
      sendJson(res, 404, { message: 'Media entry not found' }, CT_JSON_ROA);
      return true;
    }
    if (sub === 'meta-data') {
      const metaKeys = new URL(req.url ?? '/', BASE).searchParams.get('meta_keys');
      sendJson(res, 200, metaDataCollectionForEntry(BASE, entry, metaKeys), CT_JSON_ROA);
      return true;
    }
    if (sub === 'media-file') {
      sendJson(res, 200, mediaFileResource(BASE, entry), CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, mediaEntryResource(BASE, entry), CT_JSON_ROA);
    return true;
  }

  const collectionMatch = path.match(
    /^\/api\/collections\/([^/]+)(?:\/(meta-data|collections))?\/?$/
  );
  if (req.method === 'GET' && collectionMatch) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const idOrSlug = collectionMatch[1];
    const sub = collectionMatch[2] ?? '';
    if (idOrSlug !== FAKE_SET_ID && idOrSlug !== FAKE_SET_SPEAKING) {
      sendJson(res, 404, { message: 'Collection not found' }, CT_JSON_ROA);
      return true;
    }
    if (sub === 'meta-data') {
      const metaKeys = new URL(req.url ?? '/', BASE).searchParams.get('meta_keys');
      sendJson(res, 200, collectionMetaDataCollection(BASE, metaKeys), CT_JSON_ROA);
      return true;
    }
    if (sub === 'collections') {
      sendJson(res, 200, emptyChildCollections(BASE), CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, collectionResource(BASE), CT_JSON_ROA);
    return true;
  }

  const metaDatumMatch = path.match(/^\/api\/meta-data\/([0-9a-f-]{36})\/?$/);
  if (req.method === 'GET' && metaDatumMatch) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const meta = findMetaDatum(metaDatumMatch[1]);
    if (!meta) {
      sendJson(res, 404, { message: 'Meta datum not found' }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, meta, CT_JSON_ROA);
    return true;
  }

  if (req.method === 'GET' && (path === '/api/vocabularies' || path === '/api/vocabularies/')) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, vocabulariesCollection(BASE), CT_JSON_ROA);
    return true;
  }

  if (req.method === 'GET' && path === '/api/vocabularies/madek_core/') {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, vocabularyMadekCore(BASE), CT_JSON_ROA);
    return true;
  }

  if (req.method === 'GET' && path === '/api/vocabularies/madek_core/meta-keys/') {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, vocabularyMetaKeysCollection(BASE), CT_JSON_ROA);
    return true;
  }

  if (req.method === 'GET' && (path === '/api/meta-keys' || path === '/api/meta-keys/')) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, metaKeysCollection(BASE), CT_JSON_ROA);
    return true;
  }

  const metaKeyMatch = path.match(/^\/api\/meta-keys\/([^/]+)\/$/);
  if (req.method === 'GET' && metaKeyMatch) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const metaKey = findMetaKey(decodeURIComponent(metaKeyMatch[1]));
    if (!metaKey) {
      sendJson(res, 404, { message: 'Meta-key not found' }, CT_JSON_ROA);
      return true;
    }
    sendJson(res, 200, metaKey, CT_JSON_ROA);
    return true;
  }

  const streamMatch = path.match(/^\/api\/media-files\/([0-9a-f-]{36})\/data-stream\/?$/);
  if (req.method === 'GET' && streamMatch) {
    const auth = authenticateV1(req);
    if (!auth.ok) {
      sendJson(res, 401, { message: auth.message }, CT_JSON_ROA);
      return true;
    }
    const entry = findMediaEntryByFileId(streamMatch[1]);
    if (!entry) {
      sendJson(res, 404, { message: 'Media file not found' }, CT_JSON_ROA);
      return true;
    }
    sendDataStream(req, res, FAKE_MEDIA_FILE_BYTES, `api:${streamMatch[1]}`);
    return true;
  }

  return false;
}

function isV2ListPath(path, resource) {
  const prefix = `/api-v2/${resource}`;
  return path === `${prefix}/` || path === prefix || path.startsWith(`${prefix}/`);
}

function handleApiV2(req, res, path) {
  if (V2_DISABLED) return false;
  // Trailing slash is required on real Madek; accept both.
  if (
    req.method === 'GET' &&
    (path === '/api-v2/auth-info' || path === '/api-v2/auth-info/')
  ) {
    if (!authorizedV2(req)) {
      sendJson(res, 401, { message: 'Not authorized' });
    } else {
      sendJson(res, 200, authInfoFields());
    }
    return true;
  }

  if (req.method === 'GET' && path === '/api-v2/api-docs/openapi.json') {
    sendJson(res, 200, {
      openapi: '3.0.3',
      info: { title: 'Fake Madek API v2', version: '0.0.0' },
      paths: {
        '/auth-info/': {
          get: { summary: 'Authentication info (stub)' },
        },
      },
    });
    return true;
  }

  if (!authorizedV2(req)) {
    if (
      req.method === 'GET' &&
      path.startsWith('/api-v2/') &&
      path !== '/api-v2/auth-info' &&
      path !== '/api-v2/auth-info/'
    ) {
      sendJson(res, 401, { message: 'Not authorized' });
      return true;
    }
  }

  if (req.method === 'GET' && isV2ListPath(path, 'vocabularies')) {
    sendJson(res, 200, listBody('vocabularies', [vocabularyMadekCoreV2()], req));
    return true;
  }

  if (req.method === 'GET' && isV2ListPath(path, 'meta-keys')) {
    sendJson(res, 200, listBody('meta-keys', [metaKeyTitleV2(), metaKeySubtitleV2()], req));
    return true;
  }

  // Speaking/custom URL → entity id (api-v2 custom_urls show).
  const customUrlMatch = path.match(/^\/api-v2\/custom_urls\/([^/]+)\/?$/);
  if (req.method === 'GET' && customUrlMatch) {
    const slug = customUrlMatch[1];
    if (slug === FAKE_MEDIA_ENTRY_SPEAKING) {
      sendJson(res, 200, {
        id: slug,
        is_primary: true,
        media_entry_id: FAKE_MEDIA_ENTRY_ID,
        collection_id: null,
      });
    } else if (slug === FAKE_SET_SPEAKING) {
      sendJson(res, 200, {
        id: slug,
        is_primary: true,
        media_entry_id: null,
        collection_id: FAKE_SET_ID,
      });
    } else {
      sendJson(res, 404, { message: `No such custom_url for id: ${slug}` });
    }
    return true;
  }

  const meMatch = path.match(/^\/api-v2\/media-entries\/([^/]+)\/?$/);
  if (req.method === 'GET' && meMatch) {
    const idOrSlug = meMatch[1];
    const entry =
      idOrSlug === FAKE_MEDIA_ENTRY_SPEAKING
        ? findMediaEntry(FAKE_MEDIA_ENTRY_ID)
        : findMediaEntry(idOrSlug);
    if (!entry) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, mediaEntryV2(entry));
    }
    return true;
  }

  const meRelatedMatch = path.match(/^\/api-v2\/media-entries\/([^/]+)\/meta-data-related\/?$/);
  if (req.method === 'GET' && meRelatedMatch) {
    const entry = findMediaEntry(meRelatedMatch[1]);
    if (!entry) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, metaDataRelatedForMediaEntry(entry));
    }
    return true;
  }

  // Minimal media-file + stream stubs for local api-repro / download smoke.
  const meFilesMatch = path.match(
    /^\/api-v2\/media-entries\/([0-9a-f-]{36})\/media-files\/?$/
  );
  if (req.method === 'GET' && meFilesMatch) {
    if (MEDIA_FILES_STATUS !== 200) {
      sendJson(res, MEDIA_FILES_STATUS, {
        message: 'media-files list failed',
        status: MEDIA_FILES_STATUS,
      });
      return true;
    }
    const entry = findMediaEntry(meFilesMatch[1]);
    if (!entry) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, {
        media_files: [
          {
            id: entry.mediaFileId,
            filename: entry.filename,
            media_entry_id: entry.id,
          },
        ],
      });
    }
    return true;
  }

  const v2StreamMatch = path.match(
    /^\/api-v2\/media-files\/([0-9a-f-]{36})\/data-stream\/?$/
  );
  if (req.method === 'GET' && v2StreamMatch) {
    const entry = findMediaEntryByFileId(v2StreamMatch[1]);
    if (!entry) {
      sendJson(res, 404, { message: 'Media file not found' });
    } else {
      sendDataStream(req, res, FAKE_MEDIA_FILE_BYTES, `api-v2:${v2StreamMatch[1]}`);
    }
    return true;
  }

  const meMetaMatch = path.match(/^\/api-v2\/media-entries\/([^/]+)\/meta-data\/?$/);
  if (req.method === 'GET' && meMetaMatch) {
    const entry = findMediaEntry(meMetaMatch[1]);
    if (!entry) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, {
        meta_data: metaDataRelatedForMediaEntry(entry).map((row) => row.meta_data),
      });
    }
    return true;
  }

  const colMatch = path.match(/^\/api-v2\/collections\/([^/]+)\/?$/);
  if (req.method === 'GET' && colMatch) {
    if (colMatch[1] !== FAKE_SET_ID) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, collectionV2());
    }
    return true;
  }

  const colRelatedMatch = path.match(
    /^\/api-v2\/collections\/([^/]+)\/meta-data-related\/?$/
  );
  if (req.method === 'GET' && colRelatedMatch) {
    if (colRelatedMatch[1] !== FAKE_SET_ID) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, metaDataRelatedForCollection());
    }
    return true;
  }

  const colMetaMatch = path.match(/^\/api-v2\/collections\/([^/]+)\/meta-data\/?$/);
  if (req.method === 'GET' && colMetaMatch) {
    if (colMetaMatch[1] !== FAKE_SET_ID) {
      sendJson(res, 404, { message: 'Not found' });
    } else {
      sendJson(res, 200, {
        meta_data: metaDataRelatedForCollection().map((row) => row.meta_data),
      });
    }
    return true;
  }

  if (req.method === 'GET' && path.startsWith('/api-v2/')) {
    sendJson(res, 404, { message: `Unknown api-v2 route: ${path}` });
    return true;
  }

  return false;
}

/** Playwright / dev: refuse reuse of an old stub missing v2 export routes. */
function handleExportStubsReady(req, res, path) {
  if (req.method !== 'GET' || path !== '/api-v2/_export-stubs-ready') {
    return false;
  }
  if (V2_DISABLED) {
    sendJson(res, 503, { ready: false, reason: 'FAKE_MADEK_API_V2_DISABLED=1' });
  } else {
    sendJson(res, 200, {
      ready: true,
      stubs: ['vocabularies', 'meta-keys', 'media-entries'],
    });
  }
  return true;
}

/** In-memory access log for JVM/fake-server tests (not part of Madek). */
const recordedRequests = [];

function recordRequest(method, path, range) {
  if (path === '/_test/requests' || path.startsWith('/_test/')) return;
  recordedRequests.push({ method, path, range: range || null });
}

function handleTestRequests(req, res, path) {
  if (path !== '/_test/requests') return false;
  if (req.method === 'GET') {
    sendJson(res, 200, { requests: recordedRequests.slice() });
    return true;
  }
  if (req.method === 'DELETE') {
    recordedRequests.length = 0;
    sendJson(res, 200, { cleared: true });
    return true;
  }
  return false;
}

const server = http.createServer((req, res) => {
  const path = req.url?.split('?')[0] ?? '';
  console.log(`${LOG} ${req.method} ${path}`);
  recordRequest(req.method, path, req.headers.range);

  if (handleTestRequests(req, res, path)) return;
  if (handleExportStubsReady(req, res, path)) return;
  if (handleEntityHtml(req, res, path)) return;
  if (handleApiV1(req, res, path)) return;
  if (handleApiV2(req, res, path)) return;

  notFound(res, path);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`${LOG} listening on ${BASE}`);
  console.log(
    `${LOG} v1 /api/ + /api/auth-info — token, Basic <login|email>:<token>, ` +
      `Basic ${FAKE_API_CLIENT.login}:<api-client password>`
  );
  if (V2_DISABLED) {
    console.log(`${LOG} v2 disabled (FAKE_MADEK_API_V2_DISABLED=1)`);
  } else {
    console.log(`${LOG} v2 /api-v2/auth-info/ — token only (${EXPECTED_TOKEN})`);
    console.log(
      `${LOG} v2 export stubs: /api-v2/vocabularies/, /api-v2/meta-keys/, /api-v2/media-entries/{id}/…`
    );
    if (MEDIA_FILES_STATUS !== 200) {
      console.log(
        `${LOG} GET /api-v2/media-entries/:id/media-files/ → HTTP ${MEDIA_FILES_STATUS} (FAKE_MADEK_MEDIA_FILES_STATUS)`
      );
    }
  }
  if (TRUNCATE_DATA_STREAM) {
    console.log(
      `${LOG} data-stream first GET truncates, then Range → 206 (FAKE_MADEK_TRUNCATE_DATA_STREAM=1)`
    );
  }
  console.log(
    `${LOG} HTML resolve stubs: /entries/{uuid|${FAKE_MEDIA_ENTRY_SPEAKING}}, ` +
      `/sets/{uuid|${FAKE_SET_SPEAKING}}, /entries/_redirect_speaking, /entries/_cloudflare_challenge`
  );
});
