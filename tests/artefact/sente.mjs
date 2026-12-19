/**
 * Sente 1.11 client for the packaged JVM /chsk endpoint.
 * Prefers WebSocket with Basic Auth headers (Node 22+); falls back to
 * long-poll GET /chsk when headers or the handshake fail.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { applyPatch } from './patch.mjs';
import { unpackSente, isHandshake } from './edn.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cookieHeader(jar) {
  const parts = [...jar.entries()].map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join('; ') : '';
}

function absorbCookies(jar, res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const fallback = res.headers.get('set-cookie');
  const list = raw.length ? raw : fallback ? [fallback] : [];
  for (const line of list) {
    const first = String(line).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}

function applySenteEvents(state, events) {
  const list = Array.isArray(events) ? events : [events];
  for (const ev of list) {
    if (!Array.isArray(ev) || ev.length === 0) continue;
    const [id, data] = ev;
    if (id === 'madek/db' && data && typeof data === 'object') {
      state.db = data;
    } else if (id === 'madek/patch' && data && typeof data === 'object') {
      const diff = data.diff !== undefined ? data.diff : data;
      state.db = applyPatch(state.db || {}, diff);
    } else if (id === 'madek/download-logs') {
      const logs = Array.isArray(data) ? data : [];
      const db = state.db && typeof state.db === 'object' ? state.db : {};
      const download = db.download && typeof db.download === 'object' ? db.download : {};
      state.db = { ...db, download: { ...download, logs } };
    }
  }
}

/** Unwrapped Sente package for `[:chsk/ws-pong]`, the reply newer Sente clients send to a server ping. */
export const WS_PONG = '-[:chsk/ws-pong]';

/** The pong to send for a packed server ping, or null for any other message. */
export function wsPongFor(packed) {
  try {
    return unpackSente(packed).clj === 'chsk/ws-ping' ? WS_PONG : null;
  } catch {
    return null;
  }
}

function handlePacked(state, packed) {
  const { clj } = unpackSente(packed);
  if (isHandshake(clj)) {
    state.handshake = clj;
    state.open = true;
    return { handshake: true };
  }
  if (clj === 'chsk/ws-ping' || clj === 'chsk/timeout' || clj === 'chsk/dummy-cb-200') {
    return { handshake: false };
  }
  applySenteEvents(state, clj);
  return { handshake: false };
}

/**
 * @param {{ port: number|string, authHeader: string, log?: (msg: string) => void }} opts
 */
export async function connectSente(opts) {
  const port = opts.port;
  const authHeader = opts.authHeader;
  const log = opts.log || (() => {});
  const clientId = randomUUID();
  const jar = new Map();
  const state = {
    db: null,
    open: false,
    handshake: null,
    transport: null,
    closed: false,
  };

  const headers = () => {
    const h = { Authorization: authHeader };
    const cookie = cookieHeader(jar);
    if (cookie) h.Cookie = cookie;
    return h;
  };

  const ajaxUrl = (extra = {}) => {
    const u = new URL(`http://127.0.0.1:${port}/chsk`);
    u.searchParams.set('client-id', clientId);
    u.searchParams.set('udt', String(Date.now()));
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));
    return u;
  };

  /** Active AJAX poll AbortController; aborted from close() so shutdown is prompt. */
  let activeAjaxAbort = null;

  async function ajaxGet(extra, timeoutMs) {
    const ac = new AbortController();
    activeAjaxAbort = ac;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(ajaxUrl(extra), {
        method: 'GET',
        headers: headers(),
        signal: ac.signal,
      });
      absorbCookies(jar, res);
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Sente GET /chsk HTTP ${res.status}`);
      }
      return text;
    } finally {
      clearTimeout(timer);
      if (activeAjaxAbort === ac) activeAjaxAbort = null;
    }
  }

  function abortActiveAjax() {
    if (!activeAjaxAbort) return;
    try {
      activeAjaxAbort.abort();
    } catch {
      /* ignore */
    }
  }

  async function packedFromMessage(ev) {
    const data = ev?.data;
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    if (typeof Blob !== 'undefined' && data instanceof Blob) return await data.text();
    return String(data ?? '');
  }

  /** Called when an established WebSocket closes without close() being requested. */
  async function tryWebSocket(onUnexpectedClose) {
    if (typeof WebSocket !== 'function') {
      throw new Error('WebSocket is not available');
    }
    const qs = new URLSearchParams({ 'client-id': clientId });
    const url = `ws://127.0.0.1:${port}/chsk?${qs.toString()}`;
    const wsHeaders = { Authorization: authHeader };
    const cookie = cookieHeader(jar);
    if (cookie) wsHeaders.Cookie = cookie;

    // Node's built-in (undici) WebSocket accepts `{ headers }` as the init object;
    // tests/artefact/review.test.mjs asserts this on the pinned Node.
    const ws = new WebSocket(url, { headers: wsHeaders });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('Sente WebSocket handshake timed out'));
      }, 10_000);

      const fail = (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      ws.addEventListener('error', (ev) => {
        if (!state.handshake) fail(new Error(ev?.message || 'WebSocket error'));
      });
      ws.addEventListener('close', () => {
        state.open = false;
        if (!state.handshake) fail(new Error('WebSocket closed before Sente handshake'));
        else if (!state.closed) onUnexpectedClose?.();
      });
      // Keep this listener for the socket lifetime so the :madek/db snapshot
      // that follows the handshake cannot be dropped between handlers.
      ws.addEventListener('message', (ev) => {
        packedFromMessage(ev)
          .then((packed) => {
            const pong = wsPongFor(packed);
            if (pong && ws.readyState === WebSocket.OPEN) ws.send(pong);
            handlePacked(state, packed);
            if (state.handshake) {
              clearTimeout(timer);
              resolve();
            }
          })
          .catch((err) => {
            log(`Sente WS unpack error: ${err.message || err}`);
            if (!state.handshake) fail(err);
          });
      });
    });

    state.transport = 'ws';
    return {
      close() {
        state.closed = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      },
    };
  }

  async function startAjax() {
    const handshakeText = await ajaxGet({ 'handshake?': 'true' }, 30_000);
    handlePacked(state, handshakeText);
    if (!state.handshake) {
      throw new Error('Sente AJAX handshake did not return :chsk/handshake');
    }
    state.transport = 'ajax';
    let stopped = false;
    const loop = (async () => {
      let backoff = 250;
      while (!stopped && !state.closed) {
        try {
          const text = await ajaxGet({}, 35_000);
          handlePacked(state, text);
          backoff = 250;
        } catch (err) {
          if (stopped || state.closed) break;
          log(`Sente AJAX poll error: ${err.message || err}`);
          await sleep(backoff);
          if (stopped || state.closed) break;
          backoff = Math.min(backoff * 2, 4_000);
          try {
            const text = await ajaxGet({ 'handshake?': 'true' }, 30_000);
            handlePacked(state, text);
          } catch (reErr) {
            if (stopped || state.closed) break;
            log(`Sente AJAX re-handshake error: ${reErr.message || reErr}`);
          }
        }
      }
    })();
    return {
      close() {
        stopped = true;
        state.closed = true;
        state.open = false;
        abortActiveAjax();
        return loop.catch(() => {});
      },
    };
  }

  let closer;
  let recovering = false;
  // This client does not reconnect a WebSocket; after an unexpected close it
  // continues over AJAX long-poll so captured state keeps following the JVM.
  async function recoverOverAjax() {
    if (state.closed || recovering) return;
    recovering = true;
    log('Sente WebSocket closed unexpectedly; continuing over AJAX long-poll');
    let backoff = 250;
    try {
      while (!state.closed) {
        try {
          state.handshake = null;
          const ajax = await startAjax();
          if (state.closed) await ajax.close();
          else closer = ajax;
          return;
        } catch (err) {
          if (state.closed) return;
          log(`Sente AJAX recovery failed, retrying: ${err.message || err}`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 4_000);
        }
      }
    } finally {
      recovering = false;
    }
  }

  try {
    closer = await tryWebSocket(() => {
      recoverOverAjax();
    });
    log('Sente connected over WebSocket');
  } catch (err) {
    log(`Sente WebSocket unavailable (${err.message || err}); falling back to AJAX long-poll`);
    closer = await startAjax();
    log('Sente connected over AJAX long-poll');
  }

  const deadline = Date.now() + 15_000;
  while (!state.db && Date.now() < deadline) {
    await sleep(50);
  }

  return {
    clientId,
    state,
    getDb() {
      return state.db;
    },
    transport() {
      return state.transport;
    },
    async close() {
      // closer may still be the WebSocket while AJAX recovery is handshaking.
      state.closed = true;
      abortActiveAjax();
      await closer.close();
    },
  };
}

export function downloadSnapshot(db) {
  const safe = db && typeof db === 'object' ? db : {};
  return {
    download: safe.download ?? null,
    connection: safe.connection ?? null,
  };
}

export function downloadFinished(db) {
  return Boolean(db?.download?.['download-finished']);
}

/**
 * True when Sente reports finished for this route's target directory.
 * Avoids accepting a previous route's stale download-finished snapshot.
 */
export function downloadFinishedForTarget(db, targetDir) {
  if (!downloadFinished(db)) return false;
  if (!targetDir) return false;
  const raw =
    db?.download?.['target-directory'] ??
    db?.download?.target_directory ??
    db?.download?.[':target-directory'];
  if (raw == null || raw === '') return false;
  try {
    return fs.realpathSync(String(raw)) === fs.realpathSync(String(targetDir));
  } catch {
    return false;
  }
}

export function downloadFailedReason(db) {
  const dl = db?.download;
  if (!dl || typeof dl !== 'object') return null;
  if (dl['download-cancelled']) return 'download cancelled';
  const err = dl.errors;
  if (err && typeof err === 'object' && (err['download-error'] || err.download_error)) {
    return String(err['download-error'] || err.download_error);
  }
  if (typeof err === 'string' && err) return err;
  return null;
}
