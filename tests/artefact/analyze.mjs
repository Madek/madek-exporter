#!/usr/bin/env node
/**
 * Analyze a live artefact run captured by ./bin/test-artefact-run.
 *
 * Usage:
 *   ./bin/test-artefact-analyze [run-dir]
 *   node tests/artefact/analyze.mjs [run-dir]
 *
 * If run-dir is omitted, the latest directory under tmp/artefact-tests/ is
 * selected by modification time. Lexicographic directory name is the tie-break.
 *
 * Never prints credentials. Does not talk to a live Madek host.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNS_ROOT = path.join(ROOT, 'tmp', 'artefact-tests');

const KEY_ALIASES = {
  status: ['status', ':status', 'statusCode', 'status_code'],
  body: ['body', ':body'],
  availability: ['availability', ':availability'],
  apiStatus: ['api-status', ':api-status', 'apiStatus', 'api_status'],
  entries: ['entries', ':entries'],
  download: ['download', ':download'],
  ok: ['ok', ':ok'],
  equal: ['equal?', ':equal?', 'equal', 'equal_'],
  errors: ['errors', ':errors'],
  kind: ['kind', ':kind'],
  url: ['url', ':url', 'uri', ':uri'],
  method: ['method', ':method'],
  ms: ['ms', ':ms'],
  at: ['at', ':at'],
  headers: ['headers', ':headers'],
  title: ['title', ':title'],
  entity: ['entity', ':entity'],
  items: ['items', ':items'],
  counts: ['counts', ':counts'],
  speakingUrl: ['speaking-url', ':speaking-url', 'speakingUrl', 'speaking_url'],
  finished: [
    'download-finished',
    ':download-finished',
    'download_finished',
    'downloadFinished',
  ],
  cancelled: [
    'download-cancelled',
    ':download-cancelled',
    'download_cancelled',
    'downloadCancelled',
  ],
  downloadError: ['download-error', ':download-error', 'download_error', 'downloadError'],
};

function usage(exitCode = 0) {
  const text = `Usage: ./bin/test-artefact-analyze [run-dir]

Analyze a captured run under tmp/artefact-tests/.
If run-dir is omitted, the latest directory is chosen by mtime
(lexicographic name as tie-break).
`;
  if (exitCode === 0) process.stdout.write(text);
  else process.stderr.write(text);
  process.exit(exitCode);
}

function die(message) {
  console.error(`analyze: ${message}`);
  process.exit(1);
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function getField(obj, names) {
  if (obj == null || typeof obj !== 'object') return undefined;
  for (const name of names) {
    if (hasOwn(obj, name)) return obj[name];
  }
  return undefined;
}

function normalizeToken(value) {
  if (value == null) return '';
  return String(value).trim().replace(/^:+/, '').toLowerCase();
}

function isTruthyFlag(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  const token = normalizeToken(value);
  return token === 'true' || token === '1' || token === 'yes';
}

function parseHttpStatus(value) {
  if (value == null || value === '') return { kind: 'missing' };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { kind: 'code', code: value };
  }
  const raw = String(value).trim();
  if (!raw) return { kind: 'missing' };
  if (normalizeToken(raw) === 'err') return { kind: 'err', raw };
  if (/^\d+$/.test(raw)) return { kind: 'code', code: Number(raw) };
  return { kind: 'other', raw };
}

function is2xx(status) {
  const parsed = parseHttpStatus(status);
  return parsed.kind === 'code' && parsed.code >= 200 && parsed.code < 300;
}

function madekStatusFailed(status) {
  const parsed = parseHttpStatus(status);
  if (parsed.kind === 'missing' || parsed.kind === 'err') return true;
  if (parsed.kind === 'code') return parsed.code >= 400;
  return true;
}

function looksLikeHttpWrapper(snapshot) {
  if (snapshot == null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return false;
  }
  const hasStatus = KEY_ALIASES.status.some((k) => hasOwn(snapshot, k));
  const hasBody = KEY_ALIASES.body.some((k) => hasOwn(snapshot, k));
  return hasStatus || hasBody;
}

function unwrapHttp(snapshot) {
  if (!looksLikeHttpWrapper(snapshot)) {
    return { wrapped: false, status: undefined, body: snapshot };
  }
  const status = getField(snapshot, KEY_ALIASES.status);
  const body = getField(snapshot, KEY_ALIASES.body);
  return {
    wrapped: true,
    status,
    body: body !== undefined ? body : snapshot,
  };
}

function availabilityOf(connectBody) {
  if (connectBody == null || typeof connectBody !== 'object') return undefined;
  const direct = getField(connectBody, KEY_ALIASES.availability);
  if (direct != null && direct !== '') return direct;
  const apiStatus = getField(connectBody, KEY_ALIASES.apiStatus);
  if (apiStatus && typeof apiStatus === 'object') {
    return getField(apiStatus, KEY_ALIASES.availability);
  }
  return undefined;
}

function normalizeApiMode(value) {
  const token = normalizeToken(value).replace(/_/g, '-');
  if (!token || token === 'both') return 'both';
  if (token === 'api' || token === 'api-v1' || token === 'v1') return 'api';
  if (token === 'api-v2' || token === 'v2') return 'api-v2';
  return 'both';
}

/** Connect availability must match the selected export mode (or be `both`). */
function availabilityAllows(availability, apiMode) {
  const mode = normalizeApiMode(apiMode);
  const avail = normalizeToken(availability);
  if (mode === 'both') return avail === 'both';
  if (mode === 'api') return avail === 'both' || avail === 'api';
  if (mode === 'api-v2') return avail === 'both' || avail === 'api-v2';
  return false;
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${filePath}: ${err.message}`);
  }
}

function resolveRunDir(arg) {
  if (arg) {
    const dir = path.isAbsolute(arg) ? arg : path.resolve(process.cwd(), arg);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      die(`run directory not found: ${arg}`);
    }
    return dir;
  }

  if (!fs.existsSync(RUNS_ROOT) || !fs.statSync(RUNS_ROOT).isDirectory()) {
    die(`no artefact test runs found under ${path.relative(ROOT, RUNS_ROOT) || RUNS_ROOT}`);
  }

  const dirs = fs
    .readdirSync(RUNS_ROOT, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => {
      const full = path.join(RUNS_ROOT, ent.name);
      return { name: ent.name, full, mtimeMs: fs.statSync(full).mtimeMs };
    });

  if (dirs.length === 0) {
    die(`no artefact test runs found under ${path.relative(ROOT, RUNS_ROOT) || RUNS_ROOT}`);
  }

  dirs.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });
  return dirs[dirs.length - 1].full;
}

function listRouteDirs(runDir) {
  const routesDir = path.join(runDir, 'routes');
  if (!fs.existsSync(routesDir) || !fs.statSync(routesDir).isDirectory()) {
    return [];
  }
  return fs
    .readdirSync(routesDir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name)
    .sort()
    .map((name) => ({ name, dir: path.join(routesDir, name) }));
}

function pathOfUrl(url) {
  const raw = String(url || '');
  try {
    return new URL(raw, 'http://local.invalid').pathname || raw.split('?')[0];
  } catch {
    return raw.split('?')[0];
  }
}

function apiFamily(url) {
  const pathname = pathOfUrl(url);
  if (/(^|\/)api-v2(\/|$)/.test(pathname)) return 'v2';
  if (/(^|\/)api(\/|$)/.test(pathname)) return 'v1';
  return null;
}

function looksLikeMadekUrl(url) {
  return apiFamily(url) != null;
}

function isMadekEntry(entry) {
  if (entry == null || typeof entry !== 'object') return false;
  const kind = getField(entry, KEY_ALIASES.kind);
  if (kind != null && kind !== '') {
    return normalizeToken(kind) === 'madek';
  }
  return looksLikeMadekUrl(getField(entry, KEY_ALIASES.url));
}

function performanceEntries(snapshot) {
  if (Array.isArray(snapshot)) return snapshot;
  if (snapshot && typeof snapshot === 'object') {
    const entries = getField(snapshot, KEY_ALIASES.entries);
    if (Array.isArray(entries)) return entries;
  }
  return null;
}

function downloadState(snapshot) {
  if (snapshot == null || typeof snapshot !== 'object') return {};
  const nested = getField(snapshot, KEY_ALIASES.download);
  if (nested && typeof nested === 'object') return nested;
  return snapshot;
}

function errorsPresent(download) {
  const errors = getField(download, KEY_ALIASES.errors);
  if (errors == null || errors === false) {
    const downloadError = getField(download, KEY_ALIASES.downloadError);
    return downloadError != null && downloadError !== '' && downloadError !== false;
  }
  if (typeof errors === 'string') return errors.trim() !== '';
  if (Array.isArray(errors)) return errors.length > 0;
  if (typeof errors === 'object') {
    const downloadError = getField(errors, KEY_ALIASES.downloadError);
    if (downloadError != null && downloadError !== '' && downloadError !== false) {
      return true;
    }
    return Object.keys(errors).length > 0;
  }
  return Boolean(errors);
}

function compareOkFlag(body) {
  if (body == null || typeof body !== 'object') return undefined;
  return getField(body, KEY_ALIASES.ok);
}

function compareEqualFlag(body) {
  if (body == null || typeof body !== 'object') return undefined;
  return getField(body, KEY_ALIASES.equal);
}

function pick(obj, names) {
  return getField(obj, names);
}

function clip(text, max = 88) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

function formatDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function parseIsoMs(value) {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function elapsedLabel(start, end) {
  const a = parseIsoMs(start);
  const b = parseIsoMs(end);
  if (a == null || b == null || b < a) return null;
  return formatDurationMs(b - a);
}

function relPath(absPath) {
  if (!absPath) return null;
  const rel = path.relative(ROOT, absPath);
  return rel && !rel.startsWith('..') ? rel : absPath;
}

function displayUrl(url, madekUrl) {
  const raw = String(url || '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (madekUrl) {
      const base = new URL(madekUrl);
      if (parsed.origin === base.origin) {
        return `${parsed.pathname}${parsed.search}`;
      }
    }
    return raw;
  } catch {
    return raw;
  }
}

function readOptionalJson(filePath) {
  if (!fs.existsSync(filePath)) return undefined;
  return readJson(filePath);
}

function statusLabel(status) {
  const parsed = parseHttpStatus(status);
  if (parsed.kind === 'code') return String(parsed.code);
  if (parsed.kind === 'err') return 'ERR';
  if (parsed.kind === 'missing') return 'missing';
  return parsed.raw || String(status ?? 'missing');
}

function entityInfo(stateSnap) {
  if (stateSnap == null) return {};
  const download = downloadState(stateSnap);
  const entity = pick(download, KEY_ALIASES.entity);
  const items = pick(download, KEY_ALIASES.items);
  const info = {};
  if (entity && typeof entity === 'object') {
    info.title = pick(entity, KEY_ALIASES.title) || null;
    info.type = pick(entity, ['type', ':type']) || null;
    info.url = pick(entity, KEY_ALIASES.url) || null;
    info.speakingUrl = pick(entity, KEY_ALIASES.speakingUrl) || null;
  }
  if (items && typeof items === 'object') {
    info.itemCount = Array.isArray(items) ? items.length : Object.keys(items).length;
  }
  info.finished = isTruthyFlag(pick(download, KEY_ALIASES.finished));
  info.recursive = pick(download, ['recursive', ':recursive']);
  info.skipMediaFiles = pick(download, ['skip_media_files', ':skip_media_files', 'skip-media-files']);
  info.prefix = pick(download, ['prefix_meta_key', ':prefix_meta_key', 'prefix-meta-key']);
  return info;
}

function optionLabel(options, entity) {
  const recursive =
    options && options.recursive != null
      ? Boolean(options.recursive)
      : entity.recursive;
  const mediaFiles =
    options && options.mediaFiles != null
      ? Boolean(options.mediaFiles)
      : options && options.skipMediaFiles != null
        ? !options.skipMediaFiles
        : entity.skipMediaFiles == null
          ? null
          : !entity.skipMediaFiles;
  const prefix =
    options && Object.prototype.hasOwnProperty.call(options, 'prefix')
      ? options.prefix
      : entity.prefix;
  const bits = [];
  if (recursive != null) bits.push(`recursive=${Boolean(recursive)}`);
  if (mediaFiles != null) bits.push(`media-files=${Boolean(mediaFiles)}`);
  bits.push(`prefix=${prefix ? prefix : 'none'}`);
  return bits.join('  ');
}

function compareCounts(compareSnap) {
  if (compareSnap === undefined) return null;
  const { body } = unwrapHttp(compareSnap);
  const counts = body && typeof body === 'object' ? pick(body, KEY_ALIASES.counts) : null;
  if (!counts || typeof counts !== 'object') return null;
  return {
    api: pick(counts, ['api', ':api']),
    apiV2: pick(counts, ['api-v2', ':api-v2', 'api_v2']),
    common: pick(counts, ['common', ':common']),
    onlyApi: pick(counts, ['only-in-api', ':only-in-api']),
    onlyApiV2: pick(counts, ['only-in-api-v2', ':only-in-api-v2']),
    keyMismatch: pick(counts, ['key-mismatch', ':key-mismatch']),
  };
}

function performanceWindow(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return { start: null, end: null };
  let start = null;
  let end = null;
  for (const entry of entries) {
    const at = pick(entry, KEY_ALIASES.at);
    if (!at) continue;
    // `at` is completion time; subtract duration so the window includes the
    // first request's full ms (e.g. 5s then 1s → ~6s, not ~1s).
    const atMs = parseIsoMs(at);
    const ms = Number(pick(entry, KEY_ALIASES.ms));
    const startCandidate =
      atMs != null && Number.isFinite(ms) && ms >= 0
        ? new Date(atMs - ms).toISOString()
        : at;
    if (start == null || String(startCandidate) < String(start)) start = startCandidate;
    if (end == null || String(at) > String(end)) end = at;
  }
  return { start, end };
}

function failedMadekEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const failed = [];
  for (const entry of entries) {
    if (!isMadekEntry(entry)) continue;
    const status = pick(entry, KEY_ALIASES.status);
    if (!madekStatusFailed(status)) continue;
    const headers = pick(entry, KEY_ALIASES.headers);
    failed.push({
      method: pick(entry, KEY_ALIASES.method) || 'GET',
      status,
      url: pick(entry, KEY_ALIASES.url) || '',
      ms: pick(entry, KEY_ALIASES.ms),
      server: headers && typeof headers === 'object' ? pick(headers, ['server', ':server']) : null,
      error: null,
    });
  }
  return failed;
}

function digitCount(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
}

function headerContentLength(headers) {
  if (!headers || typeof headers !== 'object') return null;
  return digitCount(pick(headers, ['content-length', 'Content-Length', ':content-length']));
}

function downloadErrorText(stateSnap) {
  if (stateSnap == null) return null;
  const download = downloadState(stateSnap);
  const errors = pick(download, KEY_ALIASES.errors);
  const fromErrors =
    errors && typeof errors === 'object' ? pick(errors, KEY_ALIASES.downloadError) : null;
  const text = fromErrors || pick(download, KEY_ALIASES.downloadError);
  return text ? String(text) : null;
}

function parseExpectedReceived(text) {
  const match = String(text || '').match(
    /expected:\s*([0-9'’.\s]+);\s*received:\s*([0-9'’.\s]+)/i
  );
  if (!match) return null;
  const expected = digitCount(match[1]);
  const received = digitCount(match[2]);
  if (expected == null || received == null) return null;
  return { expected, received };
}

function unfinishedMediaFileIds(stateSnap) {
  if (stateSnap == null) return [];
  const items = pick(downloadState(stateSnap), KEY_ALIASES.items);
  if (!items || typeof items !== 'object') return [];
  const ids = [];
  const list = Array.isArray(items) ? items : Object.values(items);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const state = String(pick(item, ['state', ':state']) || '').toLowerCase();
    if (state === 'passed' || state === 'done') continue;
    const files = pick(item, ['media-files', ':media-files', 'media_files']);
    if (!files || typeof files !== 'object') continue;
    const keys = Array.isArray(files)
      ? files.map((file) => (file && typeof file === 'object' ? pick(file, ['id', ':id']) : file))
      : Object.keys(files);
    for (const id of keys) {
      if (id) ids.push(String(id));
    }
  }
  return ids;
}

function failedRequestFromEntry(entry, error) {
  const headers = pick(entry, KEY_ALIASES.headers);
  return {
    method: pick(entry, KEY_ALIASES.method) || 'GET',
    status: error ? 'ERR' : pick(entry, KEY_ALIASES.status),
    url: pick(entry, KEY_ALIASES.url) || '',
    ms: pick(entry, KEY_ALIASES.ms),
    server: headers && typeof headers === 'object' ? pick(headers, ['server', ':server']) : null,
    error: error || null,
  };
}

function isLocalExportFailure(errorText) {
  const text = String(errorText || '');
  return /Permission denied|FileNotFoundException|No space left|ENOSPC|EACCES|EROFS|disk full|Read-only file system/i.test(
    text
  );
}

function isTransferBodyError(errorText) {
  if (!errorText) return false;
  if (isLocalExportFailure(errorText)) return false;
  if (parseExpectedReceived(errorText)) return true;
  return /content-length|truncated|data-stream|resume retries|SocketTimeout|Connection reset|Incomplete/i.test(
    String(errorText)
  );
}

function unfinishedApiLabels(stateSnap) {
  if (stateSnap == null) return [];
  const items = pick(downloadState(stateSnap), KEY_ALIASES.items);
  if (!items || typeof items !== 'object' || Array.isArray(items)) return [];
  const labels = new Set();
  for (const key of Object.keys(items)) {
    const m = String(key).match(/^(api-v2|api)(?=:)/);
    if (m) labels.add(m[1] === 'api-v2' ? 'v2' : 'v1');
  }
  return [...labels];
}

function failedDownloadBodyEntries(entries, stateSnap) {
  const errorText = downloadErrorText(stateSnap);
  if (!errorText) return [];
  // Local filesystem/export failures stay as download-error in state analysis;
  // do not rewrite successful HTTP stream rows to ERR.
  if (!isTransferBodyError(errorText)) {
    return [];
  }
  const sizes = parseExpectedReceived(errorText);
  const fileIds = unfinishedMediaFileIds(stateSnap);
  const apiLabels = unfinishedApiLabels(stateSnap);
  const streams = [];
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!isMadekEntry(entry)) continue;
      const url = String(pick(entry, KEY_ALIASES.url) || '');
      if (!/\/data-stream(?:\/|$|\?)/.test(url)) continue;
      streams.push(entry);
    }
  }

  const sizeMatches = sizes
    ? streams.filter((entry) => headerContentLength(pick(entry, KEY_ALIASES.headers)) === sizes.expected)
    : [];
  const idMatches = fileIds.length
    ? streams.filter((entry) => fileIds.some((id) => String(pick(entry, KEY_ALIASES.url) || '').includes(id)))
    : [];

  let matched = [];
  if (sizeMatches.length === 1) {
    matched = sizeMatches;
  } else if (sizeMatches.length > 1) {
    let narrowed = sizeMatches.filter((entry) =>
      fileIds.some((id) => String(pick(entry, KEY_ALIASES.url) || '').includes(id))
    );
    if (narrowed.length > 1 && apiLabels.length === 1) {
      narrowed = narrowed.filter((entry) => apiFamily(pick(entry, KEY_ALIASES.url)) === apiLabels[0]);
    }
    matched = narrowed.length === 1 ? narrowed : [];
  } else if (idMatches.length === 1) {
    matched = idMatches;
  } else if (idMatches.length > 1 && apiLabels.length === 1) {
    const narrowed = idMatches.filter(
      (entry) => apiFamily(pick(entry, KEY_ALIASES.url)) === apiLabels[0]
    );
    matched = narrowed.length === 1 ? narrowed : [];
  }

  if (matched.length === 1) {
    return matched.map((entry) => failedRequestFromEntry(entry, errorText));
  }
  // Ambiguous dual-export matches: keep an uncorrelated body error instead of
  // marking every matching stream (including successful ones) as failed.
  return [
    {
      method: 'GET',
      status: 'ERR',
      url: '',
      ms: null,
      server: null,
      error: errorText,
    },
  ];
}

function mergeFailedRequests(httpFailed, bodyFailed) {
  const out = [...httpFailed];
  const seen = new Set(httpFailed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`));
  for (const entry of bodyFailed) {
    const key = `${entry.method} ${entry.url} ${entry.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function compareFromPerformance(perfSnap) {
  const entries = performanceEntries(perfSnap);
  if (!Array.isArray(entries)) return null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const url = String(pick(entry, KEY_ALIASES.url) || '');
    const method = String(pick(entry, KEY_ALIASES.method) || '').toUpperCase();
    if (method !== 'POST' || !url.includes('/download/compare')) continue;
    const status = pick(entry, KEY_ALIASES.status);
    const preview = pick(entry, ['body-preview', ':body-preview', 'bodyPreview']);
    let body = { ok: Number(status) === 200 };
    if (typeof preview === 'string' && preview.trim()) {
      try {
        const parsed = JSON.parse(preview);
        if (parsed && typeof parsed === 'object') body = parsed;
      } catch {
        const countsMatch = preview.match(/"counts"\s*:\s*\{[^}]*\}/);
        if (countsMatch) {
          try {
            body.counts = JSON.parse(`{${countsMatch[0]}}`).counts;
          } catch {
            /* keep ok from HTTP status */
          }
        }
      }
    }
    if (body.ok == null) body.ok = Number(status) === 200;
    return { status, body };
  }
  return null;
}

function comparePassed(compareSnap) {
  const { wrapped, status, body } = unwrapHttp(compareSnap);
  const reasons = [];
  if (wrapped) {
    if (parseHttpStatus(status).kind !== 'code' || Number(status) !== 200) {
      reasons.push(`compare HTTP status ${status ?? 'missing'} is not 200`);
    }
  } else if (parseHttpStatus(status).kind === 'code' && Number(status) !== 200) {
    reasons.push(`compare HTTP status ${status} is not 200`);
  }

  const ok = compareOkFlag(body);
  if (ok === false || normalizeToken(ok) === 'false') {
    reasons.push('compare body.ok is false');
  } else if (ok !== true && normalizeToken(ok) !== 'true') {
    reasons.push('compare body.ok is not true');
  }

  // compare-trees sets ok:true when the check ran; equal? is false when trees differ.
  const equal = compareEqualFlag(body);
  if (equal === false || normalizeToken(equal) === 'false') {
    reasons.push('compare body.equal? is false (export trees differ)');
  } else if (equal !== true && normalizeToken(equal) !== 'true') {
    reasons.push('compare body.equal? is not true');
  }
  return { ok: reasons.length === 0, reasons };
}

function analyzeConnect(runDir, failures, apiMode = 'both') {
  const mode = normalizeApiMode(apiMode);
  const file = path.join(runDir, 'connect.json');
  const result = {
    pass: false,
    status: null,
    availability: null,
    reasons: [],
  };
  if (!fs.existsSync(file)) {
    result.reasons.push('connect.json is missing');
    failures.push('connect.json is missing');
    return result;
  }

  let snapshot;
  try {
    snapshot = readJson(file);
  } catch (err) {
    result.reasons.push(err.message);
    failures.push(err.message);
    return result;
  }

  const { wrapped, status, body } = unwrapHttp(snapshot);
  result.status = status ?? null;
  if (wrapped && !is2xx(status)) {
    result.reasons.push(`connect HTTP status ${status ?? 'missing'} is not 2xx`);
  }
  result.availability = availabilityOf(body) ?? null;
  if (!availabilityAllows(result.availability, mode)) {
    const expected =
      mode === 'both' ? 'both' : `${mode} or both`;
    result.reasons.push(
      `connect availability is ${
        result.availability == null ? 'missing' : JSON.stringify(result.availability)
      }, expected ${expected}`
    );
  }

  result.pass = result.reasons.length === 0;
  if (!result.pass) failures.push(...result.reasons);
  return result;
}

function analyzeRoute(route, failures, apiMode = 'both') {
  const reasons = [];
  let failedRequests = 0;
  let api2xx = 0;
  let apiV2_2xx = 0;
  let compareOk = false;
  let failed = [];
  let window = { start: null, end: null };
  const bothMode = apiMode === 'both';

  const required = ['resolve.json', 'step1.json', 'state.json', 'performance.json'];
  if (bothMode) required.push('compare.json');
  for (const name of required) {
    if (!fs.existsSync(path.join(route.dir, name))) {
      reasons.push(`missing ${name}`);
    }
  }

  let resolveSnap;
  let step1Snap;
  let stateSnap;
  let perfSnap;
  let compareSnap;
  let optionsSnap;

  try {
    resolveSnap = readOptionalJson(path.join(route.dir, 'resolve.json'));
    step1Snap = readOptionalJson(path.join(route.dir, 'step1.json'));
    stateSnap = readOptionalJson(path.join(route.dir, 'state.json'));
    perfSnap = readOptionalJson(path.join(route.dir, 'performance.json'));
    compareSnap = readOptionalJson(path.join(route.dir, 'compare.json'));
    optionsSnap = readOptionalJson(path.join(route.dir, 'options.json'));
  } catch (err) {
    reasons.push(err.message);
  }

  if (bothMode && compareSnap === undefined && perfSnap !== undefined) {
    const recovered = compareFromPerformance(perfSnap);
    if (recovered) {
      compareSnap = recovered;
      const missingIdx = reasons.indexOf('missing compare.json');
      if (missingIdx >= 0) reasons.splice(missingIdx, 1);
    }
  }

  if (resolveSnap !== undefined) {
    const resolve = unwrapHttp(resolveSnap);
    if (!is2xx(resolve.status)) {
      reasons.push(`resolve HTTP status ${resolve.status ?? 'missing'} is not 2xx`);
    }
  }
  if (step1Snap !== undefined) {
    const step1 = unwrapHttp(step1Snap);
    if (!is2xx(step1.status)) {
      reasons.push(`step1 HTTP status ${step1.status ?? 'missing'} is not 2xx`);
    }
  }

  const entity = entityInfo(stateSnap);
  if (stateSnap !== undefined) {
    const download = downloadState(stateSnap);
    const finished = getField(download, KEY_ALIASES.finished);
    if (!isTruthyFlag(finished)) {
      reasons.push('download did not finish');
    }
    if (errorsPresent(download)) {
      reasons.push('download errors present');
    }
    if (isTruthyFlag(getField(download, KEY_ALIASES.cancelled))) {
      reasons.push('download cancelled');
    }
  }

  if (perfSnap !== undefined) {
    const entries = performanceEntries(perfSnap);
    if (entries == null) {
      reasons.push('performance.json is not {entries:[]} or a raw array');
    } else {
      window = performanceWindow(entries);
      failed = mergeFailedRequests(
        failedMadekEntries(entries),
        failedDownloadBodyEntries(entries, stateSnap)
      );
      failedRequests = failed.length;
      for (const entry of entries) {
        if (!isMadekEntry(entry)) continue;
        const status = entry == null ? undefined : getField(entry, KEY_ALIASES.status);
        if (!is2xx(status)) continue;
        const family = apiFamily(getField(entry, KEY_ALIASES.url));
        if (family === 'v1') api2xx += 1;
        if (family === 'v2') apiV2_2xx += 1;
      }
      if (failedRequests > 0) {
        reasons.push(`${failedRequests} Madek request(s) failed (ERR, missing, or >= 400)`);
      }
      if (apiMode !== 'api-v2' && api2xx === 0) reasons.push('no 2xx /api request');
      if (apiMode !== 'api' && apiV2_2xx === 0) reasons.push('no 2xx /api-v2 request');
    }
  }

  if (perfSnap === undefined) {
    failed = mergeFailedRequests(failed, failedDownloadBodyEntries([], stateSnap));
    failedRequests = failed.length;
  }

  if (bothMode && compareSnap !== undefined) {
    const compare = comparePassed(compareSnap);
    compareOk = compare.ok;
    reasons.push(...compare.reasons);
  } else if (!bothMode) {
    compareOk = true;
  }

  const pass = reasons.length === 0;
  const hasPerformance = perfSnap !== undefined && performanceEntries(perfSnap) != null;
  const requestClean = hasPerformance && failedRequests === 0;
  if (!pass) {
    failures.push(...reasons.map((reason) => `${route.name}: ${reason}`));
  }
  return {
    name: route.name,
    pass,
    reasons,
    failedRequests,
    requestClean,
    hasPerformance,
    api2xx,
    apiV2_2xx,
    compareOk,
    compareCounts: compareCounts(compareSnap),
    options: optionsSnap,
    entity,
    failed,
    window,
    duration: elapsedLabel(window.start, window.end),
  };
}

function emit(lines, line = '') {
  lines.push(line);
  console.log(line);
}

function formatSummary({ runDir, rel, how, meta, connect, routes, results, failures }) {
  const lines = [];
  const madekUrl = meta?.madekUrl || meta?.['madek-url'] || '';
  const exportOptions = meta?.exportOptions || {};
  const passCount = results.filter((result) => result.pass).length;
  const requestFailures = results.reduce((sum, result) => sum + result.failedRequests, 0);
  const requestCleanRoutes = results.filter((result) => result.requestClean).length;

  emit(lines, '======== artefact summary ========');
  emit(lines, `run       ${meta?.runId || path.basename(runDir)}`);
  emit(lines, `run-dir   ${rel}  (${how})`);
  if (madekUrl) emit(lines, `host      ${madekUrl}`);
  const appBits = [];
  if (meta?.appVersion) appBits.push(meta.appVersion);
  if (meta?.os || meta?.arch) appBits.push([meta.os, meta.arch].filter(Boolean).join(' '));
  if (appBits.length) emit(lines, `app       ${appBits.join('   ')}`);
  if (meta?.zip) emit(lines, `zip       ${relPath(meta.zip)}`);
  const duration = elapsedLabel(meta?.startedAt, meta?.finishedAt);
  if (duration) emit(lines, `duration  ${duration}`);
  if (meta?.exportOptions) {
    emit(
      lines,
      `export    api=${exportOptions.api || 'both'}  recursive=${
        exportOptions.recursive == null ? 'sets' : Boolean(exportOptions.recursive)
      }  media-files=${Boolean(exportOptions.mediaFiles)}  prefix=${exportOptions.prefix || 'none'}`
    );
  }

  emit(lines);
  if (connect.pass) {
    const statusBit = connect.status != null ? `HTTP ${connect.status}` : 'HTTP ok';
    emit(lines, `connect   PASS   ${statusBit}   availability=${connect.availability || 'both'}`);
  } else {
    emit(lines, `connect   FAIL   ${connect.reasons.join('; ') || 'connect failed'}`);
  }

  emit(lines);
  if (routes.length === 0) {
    emit(lines, 'routes    FAIL   no route directories');
  } else {
    for (const result of results) {
      const title = result.entity.title ? clip(result.entity.title) : result.name;
      const timeBit = result.duration ? `  ${result.duration}` : '';
      emit(lines, `${result.name}  ${result.pass ? 'PASS' : 'FAIL'}${timeBit}  ${title}`);
      const spoken = result.entity.speakingUrl || result.entity.url;
      if (spoken) emit(lines, `    url      ${displayUrl(spoken, madekUrl)}`);
      if (
        result.entity.speakingUrl &&
        result.entity.url &&
        result.entity.speakingUrl !== result.entity.url
      ) {
        emit(lines, `    uuid     ${displayUrl(result.entity.url, madekUrl)}`);
      }
      emit(lines, `    options  ${optionLabel(result.options, result.entity)}`);
      const exportBits = [];
      if (result.entity.finished) exportBits.push('finished');
      else if (result.entity.finished === false) exportBits.push('unfinished');
      if (result.entity.itemCount != null) exportBits.push(`items=${result.entity.itemCount}`);
      if (exportBits.length) emit(lines, `    export   ${exportBits.join('  ')}`);
      emit(
        lines,
        `    madek    failed=${result.failedRequests}  api=${result.api2xx}  api-v2=${result.apiV2_2xx}`
      );
      const counts = result.compareCounts;
      if (result.compareOk) {
        const compareBits = ['ok'];
        if (counts) {
          if (counts.api != null) compareBits.push(`api-files=${counts.api}`);
          if (counts.apiV2 != null) compareBits.push(`api-v2-files=${counts.apiV2}`);
          if (counts.common != null) compareBits.push(`common=${counts.common}`);
          if (counts.onlyApi != null) compareBits.push(`only-api=${counts.onlyApi}`);
          if (counts.onlyApiV2 != null) compareBits.push(`only-api-v2=${counts.onlyApiV2}`);
          if (counts.keyMismatch != null) compareBits.push(`key-mismatch=${counts.keyMismatch}`);
        }
        emit(lines, `    compare  ${compareBits.join('  ')}`);
      } else {
        emit(lines, '    compare  fail');
      }
      if (result.failed.length) {
        emit(lines, '    failed requests:');
        const shown = result.failed.slice(0, 12);
        for (const entry of shown) {
          const ms = formatDurationMs(
            entry.ms == null || entry.ms === '' ? null : Number(entry.ms)
          );
          const server = entry.server ? `  ${entry.server}` : '';
          const url = displayUrl(entry.url, madekUrl);
          emit(
            lines,
            `      ${entry.method} ${statusLabel(entry.status)}${ms ? `  ${ms}` : ''}${
              url ? `  ${url}` : ''
            }${server}`
          );
          if (entry.error) emit(lines, `        ${clip(entry.error, 140)}`);
        }
        if (result.failed.length > shown.length) {
          emit(lines, `      … ${result.failed.length - shown.length} more`);
        }
      }
      if (!result.pass) {
        for (const reason of result.reasons) emit(lines, `    - ${reason}`);
      }
    }
  }

  emit(lines);
  emit(lines, '======== result ========');
  emit(lines, `routes    ${passCount}/${results.length} PASS`);
  const requestOverview =
    results.length > 0 && requestCleanRoutes === results.length && requestFailures === 0
      ? `all ${results.length} routes ran without request-failure`
      : `${requestCleanRoutes}/${results.length} routes ran without request-failure (${requestFailures} failed Madek request(s))`;
  emit(lines, `requests  ${requestOverview}`);
  if (failures.length === 0) {
    emit(lines, 'PASS');
  } else {
    emit(lines, 'FAIL');
    for (const failure of failures) emit(lines, `  - ${failure}`);
  }

  try {
    fs.writeFileSync(path.join(runDir, 'summary.txt'), `${lines.join('\n')}\n`, 'utf8');
  } catch {
    /* summary file is optional */
  }
  return failures.length === 0;
}

function main(argv) {
  if (argv.includes('-h') || argv.includes('--help')) usage(0);
  if (argv.length > 1) usage(1);

  const runDir = resolveRunDir(argv[0]);
  const rel = path.relative(ROOT, runDir) || runDir;
  const how = argv[0] ? 'argument' : 'latest by mtime';

  let meta = {};
  try {
    const loaded = readOptionalJson(path.join(runDir, 'meta.json'));
    if (loaded && typeof loaded === 'object') meta = loaded;
  } catch {
    meta = {};
  }

  const failures = [];
  const captureStatusPath = path.join(runDir, 'capture-status');
  if (fs.existsSync(captureStatusPath)) {
    let captureStatus = '';
    try {
      captureStatus = fs.readFileSync(captureStatusPath, 'utf8').trim();
    } catch (err) {
      failures.push(`capture-status unreadable: ${err.message}`);
    }
    if (captureStatus && captureStatus !== '0') {
      failures.push(
        `capture-status is ${JSON.stringify(captureStatus)} (driver recorded failure or pause)`
      );
    }
  }

  const apiMode = meta?.exportOptions?.api || 'both';
  const connect = analyzeConnect(runDir, failures, apiMode);
  const routes = listRouteDirs(runDir);
  const results = [];
  if (routes.length === 0) {
    failures.push('no route directories under routes/');
  } else {
    for (const route of routes) {
      results.push(analyzeRoute(route, failures, apiMode));
    }
  }

  const ok = formatSummary({
    runDir,
    rel,
    how,
    meta,
    connect,
    routes,
    results,
    failures,
  });
  process.exit(ok ? 0 : 1);
}

main(process.argv.slice(2));
