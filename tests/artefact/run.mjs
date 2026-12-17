#!/usr/bin/env node
/**
 * Drive the packaged Madek Exporter JVM HTTP API + Sente state for live
 * artefact tests. Writes capture files under ARTEFACT_RUN_DIR.
 *
 * Required env: MADEK_URL, MADEK_TOKEN, MADEK_JVM_PORT, ARTEFACT_RUN_DIR
 * Optional: MADEK_ROUTES_FILE, MADEK_DOWNLOAD_TIMEOUT_MS, MADEK_JVM_PASSWORD
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRepoEnv, redactSecrets, currentSecrets } from './load-env.mjs';
import {
  makeJvmClient,
  waitForPort,
  waitForJvmHttp,
  writeJson,
} from './jvm.mjs';
import {
  connectSente,
  downloadSnapshot,
  downloadFinished,
  downloadFailedReason,
} from './sente.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const JVM_WAIT_MS = 150_000;

function log(msg) {
  process.stderr.write(`[artefact-run] ${msg}\n`);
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

function parseRoutesFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`routes file not found: ${filePath}`);
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const routes = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    routes.push(trimmed);
  }
  return routes;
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

function isSetEntity(resolveBody, routeUrl) {
  const t = resolveBody && typeof resolveBody === 'object' ? resolveBody['entity-type'] : null;
  if (t === 'set' || t === 'collection') return true;
  try {
    const p = new URL(routeUrl).pathname;
    return /^\/sets\//.test(p);
  } catch {
    return /\/sets\//.test(String(routeUrl));
  }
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

async function shutdownJvm(client) {
  try {
    await client.request('/shutdown', { method: 'POST' });
  } catch {
    /* JVM may already be gone */
  }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

async function main() {
  loadRepoEnv(repoRoot);

  const madekUrl = requireEnv('MADEK_URL').replace(/\/+$/, '');
  requireEnv('MADEK_TOKEN');
  const port = Number(requireEnv('MADEK_JVM_PORT'));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid MADEK_JVM_PORT: ${process.env.MADEK_JVM_PORT}`);
  }
  const password = process.env.MADEK_JVM_PASSWORD || 'secret';
  const runDir = path.resolve(requireEnv('ARTEFACT_RUN_DIR'));
  const routesFile = path.resolve(
    repoRoot,
    process.env.MADEK_ROUTES_FILE || 'tests/artefact/routes.txt'
  );
  const timeoutMs = Number(process.env.MADEK_DOWNLOAD_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid MADEK_DOWNLOAD_TIMEOUT_MS: ${process.env.MADEK_DOWNLOAD_TIMEOUT_MS}`);
  }

  fs.mkdirSync(runDir, { recursive: true });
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
  };
  if (process.env.ARTEFACT_APP_VERSION) {
    meta.appVersion = process.env.ARTEFACT_APP_VERSION;
  }
  writeJson(metaPath, meta, fs);

  const routes = parseRoutesFile(routesFile);
  if (!routes.length) {
    throw new Error(`No routes in ${routesFile} (blank lines and # comments are ignored)`);
  }

  const client = makeJvmClient(port, password);
  let sente = null;
  let failed = false;
  const failures = [];

  try {
    log(`waiting for JVM on 127.0.0.1:${port}`);
    await waitForPort(port, JVM_WAIT_MS);
    await waitForJvmHttp(client, JVM_WAIT_MS);

    log('POST /connect api-mode=both');
    const connectRes = await client.request('/connect', {
      method: 'POST',
      json: {
        url: madekUrl,
        'api-token': process.env.MADEK_TOKEN,
        'sign-in-method': 'token',
        'api-mode': 'both',
      },
    });
    writeJson(path.join(runDir, 'connect.json'), httpResult(connectRes), fs);

    const availability = availabilityOf(connectRes.body);
    if (!connectRes.ok) {
      throw new Error(`POST /connect failed with HTTP ${connectRes.status}`);
    }
    if (availability !== 'both') {
      throw new Error(
        `POST /connect availability is ${JSON.stringify(availability)} (need both)`
      );
    }
    const apiMode = connectRes.body && typeof connectRes.body === 'object'
      ? String(connectRes.body['api-mode'] ?? '').replace(/^:/, '')
      : '';
    if (apiMode && apiMode !== 'both') {
      log(`connect api-mode is ${apiMode}; PATCH /connect/api-mode both`);
      const modeRes = await client.request('/connect/api-mode', {
        method: 'PATCH',
        json: { 'api-mode': 'both' },
      });
      if (!modeRes.ok) {
        throw new Error(`PATCH /connect/api-mode failed with HTTP ${modeRes.status}`);
      }
    }

    sente = await connectSente({
      port,
      authHeader: client.auth,
      log,
    });
    await waitUntil(() => sente.getDb(), 20_000, 'Sente initial db snapshot');

    const width = Math.max(2, String(routes.length).length);
    for (let i = 0; i < routes.length; i += 1) {
      const index = padIndex(i + 1, width);
      const entityUrl = joinMadekUrl(madekUrl, routes[i]);
      const slug = slugFromRoute(entityUrl);
      const routeDir = path.join(runDir, 'routes', `${index}-${slug}`);
      const downloadDir = path.join(routeDir, 'download');
      fs.mkdirSync(downloadDir, { recursive: true });
      log(`route ${index} ${entityUrl}`);

      let routeFailed = false;
      const failRoute = (msg) => {
        routeFailed = true;
        failed = true;
        failures.push(`${index}-${slug}: ${msg}`);
        log(`route ${index} failed: ${msg}`);
      };

      try {
        const resolveRes = await client.request('/download/resolve-url', {
          method: 'POST',
          json: { url: entityUrl },
        });
        writeJson(path.join(routeDir, 'resolve.json'), httpResult(resolveRes), fs);
        if (!resolveRes.ok) {
          failRoute(`resolve-url HTTP ${resolveRes.status}`);
        }

        const resolveBody =
          resolveRes.body && typeof resolveRes.body === 'object' ? resolveRes.body : {};
        const uuidUrl = resolveBody['uuid-url'] || entityUrl;
        const speaking = Boolean(resolveBody.speaking);

        const step1Res = await client.request('/download/step1', {
          method: 'POST',
          json: {
            url: uuidUrl,
            'uuid-url': uuidUrl,
            'speaking-url': speaking ? entityUrl : undefined,
            'target-directory': downloadDir,
          },
        });
        writeJson(path.join(routeDir, 'step1.json'), httpResult(step1Res), fs);
        if (!step1Res.ok && !routeFailed) {
          failRoute(`step1 HTTP ${step1Res.status}`);
        }

        const recursive = isSetEntity(resolveBody, uuidUrl);
        const patchRes = await client.request('/download', {
          method: 'PATCH',
          json: {
            recursive,
            'step2-completed': true,
          },
        });
        if (!patchRes.ok && !routeFailed) {
          failRoute(`PATCH /download HTTP ${patchRes.status}`);
        }

        const clearPerf = await client.request('/debug/performance', { method: 'DELETE' });
        if (!clearPerf.ok) {
          log(`DELETE /debug/performance HTTP ${clearPerf.status}`);
        }

        const beforeGen = sente.getDb()?.download?.['download-generation'];
        const startRes = await client.request('/download', { method: 'POST' });
        if (startRes.status !== 202 && !routeFailed) {
          failRoute(`POST /download HTTP ${startRes.status} (expected 202)`);
        }

        try {
          await waitUntil(() => {
            const db = sente.getDb();
            if (!db?.download) return false;
            const gen = db.download['download-generation'];
            if (beforeGen != null && gen != null && gen === beforeGen && !downloadFinished(db)) {
              return false;
            }
            return downloadFinished(db);
          }, timeoutMs, `download-finished for ${index}`);
        } catch (err) {
          failRoute(err.message || String(err));
          await client.request('/download/cancel', { method: 'POST' }).catch(() => {});
          await new Promise((r) => setTimeout(r, 1000));
        }

        const db = sente.getDb();
        writeJson(path.join(routeDir, 'state.json'), downloadSnapshot(db), fs);

        const reason = downloadFailedReason(db);
        if (reason && !routeFailed) failRoute(reason);
        if (!downloadFinished(db) && !routeFailed) {
          failRoute('download did not finish');
        }

        const perfRes = await client.request('/debug/performance', { method: 'GET' });
        const perfBody =
          perfRes.body && typeof perfRes.body === 'object'
            ? perfRes.body
            : { status: perfRes.status, body: perfRes.body };
        writeJson(path.join(routeDir, 'performance.json'), perfBody, fs);
        if (!perfRes.ok && !routeFailed) {
          failRoute(`GET /debug/performance HTTP ${perfRes.status}`);
        }

        const compareRes = await client.request('/download/compare', { method: 'POST' });
        writeJson(path.join(routeDir, 'compare.json'), httpResult(compareRes), fs);
        if (!compareRes.ok && !routeFailed) {
          failRoute(`POST /download/compare HTTP ${compareRes.status}`);
        }
      } catch (err) {
        failRoute(err.message || String(err));
        try {
          writeJson(
            path.join(routeDir, 'state.json'),
            downloadSnapshot(sente?.getDb()),
            fs
          );
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    try {
      if (sente) await sente.close();
    } catch {
      /* ignore */
    }
    await shutdownJvm(client);
    meta.finishedAt = isoNow();
    writeJson(metaPath, meta, fs);
    // Final redaction sweep in case a JVM body echoed a secret under an unexpected key.
    redactRunDir(runDir);
  }

  if (failed) {
    for (const line of failures) log(line);
    throw new Error(`${failures.length} route(s) failed`);
  }
  log(`capture complete: ${runDir}`);
}

function redactRunDir(runDir) {
  const secrets = currentSecrets();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        if (name === 'download' || name === 'app') continue;
        walk(p);
        continue;
      }
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const safe = redactSecrets(parsed, secrets);
        fs.writeFileSync(p, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
      } catch {
        /* leave non-json */
      }
    }
  };
  walk(runDir);
}

main().catch((err) => {
  const msg = String(err?.stack || err?.message || err);
  const safe = redactSecrets(msg, currentSecrets());
  process.stderr.write(`[artefact-run] ERROR: ${safe}\n`);
  process.exit(1);
});
