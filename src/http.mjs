/**
 * HTTP layer: native fetch, exponential backoff, one place where errors are
 * interpreted. Only idempotent and explicitly retryable failures are retried.
 * POST /createTask is never retried automatically — that is where money is spent.
 */

import { fromHttp, fromNetwork, GcvError } from './errors.mjs';
import { debug, event } from './output.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string} url
 * @param {{method?: string, apiKey: string, body?: object, formData?: FormData,
 *          timeoutMs?: number, retries?: number, context?: string,
 *          model?: string}} opts model is passed on to the error builder, which
 *          words access failures differently when a specific model was involved.
 */
export async function request(url, opts) {
  const {
    method = 'GET',
    apiKey,
    body,
    formData,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 0,
    context = '',
    model,
  } = opts;

  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
  let payload;
  if (formData) {
    payload = formData; // the runtime sets Content-Type together with the boundary
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const backoff = Math.min(1000 * 2 ** (attempt - 1), 8000);
      event('retry', { attempt, max: retries, reason: lastError?.code || 'unknown', backoffMs: backoff });
      await sleep(backoff);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      debug(`${method} ${url}`);
      const res = await fetch(url, { method, headers, body: payload, signal: ac.signal });
      const text = await res.text();

      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // A non-JSON body is almost always an HTML error page or a proxy.
        if (!res.ok) {
          lastError = new GcvError('PROVIDER_ERROR', `kie.ai returned non-JSON (HTTP ${res.status})`, {
            providerCode: res.status,
            retryable: res.status >= 500,
            details: { bodyPreview: text.slice(0, 200) },
          });
          if (lastError.retryable && attempt < retries) continue;
          throw lastError;
        }
        throw new GcvError('PROVIDER_ERROR', 'kie.ai returned an unreadable response', {
          details: { bodyPreview: text.slice(0, 200) },
        });
      }

      // kie.ai puts a status code in the body even on HTTP 200 — check both levels.
      const bodyCode = json?.code;
      const bodyOk = bodyCode === undefined || bodyCode === 200 || json?.success === true;
      if (!res.ok || !bodyOk) {
        lastError = fromHttp(res.ok ? bodyCode : res.status, json, context, { model });
        if (lastError.retryable && attempt < retries) continue;
        throw lastError;
      }

      return json;
    } catch (err) {
      if (err instanceof GcvError) {
        if (err.retryable && attempt < retries) {
          lastError = err;
          continue;
        }
        throw err;
      }
      lastError = fromNetwork(err);
      if (attempt < retries) continue;
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new GcvError('INTERNAL', 'Request was not performed');
}

/** Downloads a binary file from a public URL (no Authorization header). */
export async function downloadTo(url, filePath, timeoutMs = 300_000) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) {
      throw new GcvError('PROVIDER_ERROR', `Could not download the result: HTTP ${res.status}`, {
        providerCode: res.status,
        retryable: res.status >= 500,
      });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, buf);
    return { path: filePath, bytes: buf.length };
  } catch (err) {
    if (err instanceof GcvError) throw err;
    throw fromNetwork(err);
  } finally {
    clearTimeout(timer);
  }
}
