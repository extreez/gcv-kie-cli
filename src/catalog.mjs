/**
 * Model and price catalog. CLI-CONTRACT v1 §8.
 *
 * The catalog is a CACHE, not runtime scraping. It is filled in three ways:
 *   1. `catalog refresh`  — machine-readable pull from kie.ai/market
 *   2. `catalog set`      — a single entry (used by the gcv-kie skill after the
 *                           agent has read docs.kie.ai)
 *   3. `catalog import`   — a batch from a JSON file
 *
 * A price we do not know is null. It is NEVER invented and NEVER guessed:
 * an estimate built on a made-up price is worse than no estimate at all.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { CATALOG_PATH, ensureHome, creditsToUsd, creditUsdRate, setConfigValue, SERVICE } from './config.mjs';
import { GcvError, validation } from './errors.mjs';

const TTL_DAYS = 7;

const SEED = JSON.parse(
  readFileSync(new URL('./models.seed.json', import.meta.url), 'utf8'),
);

export function load() {
  ensureHome();
  if (!existsSync(CATALOG_PATH)) {
    return { models: SEED.models, fetchedAt: null, ttlDays: TTL_DAYS, isStale: true, seeded: true };
  }
  try {
    const raw = JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));
    const fetchedAt = raw.fetchedAt || null;
    const ageDays = fetchedAt ? (Date.now() - Date.parse(fetchedAt)) / 86_400_000 : Infinity;
    return {
      models: raw.models || [],
      fetchedAt,
      ttlDays: TTL_DAYS,
      isStale: ageDays > TTL_DAYS,
      seeded: false,
    };
  } catch (e) {
    throw new GcvError('INTERNAL', `Catalog cache is corrupted (${CATALOG_PATH}): ${e.message}`);
  }
}

export function save(models, extra = {}) {
  ensureHome();
  const payload = {
    contract: '1',
    provider: 'kie',
    fetchedAt: new Date().toISOString(),
    ...extra,
    models,
  };
  writeFileSync(CATALOG_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

/** Normalises a model entry to the §8 contract shape. */
export function normalizeModel(m) {
  if (!m?.id) throw validation('Model entry has no id field');
  const credits = m.price?.credits ?? null;
  const creditsMax = m.price?.creditsMax ?? credits;
  return {
    id: String(m.id),
    provider: 'kie',
    type: m.type ?? null, // image | video | audio | text
    modes: m.modes ?? [],
    price: {
      unit: m.price?.unit ?? null, // per_image | per_second | per_video | per_million_tokens
      credits,
      creditsMax,
      usd: m.price?.usd ?? creditsToUsd(credits),
      usdMax: m.price?.usdMax ?? creditsToUsd(creditsMax),
      batch: m.price?.batch ?? 1,
      variants: m.price?.variants ?? (credits != null ? 1 : 0),
      // single — one exact price; range — depends on request params (resolution etc.)
      basis: m.price?.basis ?? (credits != null ? 'single' : null),
      // Surcharge for input images, when the service bills it separately
      inputSurcharge: m.price?.inputSurcharge ?? null,
    },
    priceVariants: m.priceVariants ?? null,
    limits: {
      maxRefs: m.limits?.maxRefs ?? null,
      maxPromptChars: m.limits?.maxPromptChars ?? null,
      aspectRatios: m.limits?.aspectRatios ?? null,
      maxDurationSec: m.limits?.maxDurationSec ?? null,
      resolutions: m.limits?.resolutions ?? null,
    },
    inputSchema: m.inputSchema ?? null,
    required: m.required ?? null,
    endpoint: m.endpoint ?? null,
    title: m.title ?? null,
    vendor: m.vendor ?? null,
    notes: m.notes ?? null,
    source: m.source ?? null,
    verified: m.verified === true,
    // fetchedAt — freshness of the PRICE (refreshed on every sync).
    // specFetchedAt — freshness of the SCHEMA (its own longer TTL, see registry.mjs).
    fetchedAt: m.fetchedAt ?? new Date().toISOString(),
    specFetchedAt: m.specFetchedAt ?? m.fetchedAt ?? null,
  };
}

export function list({ type, mode, query } = {}) {
  const cat = load();
  let models = cat.models.map(normalizeModel);
  if (type) models = models.filter((m) => m.type === type);
  if (mode) models = models.filter((m) => m.modes?.includes(mode));
  if (query) {
    const q = query.toLowerCase();
    models = models.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.notes || '').toLowerCase().includes(q),
    );
  }
  return {
    models,
    staleness: { fetchedAt: cat.fetchedAt, ttlDays: cat.ttlDays, isStale: cat.isStale, seeded: cat.seeded },
  };
}

export function show(id) {
  const { models, staleness } = list();
  const model = models.find((m) => m.id === id) || models.find((m) => m.id.endsWith(`/${id}`));
  if (!model) {
    throw validation(
      `Model "${id}" is not in the catalog. See what is available: gcv-kie catalog list\n` +
        `If the model is new, add it: gcv-kie catalog set --model ${id} --type image --credits N`,
    );
  }
  return { model, staleness };
}

/** Adds or updates a single entry. Returns the resulting record. */
export function upsert(entry) {
  const cat = load();
  const models = cat.seeded ? [...SEED.models] : [...cat.models];
  const norm = normalizeModel(entry);
  const i = models.findIndex((m) => m.id === norm.id);
  if (i >= 0) models[i] = { ...normalizeModel(models[i]), ...norm };
  else models.push(norm);
  save(models, { fetchedAt: cat.fetchedAt || new Date().toISOString() });
  return norm;
}

export function importModels(entries, { replace = false } = {}) {
  const cat = load();
  const base = replace ? [] : cat.seeded ? [...SEED.models] : [...cat.models];
  const byId = new Map(base.map((m) => [m.id, normalizeModel(m)]));
  for (const e of entries) {
    const norm = normalizeModel(e);
    byId.set(norm.id, { ...(byId.get(norm.id) || {}), ...norm });
  }
  const models = [...byId.values()];
  save(models);
  return { count: models.length, added: entries.length };
}

/**
 * The real catalog refresh from kie.ai machine-readable sources.
 * Assembly details live in registry.mjs. This module only saves and sets the rate.
 */
/**
 * Below which share of the previous catalog a result counts as degradation
 * rather than the usual fluctuation in model count. A rate limit or a temporary
 * failure on the docs.kie.ai side can drop the success rate of model-page
 * requests to nearly zero — buildCatalog() then honestly returns the little it
 * managed to get, but saving that as the new catalog is not acceptable: the user
 * would silently lose models that were in the cache a second ago.
 */
const DEGRADATION_RATIO = 0.5;
const DEGRADATION_MIN_PREVIOUS = 10;

export async function refresh({ timeoutMs = 30_000, onProgress, force = false } = {}) {
  const { buildCatalog } = await import('./registry.mjs');
  const previous = load();
  // Model schemas from the previous catalog are reused while within their TTL
  // (30 days) — the price is still refreshed in full on every run.
  const previousModels = force ? [] : previous.models;
  const built = await buildCatalog({ timeoutMs, onProgress, previousModels, force });

  const hadRealCatalog = !previous.seeded && previous.models.length >= DEGRADATION_MIN_PREVIOUS;
  const degraded = hadRealCatalog && built.models.length < previous.models.length * DEGRADATION_RATIO;

  if (degraded) {
    // Leave the old file completely alone — a stale but honest estimate beats a
    // suddenly empty catalog caused by a temporary source outage.
    return {
      updated: false,
      degraded: true,
      count: built.models.length,
      previousCount: previous.models.length,
      needsManual: false,
      stats: built.stats,
      hint:
        `This looks like a temporary source outage: only ${built.models.length} models ` +
        `parsed this time against ${previous.models.length} in the current catalog ` +
        `(${built.stats.specsParsed} of ${built.stats.registryPages} pages succeeded). ` +
        `The previous catalog was left unchanged. Try gcv-kie sync again later.`,
    };
  }

  save(built.models.map(normalizeModel), {
    refreshedFrom: 'api.kie.ai/client/v1/model-pricing + docs.kie.ai',
    stats: built.stats,
    creditRate: built.rate,
  });

  // The rate is derived from the pricing data, not eyeballed. It is written to
  // the config only if the user has not set their own — their choice wins.
  let rateApplied = null;
  if (built.rate?.rate && creditUsdRate() == null) {
    setConfigValue(`providers.${SERVICE}.creditUsd`, built.rate.rate);
    rateApplied = built.rate.rate;
  }

  return {
    updated: true,
    count: built.models.length,
    source: 'api.kie.ai/client/v1/model-pricing + docs.kie.ai/market',
    needsManual: false,
    stats: built.stats,
    rate: built.rate,
    rateApplied,
    unmatched: built.unmatched.slice(0, 50),
    failed: built.failed.slice(0, 20),
  };
}
