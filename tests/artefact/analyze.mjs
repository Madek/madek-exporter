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
  errors: ['errors', ':errors'],
  kind: ['kind', ':kind'],
  url: ['url', ':url', 'uri', ':uri'],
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

function isBothAvailability(value) {
  return normalizeToken(value) === 'both';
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
  return { ok: reasons.length === 0, reasons };
}

function analyzeConnect(runDir, failures) {
  const file = path.join(runDir, 'connect.json');
  if (!fs.existsSync(file)) {
    failures.push('connect.json is missing');
    console.log('connect  FAIL  missing connect.json');
    return;
  }

  let snapshot;
  try {
    snapshot = readJson(file);
  } catch (err) {
    failures.push(err.message);
    console.log(`connect  FAIL  ${err.message}`);
    return;
  }

  const { wrapped, status, body } = unwrapHttp(snapshot);
  const reasons = [];
  if (wrapped) {
    if (!is2xx(status)) {
      reasons.push(`connect HTTP status ${status ?? 'missing'} is not 2xx`);
    }
  }
  const availability = availabilityOf(body);
  if (!isBothAvailability(availability)) {
    reasons.push(
      `connect availability is ${availability == null ? 'missing' : JSON.stringify(availability)}, expected both`
    );
  }

  if (reasons.length) {
    failures.push(...reasons);
    console.log(`connect  FAIL  ${reasons.join('; ')}`);
  } else {
    const statusLabel = wrapped ? ` status=${status}` : '';
    console.log(`connect  PASS${statusLabel} availability=both`);
  }
}

function analyzeRoute(route, failures) {
  const reasons = [];
  let failedRequests = 0;
  let api2xx = 0;
  let apiV2_2xx = 0;
  let compareOk = false;

  const required = ['resolve.json', 'step1.json', 'state.json', 'performance.json', 'compare.json'];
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

  try {
    if (fs.existsSync(path.join(route.dir, 'resolve.json'))) {
      resolveSnap = readJson(path.join(route.dir, 'resolve.json'));
    }
    if (fs.existsSync(path.join(route.dir, 'step1.json'))) {
      step1Snap = readJson(path.join(route.dir, 'step1.json'));
    }
    if (fs.existsSync(path.join(route.dir, 'state.json'))) {
      stateSnap = readJson(path.join(route.dir, 'state.json'));
    }
    if (fs.existsSync(path.join(route.dir, 'performance.json'))) {
      perfSnap = readJson(path.join(route.dir, 'performance.json'));
    }
    if (fs.existsSync(path.join(route.dir, 'compare.json'))) {
      compareSnap = readJson(path.join(route.dir, 'compare.json'));
    }
  } catch (err) {
    reasons.push(err.message);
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
      for (const entry of entries) {
        if (!isMadekEntry(entry)) continue;
        const status = entry == null ? undefined : getField(entry, KEY_ALIASES.status);
        if (madekStatusFailed(status)) failedRequests += 1;
        if (!is2xx(status)) continue;
        const family = apiFamily(getField(entry, KEY_ALIASES.url));
        if (family === 'v1') api2xx += 1;
        if (family === 'v2') apiV2_2xx += 1;
      }
      if (failedRequests > 0) {
        reasons.push(`${failedRequests} Madek request(s) failed (ERR, missing, or >= 400)`);
      }
      if (api2xx === 0) reasons.push('no 2xx /api request');
      if (apiV2_2xx === 0) reasons.push('no 2xx /api-v2 request');
    }
  }

  if (compareSnap !== undefined) {
    const compare = comparePassed(compareSnap);
    compareOk = compare.ok;
    reasons.push(...compare.reasons);
  }

  const pass = reasons.length === 0;
  const compareLabel = compareOk ? 'ok' : 'fail';
  const hasPerformance = perfSnap !== undefined && performanceEntries(perfSnap) != null;
  const requestClean = hasPerformance && failedRequests === 0;
  console.log(
    `${route.name}  ${pass ? 'PASS' : 'FAIL'}  failed=${failedRequests}  api=${api2xx}  api-v2=${apiV2_2xx}  compare=${compareLabel}  requests=${requestClean ? 'ok' : 'fail'}`
  );
  if (!pass) {
    for (const reason of reasons) console.log(`  - ${reason}`);
    failures.push(...reasons.map((reason) => `${route.name}: ${reason}`));
  }
  return { pass, failedRequests, requestClean, hasPerformance };
}

function main(argv) {
  if (argv.includes('-h') || argv.includes('--help')) usage(0);
  if (argv.length > 1) usage(1);

  const runDir = resolveRunDir(argv[0]);
  const rel = path.relative(ROOT, runDir) || runDir;
  const how = argv[0] ? 'argument' : 'latest by mtime';
  console.log(`run-dir  ${rel}  (${how})`);

  const failures = [];
  analyzeConnect(runDir, failures);

  const routes = listRouteDirs(runDir);
  let requestCleanRoutes = 0;
  let requestFailures = 0;
  if (routes.length === 0) {
    failures.push('no route directories under routes/');
    console.log('routes  FAIL  no route directories');
  } else {
    for (const route of routes) {
      const result = analyzeRoute(route, failures);
      requestFailures += result.failedRequests;
      if (result.requestClean) requestCleanRoutes += 1;
    }
  }

  const requestOverview =
    routes.length > 0 && requestCleanRoutes === routes.length && requestFailures === 0
      ? `all ${routes.length} routes ran without request-failure`
      : `${requestCleanRoutes}/${routes.length} routes ran without request-failure (${requestFailures} failed Madek request(s))`;
  console.log(`overview  ${requestOverview}`);

  if (failures.length === 0) {
    console.log('PASS');
    process.exit(0);
  }
  console.log('FAIL');
  process.exit(1);
}

main(process.argv.slice(2));
