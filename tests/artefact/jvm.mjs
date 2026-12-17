/**
 * JVM HTTP helpers (Basic Auth). Tokens are never logged.
 */

import { redactSecrets, currentSecrets } from './load-env.mjs';

export function jvmBasicAuthHeader(password) {
  const raw = `e2e:${password || 'secret'}`;
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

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
   * @param {RequestInit & { json?: unknown }} [opts]
   */
  async function request(pathname, opts = {}) {
    const headers = {
      Authorization: auth,
      Accept: 'application/json',
      ...(opts.headers || {}),
    };
    let body = opts.body;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }
    const res = await fetch(`${base}${pathname}`, {
      method: opts.method || 'GET',
      headers,
      body,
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
    try {
      const res = await client.request('/debug/performance', { method: 'GET' });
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
