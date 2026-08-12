/**
 * Spend ledger and double-charge protection.
 *
 * ledger.jsonl is append-only — spend history must never be rewritten.
 * Idempotency guards against the most expensive class of mistakes: the agent
 * repeats a command after a dropped connection and pays twice.
 */

import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { LEDGER_PATH, IDEMPOTENCY_PATH, ensureHome, creditsToUsd } from './config.mjs';

export function record(entry) {
  ensureHome();
  const line = {
    ts: new Date().toISOString(),
    provider: 'kie',
    model: entry.model ?? null,
    taskId: entry.taskId ?? null,
    runId: entry.runId ?? null,
    state: entry.state ?? null,
    estCredits: entry.estCredits ?? null,
    creditsConsumed: entry.creditsConsumed ?? null,
    usd: entry.creditsConsumed != null ? creditsToUsd(entry.creditsConsumed) : null,
    prompt: entry.prompt ? String(entry.prompt).slice(0, 500) : null,
  };
  appendFileSync(LEDGER_PATH, JSON.stringify(line) + '\n', 'utf8');
  return line;
}

export function read({ since, runId, limit = 200 } = {}) {
  if (!existsSync(LEDGER_PATH)) return { entries: [], totals: emptyTotals() };
  const sinceTs = since ? Date.parse(since) : null;

  const entries = readFileSync(LEDGER_PATH, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter((e) => (sinceTs ? Date.parse(e.ts) >= sinceTs : true))
    .filter((e) => (runId ? e.runId === runId : true));

  const tail = entries.slice(-limit);
  const totals = tail.reduce((acc, e) => {
    acc.tasks += 1;
    acc.credits += e.creditsConsumed ?? 0;
    acc.usd += e.usd ?? 0;
    if (e.state === 'fail') acc.failed += 1;
    return acc;
  }, emptyTotals());
  totals.usd = Math.round(totals.usd * 1e6) / 1e6;

  return { entries: tail, totals };
}

const emptyTotals = () => ({ tasks: 0, credits: 0, usd: 0, failed: 0 });

/**
 * Deterministic serialisation: object keys are sorted recursively, at EVERY
 * level of nesting separately.
 *
 * This used to be `JSON.stringify(obj, Object.keys(obj).sort())` — the array
 * replacer of JSON.stringify acts as a key allowlist at ANY nesting level, not
 * just the top one. Fields of the nested input (prompt, aspect_ratio, ...) were
 * not in the ['count','input','model'] list and got silently dropped, so input
 * serialised as {} regardless of the prompt. As a result any two generations of
 * the same model with the same --count produced the SAME key, and
 * idempotencyKey returned somebody else's cached prompt. Confirmed by a live
 * test: two different prompts produced byte-identical serialisations.
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function idempotencyKey({ model, input, count = 1 }) {
  const payload = stableStringify({ model, input, count });
  return createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function readMap() {
  if (!existsSync(IDEMPOTENCY_PATH)) return {};
  try {
    return JSON.parse(readFileSync(IDEMPOTENCY_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function lookupIdempotent(key) {
  const map = readMap();
  const hit = map[key];
  if (!hit) return null;
  // Entries older than 24h are not reused: kie results are short-lived.
  if (Date.now() - Date.parse(hit.ts) > 86_400_000) return null;
  return hit;
}

export function rememberIdempotent(key, taskIds) {
  ensureHome();
  const map = readMap();
  map[key] = { taskIds, ts: new Date().toISOString() };

  // Keep the file from growing forever — retain the last 500 entries.
  const keys = Object.keys(map);
  if (keys.length > 500) {
    const sorted = keys.sort((a, b) => Date.parse(map[a].ts) - Date.parse(map[b].ts));
    for (const k of sorted.slice(0, keys.length - 500)) delete map[k];
  }
  writeFileSync(IDEMPOTENCY_PATH, JSON.stringify(map, null, 2) + '\n', 'utf8');
}
