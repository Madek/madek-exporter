#!/usr/bin/env node
/**
 * Drive the packaged Madek Exporter UI with Playwright for live artefact tests.
 * Writes capture files under ARTEFACT_RUN_DIR for ./bin/test-artefact-analyze.
 *
 * Required env: MADEK_URL, MADEK_TOKEN, MADEK_JVM_PORT, ARTEFACT_RUN_DIR,
 *               ARTEFACT_APP_BIN
 * Optional: MADEK_ROUTES_FILE, MADEK_DOWNLOAD_TIMEOUT_MS, MADEK_JVM_PASSWORD,
 *           MADEK_USER_DATA_DIR, ARTEFACT_ELECTRON_LOG,
 *           MADEK_EXPORT_RECURSIVE, MADEK_EXPORT_MEDIA_FILES, MADEK_EXPORT_PREFIX,
 *           MADEK_EXPORT_API, MADEK_EXPORT_CONFIG_PAUSE_MS
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { hasFailedMadekRequest } from './requests.mjs';
import {
  createStreamRedactor,
  currentSecrets,
  isTextLogName,
  loadRepoEnv,
  redactSecrets,
  redactText,
  scrubTextLogs,
} from './load-env.mjs';
import {
  makeJvmClient,
  waitForPort,
  waitForJvmHttp,
  writeJson,
} from './jvm.mjs';
import {
  connectSente,
  downloadSnapshot,
  downloadFinishedForTarget,
  downloadFailedReason,
} from './sente.mjs';

const require = createRequire(import.meta.url);
const { _electron: electron } = require('@playwright/test');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const JVM_WAIT_MS = 150_000;
const UI_STEP_MS = 60_000;

const API_MODE_LABEL = {
  api: /^api \(\/api\)/,
  'api-v2': /^api-v2 \(\/api-v2\)/,
  both: /^both →/,
};

function log(msg) {
  process.stderr.write(`[artefact-run] ${redactSecrets(String(msg), currentSecrets())}\n`);
}

let pauseRequested = false;
let pauseRunDir = null;

function requestPause(reason) {
  if (pauseRequested) return;
  pauseRequested = true;
  log(reason || 'capture paused');
}

function pauseFilePath() {
  return pauseRunDir ? path.join(pauseRunDir, 'pause-capture') : null;
}

function isPauseRequested() {
  if (pauseRequested) return true;
  const file = pauseFilePath();
  if (file && fs.existsSync(file)) {
    requestPause('capture paused');
    return true;
  }
  return false;
}

function throwIfPaused() {
  if (isPauseRequested()) {
    const err = new Error('capture paused');
    err.code = 'ARTEFACT_PAUSED';
    throw err;
  }
}

function installPauseHandlers() {
  const onSignal = (signal) => requestPause(`received ${signal}; pausing capture`);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGUSR1', onSignal);
}

function isoNow() {
  return new Date().toISOString();
}

function padIndex(n, width) {
  return String(n).padStart(width, '0');
}

function slugFromRoute(urlOrPath) {
  let raw = String(urlOrPath);
  try {
    const u = new URL(raw, 'http://placeholder.local');
    raw = u.pathname || raw;
  } catch {
    /* keep */
  }
  const slug = raw
    .replace(/^\/+/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return slug || 'route';
}

function parseBool(raw, label) {
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`Invalid ${label}: ${raw} (use 1/0, true/false, yes/no)`);
}

function parsePrefixValue(raw) {
  const v = String(raw ?? '').trim();
  if (!v || /^(none|no-prefix|no_prefix)$/i.test(v)) return '';
  return v;
}

function optionalBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  return parseBool(raw, name);
}

function tokenizeRouteLine(line) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(line))) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function emptyRouteOverrides() {
  return { recursive: null, mediaFiles: null, prefix: null };
}

function applyRouteOption(overrides, token, line) {
  const eq = token.indexOf('=');
  const rawKey = eq >= 0 ? token.slice(0, eq) : token;
  const rawVal = eq >= 0 ? token.slice(eq + 1) : null;
  const key = rawKey.trim().toLowerCase().replace(/_/g, '-');

  const setMediaFiles = (value) => {
    if (overrides.mediaFiles != null && overrides.mediaFiles !== value) {
      throw new Error(`Conflicting media-files options on route: ${line}`);
    }
    overrides.mediaFiles = value;
  };

  if (key === 'recursive' || key === 'recurse') {
    overrides.recursive = rawVal == null ? true : parseBool(rawVal, `recursive on ${line}`);
    return;
  }
  if (key === 'norecursive' || key === 'no-recursive' || key === 'no-recurse') {
    if (rawVal != null) throw new Error(`Unexpected value for ${rawKey} on route: ${line}`);
    overrides.recursive = false;
    return;
  }
  if (key === 'media-files' || key === 'mediafiles') {
    setMediaFiles(rawVal == null ? true : parseBool(rawVal, `media-files on ${line}`));
    return;
  }
  if (key === 'no-media-files' || key === 'nomediafiles') {
    if (rawVal != null) throw new Error(`Unexpected value for ${rawKey} on route: ${line}`);
    setMediaFiles(false);
    return;
  }
  if (key === 'skip-files' || key === 'skip-media-files' || key === 'skipfiles') {
    const skip = rawVal == null ? true : parseBool(rawVal, `skip-files on ${line}`);
    setMediaFiles(!skip);
    return;
  }
  if (key === 'prefix' || key === 'prefix-meta-key') {
    if (rawVal == null) throw new Error(`prefix needs a value on route: ${line}`);
    overrides.prefix = parsePrefixValue(rawVal);
    return;
  }
  throw new Error(
    `Unknown route option ${JSON.stringify(token)} on ${line}. Use recursive=, media-files=, skip-files=, prefix=`
  );
}

function parseRoutesFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`routes file not found: ${filePath}`);
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const routes = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const tokens = tokenizeRouteLine(trimmed);
    if (!tokens.length) continue;
    const url = tokens[0];
    const overrides = emptyRouteOverrides();
    for (const token of tokens.slice(1)) {
      applyRouteOption(overrides, token, trimmed);
    }
    routes.push({ url, overrides });
  }
  return routes;
}

function parseApiMode(raw) {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (!v) return 'both';
  if (v === 'api' || v === 'api-v1' || v === 'v1') return 'api';
  if (v === 'api-v2' || v === 'v2') return 'api-v2';
  if (v === 'both') return 'both';
  throw new Error(`Invalid MADEK_EXPORT_API: ${raw} (use api, api-v2, or both)`);
}

function availabilityAllows(availability, mode) {
  if (mode === 'both') return availability === 'both';
  if (mode === 'api') return availability === 'both' || availability === 'api';
  if (mode === 'api-v2') return availability === 'both' || availability === 'api-v2';
  return false;
}

function loadExportDefaults() {
  return {
    recursive: optionalBoolEnv('MADEK_EXPORT_RECURSIVE', null),
    mediaFiles: optionalBoolEnv('MADEK_EXPORT_MEDIA_FILES', true),
    prefix: parsePrefixValue(process.env.MADEK_EXPORT_PREFIX ?? ''),
    api: parseApiMode(process.env.MADEK_EXPORT_API),
  };
}

function resolveRouteOptions(route, defaults, entityUrl) {
  const setRoute = isSetRoute(entityUrl);
  let recursive;
  if (route.overrides.recursive != null) {
    recursive = route.overrides.recursive;
  } else if (defaults.recursive != null) {
    recursive = defaults.recursive;
  } else {
    recursive = setRoute;
  }
  if (!setRoute) recursive = false;

  const mediaFiles =
    route.overrides.mediaFiles != null ? route.overrides.mediaFiles : defaults.mediaFiles;
  const prefix = route.overrides.prefix != null ? route.overrides.prefix : defaults.prefix;

  return {
    recursive,
    mediaFiles,
    skipMediaFiles: !mediaFiles,
    prefix,
    setRoute,
  };
}

function joinMadekUrl(madekUrl, route) {
  if (/^https?:\/\//i.test(route)) return route;
  const base = String(madekUrl).replace(/\/+$/, '');
  const rel = route.startsWith('/') ? route : `/${route}`;
  return `${base}${rel}`;
}

function availabilityOf(body) {
  if (!body || typeof body !== 'object') return null;
  const raw = body.availability ?? body['api-status']?.availability;
  if (raw == null) return null;
  return String(raw).replace(/^:/, '');
}

function isSetRoute(routeUrl) {
  try {
    return /^\/sets\//.test(new URL(routeUrl).pathname);
  } catch {
    return /\/sets\//.test(String(routeUrl));
  }
}

const UUID_ENTITY_PATH_RE =
  /^\/(sets|entries)\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuidEntityUrl(entityUrl) {
  try {
    const pathname = new URL(entityUrl).pathname.replace(/\/+$/, '') || '/';
    return UUID_ENTITY_PATH_RE.test(pathname);
  } catch {
    return UUID_ENTITY_PATH_RE.test(String(entityUrl).replace(/\/+$/, ''));
  }
}

function skippedResolve(entityUrl) {
  return { status: 200, body: { skipped: true, url: entityUrl }, ok: true };
}

function requireEnv(name) {
  const v = process.env[name];
  if (v == null || String(v).trim() === '') {
    throw new Error(`Missing required ${name}`);
  }
  return String(v).trim();
}

function httpResult(res) {
  return { status: res.status, body: res.body };
}

async function parsePlaywrightResponse(response) {
  const status = response.status();
  let body = null;
  try {
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
  } catch {
    body = null;
  }
  return { status, body, ok: status >= 200 && status < 300 };
}

function jvmPathname(url) {
  try {
    return new URL(url).pathname.replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

function waitForPause(timeoutMs) {
  let timer = null;
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (settled) return;
      if (isPauseRequested()) {
        settled = true;
        const err = new Error('capture paused');
        err.code = 'ARTEFACT_PAUSED';
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        settled = true;
        resolve('timeout');
        return;
      }
      timer = setTimeout(tick, 150);
    };
    tick();
  });
  promise.cancel = () => {
    settled = true;
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return promise;
}

function waitForJvmResponse(page, { method, pathRe, timeoutMs, ignorePause = false }) {
  const responseWait = page.waitForResponse(
    (r) => {
      const p = jvmPathname(r.url());
      return pathRe.test(p) && r.request().method() === method;
    },
    { timeout: timeoutMs }
  );
  if (ignorePause) {
    responseWait.catch(() => {});
    return responseWait;
  }

  const pauseWait = waitForPause(timeoutMs);
  const raced = Promise.race([responseWait, pauseWait]).finally(() => {
    pauseWait.cancel();
  });
  const result = raced.then((value) => {
    if (value === 'timeout') {
      throwIfPaused();
      throw new Error(`JVM ${method} ${pathRe} timed out after ${timeoutMs}ms`);
    }
    return value;
  });
  // Attach to the returned promise (not only `raced`) so a pause/timeout while
  // the caller awaits a UI action does not become an unhandledRejection.
  result.catch(() => {});
  return result;
}

function waitForResolveUrl(page) {
  // Playwright waitForResponse only matches responses that finish after this
  // call. Register it before the URL is filled so the 350ms speaking-URL
  // debounce cannot complete first.
  return page
    .waitForResponse(
      (r) =>
        /\/download\/resolve-url$/.test(jvmPathname(r.url())) &&
        r.request().method() === 'POST',
      { timeout: UI_STEP_MS }
    )
    .catch(() => null);
}

function appendElectronLog(logFile, text) {
  if (!logFile || !text) return;
  try {
    fs.appendFileSync(logFile, text);
  } catch {
    /* ignore */
  }
}

// One redactor per stream so a secret split across two chunks is still caught.
function pipeRedactedToLog(stream, logFile) {
  const redactor = createStreamRedactor();
  stream.on('data', (chunk) => appendElectronLog(logFile, redactor.push(chunk)));
  const flush = () => appendElectronLog(logFile, redactor.flush());
  stream.once('end', flush);
  stream.once('close', flush);
}

// The packaged app keeps appending to user-data/logs (app.log, app.log.1) while it
// stays open for inspection, so scrub them for as long as this process lives.
function startAppLogScrubber(userDataDir) {
  const logsDir = path.join(userDataDir, 'logs');
  const timer = setInterval(() => scrubTextLogs(logsDir), 1000);
  timer.unref();
  return () => {
    clearInterval(timer);
    scrubTextLogs(logsDir);
  };
}

async function launchPackagedApp({ appBin, userDataDir, jvmPort, password, logFile }) {
  const launchArgs = [`--user-data-dir=${userDataDir}`, '--lang=en-US'];
  if (process.platform === 'linux') {
    launchArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  const app = await electron.launch({
    executablePath: appBin,
    args: launchArgs,
    cwd: path.dirname(appBin),
    env: {
      ...process.env,
      MADEK_E2E: '1',
      MADEK_ELECTRON_NO_SANDBOX: process.platform === 'linux' ? '1' : '',
      MADEK_EXPORTER_FOREGROUND: '1',
      MADEK_JVM_PORT: String(jvmPort),
      MADEK_JVM_PASSWORD: password,
      MADEK_USER_DATA_DIR: userDataDir,
      LANG: 'en_US.UTF-8',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
  });
  const proc = app.process();
  if (proc?.stdout) {
    pipeRedactedToLog(proc.stdout, logFile);
  }
  if (proc?.stderr) {
    pipeRedactedToLog(proc.stderr, logFile);
  }
  const page = await app.firstWindow();
  return { app, page };
}

async function closePackagedApp(app, client) {
  const proc = app.process();
  try {
    await client.request('/shutdown', { method: 'POST' });
  } catch {
    /* JVM may already be gone */
  }
  const exited = new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) resolve();
    else proc.once('exit', resolve);
  });
  app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => {});
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    proc.kill('SIGKILL');
  }
  await app.close().catch(() => {});
}

async function waitForFrontReady(page) {
  await page.waitForFunction(
    () => document.querySelector('input.url') != null,
    null,
    { timeout: 90_000 }
  );
  await page.evaluate(() => {
    localStorage.setItem('madek-exporter-locale', 'en');
  });
  const isEnglish = await page
    .getByRole('link', { name: /^Connection$/i })
    .isVisible()
    .catch(() => false);
  if (!isEnglish) {
    await page.locator('.language-menu .dropdown-toggle').click();
    await page.locator('.language-menu .dropdown-menu').getByRole('link', {
      name: 'EN', exact: true,
    }).click();
    await page.getByRole('link', { name: /^Connection$/i }).waitFor({
      state: 'visible',
      timeout: 90_000,
    });
  }
}

async function connectViaUi(page, madekUrl, token) {
  await page.locator('input.url').click();
  await page.locator('input.url').fill('');
  await page.locator('input.url').fill(madekUrl);
  await page.locator('input.password').fill(token);
  const connectWait = waitForJvmResponse(page, {
    method: 'POST',
    pathRe: /^\/connect$/,
    timeoutMs: 60_000,
  });
  await page.getByRole('button', { name: /^Connect$/i }).click();
  const connectRes = await parsePlaywrightResponse(await connectWait);
  await page.getByText(/Connected!/i).waitFor({ timeout: 30_000 });
  return connectRes;
}

async function setExportApiMode(page, mode) {
  const label = API_MODE_LABEL[mode];
  if (!label) throw new Error(`Unknown API mode: ${mode}`);
  const toggle = page.locator('#api-mode');
  await toggle.waitFor({ state: 'visible', timeout: 15_000 });
  const current = ((await toggle.textContent()) || '').trim();
  if (label.test(current)) return;
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  await page.locator('.api-mode-picker .dropdown-menu').waitFor({
    state: 'visible',
    timeout: 10_000,
  });
  const option = page.locator('.api-mode-picker [role="option"]').filter({
    hasText: label,
  });
  const modeWait = waitForJvmResponse(page, {
    method: 'PATCH',
    pathRe: /^\/connect\/api-mode$/,
    timeoutMs: 30_000,
  });
  await option.click();
  const modeRes = await parsePlaywrightResponse(await modeWait);
  if (!modeRes.ok) {
    throw new Error(`UI API mode ${mode} failed with HTTP ${modeRes.status}`);
  }
  await toggle.filter({ hasText: label }).waitFor({ timeout: 10_000 });
}

async function openExportPage(page) {
  const exportLink = page
    .getByRole('navigation')
    .getByRole('link', { name: 'Export', exact: true });
  await exportLink.click();
  await page.getByRole('heading', { name: /Step 1/i }).waitFor({ timeout: UI_STEP_MS });
}

async function clickVisible(locator) {
  const target = locator.first();
  if (!(await target.isVisible().catch(() => false))) return false;
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.click();
  return true;
}

async function backToStep1(page) {
  const step1 = page.getByRole('heading', { name: /Step 1/i });
  if (await step1.isVisible().catch(() => false)) return;

  const again = page.getByRole('button', {
    name: /Back to step 1 - start a new export/i,
  });
  const finished = page.getByRole('heading', { name: /Download \/ Export Finished/i });
  if (await finished.isVisible().catch(() => false)) {
    await again.waitFor({ state: 'visible', timeout: UI_STEP_MS });
    await again.scrollIntoViewIfNeeded().catch(() => {});
    await again.click();
    await step1.waitFor({ timeout: UI_STEP_MS });
    return;
  }
  if (await clickVisible(again)) {
    await step1.waitFor({ timeout: UI_STEP_MS });
    return;
  }

  const backStep2 = page.getByRole('button', { name: /^Back to step 2$/i });
  if (await clickVisible(backStep2)) {
    await page.getByRole('heading', { name: /Step 2/i }).waitFor({ timeout: UI_STEP_MS });
  }

  const back = page.getByRole('button', { name: /^Back to step 1$/i });
  await back.waitFor({ state: 'visible', timeout: UI_STEP_MS });
  await back.click();
  await step1.waitFor({ timeout: UI_STEP_MS });
}

async function waitForChecked(locator, wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await locator.isChecked()) === wanted) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return (await locator.isChecked()) === wanted;
}

async function setCheckbox(locator, wanted) {
  await locator.waitFor({ state: 'visible', timeout: UI_STEP_MS });
  if (await waitForChecked(locator, wanted, 200)) return;

  // These inputs sit inside a <label> and toggle from Reagent :on-click.
  // Playwright check()/uncheck() treats the click as a native toggle and then
  // fails when the controlled re-render has not settled yet.
  const label = locator.locator('xpath=ancestor::label[1]');
  const clickTarget = (await label.count()) > 0 ? label : locator;
  const deadline = Date.now() + UI_STEP_MS;
  while (Date.now() < deadline) {
    if ((await locator.isChecked()) === wanted) return;
    await clickTarget.click();
    if (await waitForChecked(locator, wanted, 2_000)) return;
  }
  throw new Error(`checkbox did not become ${wanted ? 'checked' : 'unchecked'}`);
}

async function selectExportPrefix(page, prefixMetaKey) {
  const picker = page.locator('.prefix-picker .prefix-dropdown-toggle');
  await picker.waitFor({ state: 'visible', timeout: UI_STEP_MS });

  // No prefix is the Step 2 default. Waiting for the prefix catalog is only
  // needed when a meta-key has to be chosen.
  if (!prefixMetaKey) {
    const summary = ((await picker.innerText()) || '').trim();
    if (/NO META-KEY PREFIX/i.test(summary) || summary === '') return;
  }

  await page.waitForFunction(
    () => {
      const el = document.querySelector('.prefix-picker .prefix-dropdown-toggle');
      return el && !el.disabled;
    },
    null,
    { timeout: UI_STEP_MS }
  );

  if ((await picker.getAttribute('aria-expanded')) !== 'true') {
    await picker.click();
  }
  const menu = page.locator('.prefix-dropdown-menu');
  await menu.waitFor({ state: 'visible', timeout: UI_STEP_MS });

  if (!prefixMetaKey) {
    await menu.locator('tr.no-prefix').click();
    await menu.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
    await picker.filter({ hasText: /NO META-KEY PREFIX/i }).waitFor({ timeout: 10_000 });
    return;
  }

  const onlyWithValue = menu.getByRole('checkbox', {
    name: /Only meta-keys with value/i,
  });
  const onlyWithValueLabel = menu.getByText('Only meta-keys with value', { exact: true });
  if (await onlyWithValue.isChecked()) {
    await onlyWithValueLabel.click();
    if (await onlyWithValue.isChecked()) {
      throw new Error('could not show prefix keys without a value');
    }
  }

  const filter = menu.locator('input[type="search"]');
  await filter.fill(prefixMetaKey);
  const exact = menu.locator('tbody tr[role="option"]').filter({
    has: page.locator('code.meta-key-id', { hasText: new RegExp(`^${escapeRegExp(prefixMetaKey)}$`) }),
  });
  if ((await exact.count()) === 0) {
    throw new Error(`prefix meta-key not available: ${prefixMetaKey}`);
  }
  await exact.first().click();
  await menu.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
  await picker
    .filter({ hasNotText: /NO META-KEY PREFIX/i })
    .waitFor({ timeout: 10_000 });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function assertStep3Options(page, options) {
  const summary = page.locator('div.summary').filter({ hasText: /Recursive:/i }).first();
  await summary.waitFor({ state: 'visible', timeout: UI_STEP_MS });
  const recursiveText = await summary.locator('p', { hasText: /^Recursive:/i }).innerText();
  const skipText = await summary.locator('p', { hasText: /^Skip media-files/i }).innerText();
  const prefixText = await summary
    .locator('p', { hasText: /^Meta-key used for prefixing entities:/i })
    .innerText();

  const recursiveShown = /\btrue\b/i.test(recursiveText);
  const skipShown = /\btrue\b/i.test(skipText);
  if (recursiveShown !== Boolean(options.recursive)) {
    throw new Error(
      `Step 3 recursive is ${recursiveShown}, expected ${Boolean(options.recursive)}`
    );
  }
  if (skipShown !== Boolean(options.skipMediaFiles)) {
    throw new Error(
      `Step 3 skip media-files is ${skipShown}, expected ${Boolean(options.skipMediaFiles)}`
    );
  }
  if (options.prefix) {
    const shownPrefix = await summary
      .locator('p', { hasText: /^Meta-key used for prefixing entities:/i })
      .locator('code')
      .allTextContents();
    if (shownPrefix.length !== 1 || shownPrefix[0] !== options.prefix) {
      throw new Error(`Step 3 prefix is ${JSON.stringify(prefixText.trim())}, expected ${options.prefix}`);
    }
  } else if (!/\bnone\b/i.test(prefixText)) {
    throw new Error(`Step 3 prefix is ${JSON.stringify(prefixText.trim())}, expected none`);
  }
}

function configPauseMs() {
  const raw = process.env.MADEK_EXPORT_CONFIG_PAUSE_MS;
  if (raw == null || String(raw).trim() === '') return 2000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid MADEK_EXPORT_CONFIG_PAUSE_MS: ${raw}`);
  }
  return n;
}

async function pauseOnConfigView(page, { routeDir, recursive, mediaFiles, prefix }) {
  await page.bringToFront().catch(() => {});
  await page
    .locator('div.summary')
    .filter({ hasText: /Recursive:/i })
    .first()
    .scrollIntoViewIfNeeded()
    .catch(() => {});
  await page.screenshot({
    path: path.join(routeDir, 'config.png'),
    fullPage: true,
  });
  const pauseMs = configPauseMs();
  log(
    `step 3 config recursive=${Boolean(recursive)} media-files=${Boolean(mediaFiles)} prefix=${prefix || 'none'}; pause ${pauseMs}ms`
  );
  if (pauseMs > 0) {
    const deadline = Date.now() + pauseMs;
    while (Date.now() < deadline) {
      throwIfPaused();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function runExportWizardUi(
  page,
  { entityUrl, targetDir, routeDir, recursive, mediaFiles, prefix, timeoutMs, client }
) {
  const urlInput = page.locator('section.pre-download-check input[type="url"]');
  // UUID URLs never POST /download/resolve-url. Waiting after Step 2 used to
  // idle for the full UI_STEP_MS timeout on those routes, and on speaking
  // URLs whose resolve response had already finished.
  const resolveWait = isUuidEntityUrl(entityUrl) ? null : waitForResolveUrl(page);
  await urlInput.fill('');
  await urlInput.fill(entityUrl);
  await page.locator('#target-directory').fill(targetDir);

  const continueStep2 = page.getByRole('button', { name: /Continue to step 2/i });
  const resolveError = page.getByText(/Resolve failed:/i);
  const continueDeadline = Date.now() + UI_STEP_MS;
  while (Date.now() < continueDeadline) {
    throwIfPaused();
    if (await resolveError.isVisible().catch(() => false)) {
      throw new Error((await resolveError.innerText()).trim());
    }
    if (await continueStep2.isEnabled().catch(() => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!(await continueStep2.isEnabled().catch(() => false))) {
    throw new Error('Continue to step 2 stayed disabled');
  }
  // Register after URL resolve enables Continue so the full UI_STEP_MS budget
  // covers the step1 POST, not the wait for the button.
  const step1Wait = waitForJvmResponse(page, {
    method: 'POST',
    pathRe: /^\/download\/step1$/,
    timeoutMs: UI_STEP_MS,
  });
  await continueStep2.click();
  await page.getByRole('heading', { name: /Step 2/i }).waitFor({ timeout: UI_STEP_MS });

  let resolveHttp = skippedResolve(entityUrl);
  if (resolveWait) {
    const resolveRes = await resolveWait;
    if (resolveRes) resolveHttp = await parsePlaywrightResponse(resolveRes);
  }
  const step1Res = await parsePlaywrightResponse(await step1Wait);
  writeJson(path.join(routeDir, 'resolve.json'), httpResult(resolveHttp), fs);
  writeJson(path.join(routeDir, 'step1.json'), httpResult(step1Res), fs);

  await selectExportPrefix(page, prefix);

  const recursiveBox = page.locator('.recursive input[type="checkbox"]');
  if (await recursiveBox.isVisible().catch(() => false)) {
    await setCheckbox(recursiveBox, Boolean(recursive));
  } else if (recursive) {
    throw new Error('recursive export requested, but this entity has no recurse option');
  }

  await setCheckbox(
    page.locator('.skip-files input[type="checkbox"]'),
    !mediaFiles
  );

  const step2Patch = waitForJvmResponse(page, {
    method: 'PATCH',
    pathRe: /^\/download$/,
    timeoutMs: UI_STEP_MS,
  });
  await page.getByRole('button', { name: /Continue to step 3/i }).click();
  const step2Res = await parsePlaywrightResponse(await step2Patch);
  if (!step2Res.ok) {
    throw new Error(`UI step 2 PATCH /download failed with HTTP ${step2Res.status}`);
  }
  await page.getByRole('heading', { name: /Step 3/i }).waitFor({ timeout: UI_STEP_MS });
  await assertStep3Options(page, {
    recursive,
    skipMediaFiles: !mediaFiles,
    prefix,
  });
  await pauseOnConfigView(page, { routeDir, recursive, mediaFiles, prefix });

  let perfEntries = [];
  let perfBody = null;
  try {
    // Sample performance before Start: web/download fetches schemas synchronously
    // before returning 202 and can rotate the 1,000-entry buffer during that wait.
    let lastPerfAt = 0;
    let stopStartSampling = false;
    const startSampleLoop = (async () => {
      while (!stopStartSampling && client) {
        try {
          const merged = await mergePerformanceCapture(client, routeDir, perfEntries, {
            timeoutMs: 2_000,
            write: false,
          });
          perfEntries = merged.entries;
          perfBody = merged.body;
          lastPerfAt = Date.now();
        } catch {
          /* keep prior entries */
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    })();

    // Schema fetch runs inside POST /download before 202; use the full export
    // timeout, not a fixed 30s budget.
    const downloadWait = waitForJvmResponse(page, {
      method: 'POST',
      pathRe: /^\/download$/,
      timeoutMs,
    });
    let startRes;
    try {
      await page.getByRole('button', { name: /Start Download\/Export!/i }).click();
      startRes = await parsePlaywrightResponse(await downloadWait);
    } finally {
      stopStartSampling = true;
      await startSampleLoop.catch(() => {});
    }

    const finishedHeading = page.getByRole('heading', {
      name: /Download \/ Export Finished/i,
    });
    const cancelledHeading = page.getByRole('heading', {
      name: /Download \/ Export Cancelled/i,
    });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (client && Date.now() - lastPerfAt >= 2_000) {
        try {
          const remaining = Math.max(1, deadline - Date.now());
          const merged = await mergePerformanceCapture(client, routeDir, perfEntries, {
            timeoutMs: Math.min(2_000, remaining),
            write: false,
          });
          perfEntries = merged.entries;
          perfBody = merged.body;
          lastPerfAt = Date.now();
        } catch {
          /* keep prior entries; final snapshot retries */
        }
      }
      if (await finishedHeading.isVisible().catch(() => false)) {
        if (client) {
          try {
            const merged = await mergePerformanceCapture(client, routeDir, perfEntries);
            perfEntries = merged.entries;
            perfBody = merged.body;
          } catch {
            /* final merge below may still succeed */
          }
        }
        return { resolveHttp, step1Res, startRes, perfEntries };
      }
      if (await cancelledHeading.isVisible().catch(() => false)) {
        throw new Error('Download / Export Cancelled');
      }
      throwIfPaused();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Download / Export Finished not visible after ${timeoutMs}ms`);
  } finally {
    // Persist once; sampling does not rewrite the accumulated history per poll.
    if (perfBody && perfEntries.length > 0) {
      writeJson(
        path.join(routeDir, 'performance.json'),
        { ...perfBody, entries: perfEntries },
        fs
      );
    }
  }
}

async function checkDataViaUi(page) {
  const button = page.getByRole('button', { name: /^Check data$/i });
  await button.waitFor({ state: 'visible', timeout: 15_000 });
  const compareWait = waitForJvmResponse(page, {
    method: 'POST',
    pathRe: /^\/download\/compare$/,
    timeoutMs: 60_000,
    ignorePause: true,
  });
  await button.click();
  return parsePlaywrightResponse(await compareWait);
}

function compareFlag(body, names) {
  if (body == null || typeof body !== 'object') return undefined;
  for (const name of names) {
    if (name in body) return body[name];
  }
  return undefined;
}

function compareBodyPassed(body) {
  const isTrue = (v) => v === true || v === 'true';
  return (
    isTrue(compareFlag(body, ['ok', ':ok'])) &&
    isTrue(compareFlag(body, ['equal?', ':equal?', 'equal']))
  );
}

async function captureCompare({ page, client, routeDir }) {
  try {
    const compareRes = await checkDataViaUi(page);
    writeJson(path.join(routeDir, 'compare.json'), httpResult(compareRes), fs);
    return compareRes;
  } catch (err) {
    const compareRes = await client.request('/download/compare', {
      method: 'POST',
      timeoutMs: 60_000,
    });
    writeJson(path.join(routeDir, 'compare.json'), httpResult(compareRes), fs);
    if (!compareRes.ok) {
      throw err;
    }
    return compareRes;
  }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfPaused();
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

function performanceEntryList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object' && Array.isArray(body.entries)) return body.entries;
  return [];
}

/**
 * Merge /debug/performance entries by id so dual exports keep api history
 * even after the JVM ring buffer (1000) rotates during api-v2.
 */
function loadSavedPerformanceEntries(routeDir) {
  try {
    const file = path.join(routeDir, 'performance.json');
    if (!fs.existsSync(file)) return [];
    return performanceEntryList(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

async function mergePerformanceCapture(client, routeDir, priorEntries = [], opts = {}) {
  const byId = new Map();
  for (const entry of priorEntries) {
    if (entry && entry.id != null) byId.set(entry.id, entry);
  }
  const perfRes = await client.request('/debug/performance', {
    method: 'GET',
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  const perfBody =
    perfRes.body && typeof perfRes.body === 'object'
      ? perfRes.body
      : { status: perfRes.status, body: perfRes.body };
  for (const entry of performanceEntryList(perfBody)) {
    if (entry && entry.id != null) byId.set(entry.id, entry);
  }
  const entries = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const merged =
    perfBody && typeof perfBody === 'object' && !Array.isArray(perfBody)
      ? { ...perfBody, entries }
      : { entries };
  if (opts.write !== false) {
    writeJson(path.join(routeDir, 'performance.json'), merged, fs);
  }
  return { ok: perfRes.ok, status: perfRes.status, entries, body: merged };
}

async function snapshotRouteProgress({ client, sente, routeDir, perfEntries = [] }) {
  try {
    writeJson(path.join(routeDir, 'state.json'), downloadSnapshot(sente?.getDb()), fs);
  } catch {
    /* ignore */
  }
  if (!client) return perfEntries;
  const prior =
    Array.isArray(perfEntries) && perfEntries.length > 0
      ? perfEntries
      : loadSavedPerformanceEntries(routeDir);
  try {
    const merged = await mergePerformanceCapture(client, routeDir, prior);
    return merged.entries;
  } catch {
    /* JVM may already be gone */
    return prior;
  }
}

function jvmListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function waitForBashVerdict(runDir) {
  const closePath = path.join(runDir, 'close-app');
  const keepPath = path.join(runDir, 'keep-app');
  while (true) {
    if (fs.existsSync(closePath)) return 'close';
    if (fs.existsSync(keepPath)) return 'keep';
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function main() {
  installPauseHandlers();
  loadRepoEnv(repoRoot);

  const madekUrl = requireEnv('MADEK_URL').replace(/\/+$/, '');
  const token = requireEnv('MADEK_TOKEN');
  const port = Number(requireEnv('MADEK_JVM_PORT'));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid MADEK_JVM_PORT: ${process.env.MADEK_JVM_PORT}`);
  }
  const password = process.env.MADEK_JVM_PASSWORD || 'secret';
  const runDir = path.resolve(requireEnv('ARTEFACT_RUN_DIR'));
  pauseRunDir = runDir;
  const appBin = path.resolve(requireEnv('ARTEFACT_APP_BIN'));
  const userDataDir = path.resolve(
    process.env.MADEK_USER_DATA_DIR || path.join(runDir, 'user-data')
  );
  const logFile = process.env.ARTEFACT_ELECTRON_LOG || path.join(runDir, 'electron.log');
  const routesFile = path.resolve(
    repoRoot,
    process.env.MADEK_ROUTES_FILE || 'tests/artefact/routes.txt'
  );
  const timeoutMs = Number(process.env.MADEK_DOWNLOAD_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid MADEK_DOWNLOAD_TIMEOUT_MS: ${process.env.MADEK_DOWNLOAD_TIMEOUT_MS}`);
  }
  if (!fs.existsSync(appBin)) {
    throw new Error(`Packaged app binary not found: ${appBin}`);
  }

  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  const metaPath = path.join(runDir, 'meta.json');
  const startedAt = process.env.ARTEFACT_STARTED_AT || isoNow();
  const meta = {
    runId: process.env.ARTEFACT_RUN_ID || path.basename(runDir),
    os: process.env.ARTEFACT_OS || process.platform,
    arch: process.env.ARTEFACT_ARCH || process.arch,
    zip: process.env.ARTEFACT_ZIP || null,
    madekUrl,
    startedAt,
    finishedAt: null,
    driver: 'playwright',
  };
  if (process.env.ARTEFACT_APP_VERSION) {
    meta.appVersion = process.env.ARTEFACT_APP_VERSION;
  }
  writeJson(metaPath, meta, fs);

  const exportDefaults = loadExportDefaults();
  const routes = parseRoutesFile(routesFile);
  if (!routes.length) {
    throw new Error(`No routes in ${routesFile} (blank lines and # comments are ignored)`);
  }
  meta.exportOptions = {
    recursive: exportDefaults.recursive,
    mediaFiles: exportDefaults.mediaFiles,
    prefix: exportDefaults.prefix || null,
    api: exportDefaults.api,
  };
  writeJson(metaPath, meta, fs);
  log(
    `export defaults recursive=${
      exportDefaults.recursive == null ? 'sets' : exportDefaults.recursive
    } media-files=${exportDefaults.mediaFiles} prefix=${exportDefaults.prefix || 'none'} api=${exportDefaults.api}`
  );

  const client = makeJvmClient(port, password);
  let app = null;
  let page = null;
  let sente = null;
  let failed = false;
  const failures = [];
  let thrown = null;

  const stopLogScrubber = startAppLogScrubber(userDataDir);
  try {
    log(`launching packaged app via Playwright: ${appBin}`);
    ({ app, page } = await launchPackagedApp({
      appBin,
      userDataDir,
      jvmPort: port,
      password,
      logFile,
    }));
    await waitForFrontReady(page);
    log(`waiting for JVM on 127.0.0.1:${port}`);
    await waitForPort(port, JVM_WAIT_MS);
    await waitForJvmHttp(client, JVM_WAIT_MS);

    log('UI connect with API token');
    const connectRes = await connectViaUi(page, madekUrl, token);
    writeJson(path.join(runDir, 'connect.json'), httpResult(connectRes), fs);
    const availability = availabilityOf(connectRes.body);
    if (!connectRes.ok) {
      throw new Error(`UI connect failed with HTTP ${connectRes.status}`);
    }
    if (!availabilityAllows(availability, exportDefaults.api)) {
      throw new Error(
        `UI connect availability is ${JSON.stringify(availability)} (need ${exportDefaults.api})`
      );
    }

    log(`UI set export API mode ${exportDefaults.api}`);
    await setExportApiMode(page, exportDefaults.api);
    await openExportPage(page);

    sente = await connectSente({
      port,
      authHeader: client.auth,
      log,
    });
    await waitUntil(() => sente.getDb(), 20_000, 'Sente initial db snapshot');

    const width = Math.max(2, String(routes.length).length);
    for (let i = 0; i < routes.length; i += 1) {
      const index = padIndex(i + 1, width);
      const route = routes[i];
      const entityUrl = joinMadekUrl(madekUrl, route.url);
      const options = resolveRouteOptions(route, exportDefaults, entityUrl);
      const slug = slugFromRoute(entityUrl);
      const routeDir = path.join(runDir, 'routes', `${index}-${slug}`);
      const downloadDir = path.join(routeDir, 'download');
      fs.mkdirSync(downloadDir, { recursive: true });
      writeJson(
        path.join(routeDir, 'options.json'),
        { ...options, api: exportDefaults.api },
        fs
      );
      log(
        `route ${index} ${entityUrl} recursive=${options.recursive} media-files=${options.mediaFiles} prefix=${options.prefix || 'none'}`
      );

      let routeFailed = false;
      let perfEntries = [];
      const failRoute = (msg) => {
        routeFailed = true;
        failed = true;
        failures.push(`${index}-${slug}: ${msg}`);
        log(`route ${index} failed: ${msg}`);
      };

      try {
        throwIfPaused();
        if (i > 0) {
          await backToStep1(page);
        }

        const clearPerf = await client.request('/debug/performance', { method: 'DELETE' });
        if (!clearPerf.ok) {
          log(`DELETE /debug/performance HTTP ${clearPerf.status}`);
        }

        const { resolveHttp, step1Res, startRes, perfEntries: wizardPerf } =
          await runExportWizardUi(page, {
            entityUrl,
            targetDir: downloadDir,
            routeDir,
            recursive: options.recursive,
            mediaFiles: options.mediaFiles,
            prefix: options.prefix,
            timeoutMs,
            client,
          });
        perfEntries = wizardPerf || [];
        if (!resolveHttp.ok) failRoute(`resolve-url HTTP ${resolveHttp.status}`);
        if (!step1Res.ok && !routeFailed) failRoute(`step1 HTTP ${step1Res.status}`);
        if (startRes.status !== 202 && !routeFailed) {
          failRoute(`POST /download HTTP ${startRes.status} (expected 202)`);
        }

        try {
          await waitUntil(
            () => downloadFinishedForTarget(sente.getDb(), downloadDir),
            15_000,
            `Sente download-finished for ${index} (target ${downloadDir})`
          );
        } catch (err) {
          if (!routeFailed) {
            failRoute(err.message || String(err));
          }
        }

        const db = sente.getDb();
        writeJson(path.join(routeDir, 'state.json'), downloadSnapshot(db), fs);
        const reason = downloadFailedReason(db);
        if (reason && !routeFailed) failRoute(reason);
        if (!downloadFinishedForTarget(db, downloadDir) && !routeFailed) {
          // Do not invent download-finished: the finished heading also appears
          // after mark-download-failed!, and a stale Sente snapshot from a prior
          // route can hide the current export's errors.
          failRoute(
            `Sente download-finished missing or stale for target ${downloadDir} (capture incomplete)`
          );
        }

        try {
          const merged = await mergePerformanceCapture(client, routeDir, perfEntries);
          perfEntries = merged.entries;
          if (!merged.ok && !routeFailed) {
            failRoute(`GET /debug/performance HTTP ${merged.status}`);
          }
          if (hasFailedMadekRequest(perfEntries) && !routeFailed) {
            failRoute('Madek request(s) failed (ERR, missing, or >= 400)');
          }
        } catch (err) {
          if (!routeFailed) {
            failRoute(`GET /debug/performance failed: ${err.message || err}`);
          }
        }

        if (exportDefaults.api === 'both') {
          const compareRes = await captureCompare({ page, client, routeDir });
          if (!compareRes.ok && !routeFailed) {
            failRoute(`UI Check data HTTP ${compareRes.status}`);
          } else if (!compareBodyPassed(compareRes.body) && !routeFailed) {
            failRoute('UI Check data reported ok/equal? not true (export trees differ)');
          }
        }
      } catch (err) {
        failRoute(err.message || String(err));
        await snapshotRouteProgress({ client, sente, routeDir, perfEntries });
        if (
          exportDefaults.api === 'both' &&
          downloadFinishedForTarget(sente?.getDb(), downloadDir) &&
          !fs.existsSync(path.join(routeDir, 'compare.json'))
        ) {
          try {
            await captureCompare({ page, client, routeDir });
          } catch {
            /* analyze reports missing compare.json if both UI and JVM compare fail */
          }
        }
        await page
          .screenshot({
            path: path.join(routeDir, 'failure.png'),
            fullPage: true,
          })
          .catch(() => {});
        if (isPauseRequested()) break;
      }
      if (isPauseRequested()) break;
      // Keep the failed export in the app for inspection; later routes would reset it.
      if (routeFailed) break;
    }
  } catch (err) {
    failed = true;
    thrown = err;
    failures.push(redactSecrets(String(err?.message || err), currentSecrets()));
    log(`capture failed: ${err?.message || err}`);
    if (page) {
      await page
        .screenshot({
          path: path.join(runDir, 'failure.png'),
          fullPage: true,
        })
        .catch(() => {});
    }
  } finally {
    try {
      if (sente) await sente.close();
    } catch {
      /* ignore */
    }
    if (isPauseRequested()) {
      failed = true;
      if (!failures.length) failures.push('capture paused');
    }
    meta.finishedAt = isoNow();
    writeJson(metaPath, meta, fs);
    redactRunDir(runDir);
    fs.writeFileSync(path.join(runDir, 'capture-status'), failed ? '1\n' : '0\n');
  }

  // Bash runs analyze next. Keep Playwright attached until that verdict so a
  // failed or paused run can leave the packaged app and JVM open for Debug inspection.
  const verdict = await waitForBashVerdict(runDir);
  if (verdict === 'keep' && app) {
    while (await jvmListening(port)) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    stopLogScrubber();
    process.exitCode = failed || thrown || isPauseRequested() ? 1 : 0;
    return;
  }
  if (app) {
    await closePackagedApp(app, client);
  } else {
    await client.request('/shutdown', { method: 'POST' }).catch(() => {});
  }
  stopLogScrubber();

  if (thrown) throw thrown;
  if (failed) {
    for (const line of failures) log(line);
    throw new Error(`${failures.length} route(s) failed`);
  }
  log(`capture complete: ${runDir}`);
}

function redactRunDir(runDir) {
  const secrets = currentSecrets();
  const skipDirs = new Set(['download', 'app']);
  const walk = (dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ELOOP')) continue;
        throw err;
      }
      if (st.isDirectory()) {
        if (dir === runDir && name === 'user-data') {
          walk(path.join(p, 'logs'));
          continue;
        }
        if (skipDirs.has(name)) continue;
        walk(p);
        continue;
      }
      if (st.isFile() && isTextLogName(name)) {
        try {
          fs.writeFileSync(p, redactText(fs.readFileSync(p, 'utf8'), secrets), 'utf8');
        } catch {
          /* leave unreadable files */
        }
        continue;
      }
      if (!st.isFile() || !name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const safe = redactSecrets(parsed, secrets);
        fs.writeFileSync(p, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
      } catch {
        /* leave non-json or vanished files */
      }
    }
  };
  walk(runDir);
}

main().catch((err) => {
  const msg = String(err?.stack || err?.message || err);
  const safe = redactSecrets(msg, currentSecrets());
  process.stderr.write(`[artefact-run] ERROR: ${safe}\n`);
  const runDir = process.env.ARTEFACT_RUN_DIR;
  if (runDir) {
    try {
      fs.writeFileSync(path.join(runDir, 'capture-status'), '1\n');
    } catch {
      /* bash falls back to the driver exit status */
    }
  }
  process.exit(1);
});
