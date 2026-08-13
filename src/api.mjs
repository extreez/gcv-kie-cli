/**
 * Direct kie.ai calls. Nothing but HTTP and response normalisation.
 *
 * Verified against docs.kie.ai (August 2026):
 *   POST /api/v1/jobs/createTask       {model, input, callBackUrl?} → data.taskId
 *   GET  /api/v1/jobs/recordInfo       ?taskId= → data.{state,progress,creditsConsumed,resultJson}
 *   GET  /api/v1/chat/credit           → data: <credit amount>
 *   POST /api/file-stream-upload       multipart → data.downloadUrl (lives 3 days)
 */

import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { request } from './http.mjs';
import { BASE_URL } from './config.mjs';
import { GcvError } from './errors.mjs';

/** The upload host has historically differed — try the main one, then legacy. */
const UPLOAD_HOSTS = [() => BASE_URL(), () => 'https://kieai.redpandaai.co'];

export const TERMINAL_STATES = new Set(['success', 'fail']);
export const ACTIVE_STATES = new Set(['waiting', 'queuing', 'generating']);

export async function getCredits(apiKey, timeoutMs) {
  const json = await request(`${BASE_URL()}/api/v1/chat/credit`, {
    apiKey,
    timeoutMs,
    retries: 2,
    context: 'balance',
  });
  const credits = typeof json?.data === 'number' ? json.data : Number(json?.data?.credits ?? NaN);
  if (!Number.isFinite(credits)) {
    throw new GcvError('PROVIDER_ERROR', 'kie.ai returned the balance in an unexpected format', {
      details: { raw: json?.data },
    });
  }
  return credits;
}

/**
 * Task creation. NEVER retried automatically: this is where money is spent.
 * @returns {Promise<string>} taskId
 */
export async function createTask(apiKey, { model, input, callBackUrl }, timeoutMs) {
  const body = { model, input };
  if (callBackUrl) body.callBackUrl = callBackUrl;

  const json = await request(`${BASE_URL()}/api/v1/jobs/createTask`, {
    method: 'POST',
    apiKey,
    body,
    timeoutMs,
    retries: 0,
    context: `createTask ${model}`,
    // Lets the error builder tell "bad key" apart from "key without access to
    // this model" — kie.ai returns the same status for both.
    model,
  });

  const taskId = json?.data?.taskId ?? json?.data?.task_id ?? json?.taskId;
  if (!taskId) {
    throw new GcvError('PROVIDER_ERROR', 'kie.ai returned no taskId — task status is unknown', {
      details: { raw: json },
    });
  }
  return String(taskId);
}

/** Normalised task status. */
export async function getTask(apiKey, taskId, timeoutMs) {
  const json = await request(
    `${BASE_URL()}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
    { apiKey, timeoutMs, retries: 3, context: `recordInfo ${taskId}` },
  );
  const d = json?.data ?? {};

  let result = null;
  if (d.resultJson) {
    try {
      result = typeof d.resultJson === 'string' ? JSON.parse(d.resultJson) : d.resultJson;
    } catch {
      result = { raw: d.resultJson };
    }
  }

  return {
    taskId: String(d.taskId ?? taskId),
    model: d.model ?? null,
    state: d.state ?? 'waiting',
    progress: typeof d.progress === 'number' ? d.progress : null,
    creditsConsumed: typeof d.creditsConsumed === 'number' ? d.creditsConsumed : null,
    failCode: d.failCode || null,
    failMsg: d.failMsg || null,
    costTimeMs: typeof d.costTime === 'number' ? d.costTime : null,
    createTime: d.createTime ?? null,
    completeTime: d.completeTime ?? null,
    resultUrls: extractUrls(result),
    result,
  };
}

/** Model families place URLs differently — collect every known shape. */
function extractUrls(result) {
  if (!result) return [];
  const urls = [];
  const push = (v) => {
    if (typeof v === 'string' && /^https?:\/\//.test(v)) urls.push(v);
  };
  const walkKeys = ['resultUrls', 'result_urls', 'urls', 'imageUrls', 'videoUrl', 'audioUrl', 'url'];
  for (const k of walkKeys) {
    const v = result[k];
    if (Array.isArray(v)) v.forEach(push);
    else push(v);
  }
  if (!urls.length) {
    // Last resort: walk the tree and collect anything that looks like a link.
    const seen = new Set();
    const walk = (node, depth = 0) => {
      if (depth > 6 || node == null || seen.has(node)) return;
      if (typeof node === 'object') {
        seen.add(node);
        for (const v of Object.values(node)) walk(v, depth + 1);
      } else push(node);
    };
    walk(result);
  }
  return [...new Set(urls)];
}

/**
 * Uploads a local file. Returns a public URL (lives 3 days).
 * kie takes references as links only — a local path is not accepted.
 */
export async function uploadFile(apiKey, filePath, { uploadPath = 'gcv/uploads', timeoutMs } = {}) {
  const buf = await readFile(filePath);
  const name = basename(filePath);

  let lastErr;
  for (const host of UPLOAD_HOSTS) {
    const form = new FormData();
    form.append('file', new Blob([buf]), name);
    form.append('uploadPath', uploadPath);
    form.append('fileName', name);
    try {
      const json = await request(`${host()}/api/file-stream-upload`, {
        method: 'POST',
        apiKey,
        formData: form,
        timeoutMs: timeoutMs ?? 180_000,
        retries: 1,
        context: `upload ${name}`,
      });
      const url = json?.data?.downloadUrl ?? json?.data?.url;
      if (!url) throw new GcvError('PROVIDER_ERROR', 'Upload succeeded but no URL came back');
      return {
        url,
        fileName: json?.data?.fileName ?? name,
        bytes: json?.data?.fileSize ?? buf.length,
        mimeType: json?.data?.mimeType ?? null,
        expiresInDays: 3,
      };
    } catch (err) {
      lastErr = err;
      // Switch hosts only when this looks like "no such endpoint here".
      if (err.code === 'AUTH' || err.code === 'INSUFFICIENT_FUNDS') throw err;
    }
  }
  throw lastErr;
}
