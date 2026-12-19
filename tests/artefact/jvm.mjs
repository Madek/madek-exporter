/**
 * JVM HTTP helpers (Basic Auth). Tokens are never logged.
 */

import { redactSecrets, currentSecrets } from './load-env.mjs';

export function jvmBasicAuthHeader(password) {
  const raw = `e2e:${password || 'secret'}`;
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

// Every JVM request is bounded; callers pass a smaller timeoutMs (their
// remaining deadline) and/or a signal to cancel sooner.
export const DEFAULT_JVM_REQUEST_TIMEOUT_MS = 30_000;

export function jvmBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * @param {string} port
 * @param {string} password
 */
export function makeJvmClient(port, password) {
  const auth = jvmBasicAuthHeader(password);
  const base = jvmBaseUrl(port);

  /**
   * @param {string} pathname
   * @param {RequestInit & { json?: unknown, timeoutMs?: number }} [opts]
   */
  async function request(pathname, opts = {}) {
    const {
      signal: outerSignal,
      timeoutMs = DEFAULT_JVM_REQUEST_TIMEOUT_MS,
      headers: extraHeaders,
      json,
      body: rawBody,
      method,
      ...rest
    } = opts;
    const headers = {
      Authorization: auth,
      Accept: 'application/json',
      ...(extraHeaders || {}),
    };
    let body = rawBody;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const ac = new AbortController();
    const onOuterAbort = () => ac.abort();
    if (outerSignal) {
      if (outerSignal.aborted) ac.abort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const limit =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_JVM_REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => ac.abort(), limit);
    try {
      const res = await fetch(`${base}${pathname}`, {
        ...rest,
        method: method || 'GET',
        headers,
        body,
        signal: ac.signal,
      });
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        body: parsed,
        text,
      };
    } finally {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }

  return { request, auth, base };
}

export function writeJson(filePath, data, fs) {
  const safe = redactSecrets(data, currentSecrets());
  fs.writeFileSync(filePath, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
}

export async function waitForPort(port, timeoutMs) {
  const net = await import('node:net');
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`JVM did not listen on port ${port} within ${timeoutMs}ms`));
        } else {
          setTimeout(tick, 250);
        }
      });
    };
    tick();
  });
}

export async function waitForJvmHttp(client, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    try {
      const res = await client.request('/debug/performance', {
        method: 'GET',
        timeoutMs: Math.min(remaining, 5_000),
      });
      if (res.status === 401) {
        throw new Error('JVM Basic Auth rejected (check MADEK_JVM_PASSWORD / MADEK_E2E)');
      }
      if (res.status > 0) return res;
    } catch (err) {
      lastErr = err;
      if (String(err?.message || err).includes('Basic Auth')) throw err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `JVM HTTP API not ready within ${timeoutMs}ms` + (lastErr ? `: ${lastErr.message || lastErr}` : '')
  );
}
