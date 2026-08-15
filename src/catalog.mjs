/**
 * Model and price catalog. CLI-CONTRACT v1 §8.
 *
 * The catalog is a CACHE, not runtime scraping. It is filled in three ways:
 *   1. `catalog refresh`  — machine-readable pull from kie.ai/market
 *   2. `catalog set`      — a single entry (used by the gcv-kie skill after the
 *                           agent has read docs.kie.ai)
 *   3. `catalog import`   — a batch from a JSON file
 *
 * (1) and (2)+(3) land in DIFFERENT files, and that split is the point. The
 * fetched catalog is a cache: `refresh` rewrites it whole, because anything that
 * survived a rewrite would be a price nobody can vouch for any more. Hand-entered
 * models are not a cache — they are user data, typed precisely because kie.ai's
 * machine-readable sources do not carry that model. Keeping them in the same file
 * meant every `sync` silently deleted them.
 *
 * A price we do not know is null. It is NEVER invented and NEVER guessed:
 * an estimate built on a made-up price is worse than no estimate at all.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CATALOG_PATH, CACHE_DIR, ensureHome, creditsToUsd, creditUsdRate, setConfigValue, SERVICE } from './config.mjs';
import { GcvError, validation } from './errors.mjs';
import { refLimits, resolveInputFiles, normalizeSchemaKeys } from './registry.mjs';

const TTL_DAYS = 7;

/**
 * Models entered by hand. Never touched by `refresh`. The MCP server keeps the
 * same file under the same name, for the same reason.
 */
const OVERRIDES_PATH = join(CACHE_DIR, 'overrides.json');

/**
 * Models the user has switched off. A separate file from overrides.json because
 * it answers a different question: overrides say what a model IS, this says
 * whether it may be used at all. Both survive `refresh` for the same reason —
 * they are decisions, not fetched data.
 */
const DISABLED_PATH = join(CACHE_DIR, 'disabled.json');

const SEED = JSON.parse(
  readFileSync(new URL('./models.seed.json', import.meta.url), 'utf8'),
);

/** @returns {Record<string, object>} manual entries keyed by model id */
export function readOverrides() {
  if (!existsSync(OVERRIDES_PATH)) return {};
  try {
    const raw = JSON.parse(readFileSync(OVERRIDES_PATH, 'utf8'));
    return raw?.models ?? raw ?? {};
  } catch (e) {
    throw new GcvError('INTERNAL', `Manual model file is corrupted (${OVERRIDES_PATH}): ${e.message}`);
  }
}

function writeOverrides(manual) {
  ensureHome();
  writeFileSync(OVERRIDES_PATH, JSON.stringify(manual, null, 2) + '\n', 'utf8');
}

/** @returns {Set<string>} ids the user has switched off */
export function readDisabled() {
  if (!existsSync(DISABLED_PATH)) return new Set();
  try {
    const raw = JSON.parse(readFileSync(DISABLED_PATH, 'utf8'));
    return new Set(Array.isArray(raw) ? raw : raw?.models ?? []);
  } catch (e) {
    throw new GcvError('INTERNAL', `Disabled-model file is corrupted (${DISABLED_PATH}): ${e.message}`);
  }
}

/**
 * Switches a model on or off. Works on any id, including one not in the catalog
 * yet: switching off a model before the sync that introduces it is a legitimate
 * thing to want, and refusing would just make the guard useless when it matters.
 *
 * @returns {{model: string, disabled: boolean, changed: boolean}}
 */
export function setEnabled(id, enabled) {
  ensureHome();
  const disabled = readDisabled();
  const had = disabled.has(id);
  if (enabled) disabled.delete(id);
  else disabled.add(id);
  writeFileSync(DISABLED_PATH, JSON.stringify({ models: [...disabled] }, null, 2) + '\n', 'utf8');
  return { model: id, disabled: !enabled, changed: had === enabled };
}

/**
 * Throws when the model is switched off. Called before anything that would use
 * it for real — the point of the switch is that `generate` stops, not that the
 * model merely disappears from a listing.
 */
export function assertEnabled(id) {
  if (!readDisabled().has(id)) return;
  throw validation(
    `Model "${id}" is switched off in this installation and will not be called.\n` +
      `Switch it back on: gcv-kie catalog enable ${id}`,
  );
}

/**
 * Manual entries win over fetched ones: the user typed those values on purpose,
 * and a sync must not quietly undo that. The cost of that rule is that a
 * hand-entered price keeps shadowing the live one until `catalog unset` removes
 * it — so merged entries carry manual:true, and `sync` names the ones now
 * shadowing a model kie.ai publishes itself.
 */
function mergeManual(models, manual) {
  const ids = Object.keys(manual);
  if (!ids.length) return models;
  const byId = new Map(models.map((m) => [m.id, m]));
  for (const id of ids) byId.set(id, { ...(byId.get(id) ?? {}), ...manual[id], manual: true });
  return [...byId.values()];
}

const shadowedBy = (models, manual) => models.filter((m) => manual[m.id]).map((m) => m.id);

/**
 * @param {{overrides?: boolean}} [opts] overrides:false returns the fetched
 * catalog alone — used by `refresh`, which compares its result against what the
 * SOURCE gave last time, not against what the user added on top.
 */
export function load({ overrides = true } = {}) {
  ensureHome();
  const manual = overrides ? readOverrides() : {};
  const off = readDisabled();
  // Marked, never dropped: `show` must still find a switched-off model, or there
  // would be no way to look at one before deciding to switch it back on.
  const mark = (models) => models.map((m) => (off.has(m.id) ? { ...m, disabled: true } : m));

  if (!existsSync(CATALOG_PATH)) {
    return {
      models: mark(mergeManual(SEED.models, manual)),
      fetchedAt: null,
      ttlDays: TTL_DAYS,
      isStale: true,
      seeded: true,
      disabled: [...off],
      manual: Object.keys(manual).length,
      shadowed: shadowedBy(SEED.models, manual),
    };
  }
  try {
    const raw = JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));
    const fetchedAt = raw.fetchedAt || null;
    const ageDays = fetchedAt ? (Date.now() - Date.parse(fetchedAt)) / 86_400_000 : Infinity;
    const fetched = raw.models || [];
    return {
      models: mark(mergeManual(fetched, manual)),
      fetchedAt,
      ttlDays: TTL_DAYS,
      isStale: ageDays > TTL_DAYS,
      seeded: false,
      disabled: [...off],
      manual: Object.keys(manual).length,
      shadowed: shadowedBy(fetched, manual),
    };
  } catch (e) {
    if (e instanceof GcvError) throw e;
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
  // The stored schema is the request format, so the stray space two docs pages
  // put in a property name is dropped here as well as at parse time — an entry
  // written by an older version must not keep offering a phantom second field.
  const schema = normalizeSchemaKeys(m.inputSchema) ?? null;
  // A catalog written before `refField` (0.3.0) or `inputFiles` (0.4.0) existed
  // still carries the schema both are derived from, so they are re-derived on
  // read rather than demanding a re-sync. Nothing is invented here: the answer
  // comes from the stored schema.
  const derivedRefs = refLimits(schema ?? {});
  const refField = m.limits?.refField ?? derivedRefs.refField;
  // A list written by 0.4.0 holds video and audio but no images, so it can name
  // no home for the refField above — the one state the pointer and the list must
  // never be in. resolveInputFiles repairs that from the stored schema, and it is
  // the same call `generate` makes, so the two cannot answer differently.
  const files = resolveInputFiles({ ...m.limits, refField }, schema);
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
      // Which input field takes reference images, null when the model takes
      // none. This — not maxRefs — is the answer to "does it accept refs":
      // maxRefs null means "no limit declared" for a model that does accept them.
      refField,
      maxRefs: m.limits?.maxRefs ?? derivedRefs.maxRefs,
      // Every file input the model has: [{name, kind, maxItems, role}], empty
      // when it takes none. A list rather than a field per kind, so a new kind
      // needs no new field in the contract. `refField` above is not a second
      // answer beside it — it is the name of the entry marked role "primary".
      inputFiles: files,
      maxPromptChars: m.limits?.maxPromptChars ?? null,
      aspectRatios: m.limits?.aspectRatios ?? null,
      maxDurationSec: m.limits?.maxDurationSec ?? null,
      resolutions: m.limits?.resolutions ?? null,
    },
    inputSchema: schema,
    required: m.required ?? null,
    endpoint: m.endpoint ?? null,
    title: m.title ?? null,
    vendor: m.vendor ?? null,
    notes: m.notes ?? null,
    source: m.source ?? null,
    verified: m.verified === true,
    // Switched off by the user — listings skip it and generate refuses it.
    disabled: m.disabled === true,
    // Entered by hand rather than fetched — lives in overrides.json and survives sync.
    manual: m.manual === true,
    // Read off a docs page by `catalog add` rather than typed by a person. Such
    // an entry is a stopgap until `sync` reaches that model on its own, and
    // retires itself once it does — see refresh().
    fromDocs: m.fromDocs === true,
    // fetchedAt — freshness of the PRICE (refreshed on every sync).
    // specFetchedAt — freshness of the SCHEMA (its own longer TTL, see registry.mjs).
    fetchedAt: m.fetchedAt ?? new Date().toISOString(),
    specFetchedAt: m.specFetchedAt ?? m.fetchedAt ?? null,
    // Which parser version read the schema. Kept so the next sync knows whether
    // the cached parse is still trustworthy — see SPEC_PARSER in registry.mjs.
    specParser: m.specParser ?? null,
  };
}

/** @param {{includeDisabled?: boolean}} [opts] switched-off models are hidden by default */
export function list({ type, mode, query, includeDisabled = false } = {}) {
  const cat = load();
  let models = cat.models.map(normalizeModel);
  const hidden = includeDisabled ? 0 : models.filter((m) => m.disabled).length;
  if (!includeDisabled) models = models.filter((m) => !m.disabled);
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
    hiddenDisabled: hidden,
    staleness: { fetchedAt: cat.fetchedAt, ttlDays: cat.ttlDays, isStale: cat.isStale, seeded: cat.seeded },
  };
}

export function show(id) {
  // Deliberately includes switched-off models: `show` is how you inspect one
  // before switching it back on, and "not in the catalog" would be a lie here.
  const { models, staleness } = list({ includeDisabled: true });
  const model = models.find((m) => m.id === id) || models.find((m) => m.id.endsWith(`/${id}`));
  if (!model) {
    throw validation(
      `Model "${id}" is not in the catalog. See what is available: gcv-kie catalog list\n` +
        `If the model is new, add it: gcv-kie catalog set --model ${id} --type image --credits N`,
    );
  }
  return { model, staleness };
}

/** Adds or updates a manual entry. Returns the resulting record. */
export function upsert(entry) {
  const norm = normalizeModel({ ...entry, manual: true });
  const manual = readOverrides();
  manual[norm.id] = manual[norm.id] ? { ...manual[norm.id], ...norm } : norm;
  writeOverrides(manual);
  return norm;
}

/**
 * Drops a manual entry. After this the model is whatever kie.ai says about it —
 * or gone from the catalog, if kie.ai says nothing.
 *
 * @returns {boolean} false when there was no such entry to remove
 */
export function unset(id) {
  const manual = readOverrides();
  if (!manual[id]) return false;
  delete manual[id];
  writeOverrides(manual);
  return true;
}

/** @param {{replace?: boolean}} [opts] replace:true discards the existing manual entries first */
export function importModels(entries, { replace = false } = {}) {
  const manual = replace ? {} : readOverrides();
  for (const e of entries) {
    const norm = normalizeModel({ ...e, manual: true });
    manual[norm.id] = manual[norm.id] ? { ...manual[norm.id], ...norm } : norm;
  }
  writeOverrides(manual);
  return { manual: Object.keys(manual).length, added: entries.length, count: load().models.length };
}

/**
 * Adds ONE model from its documentation page.
 *
 * The point of this command is that nothing is typed by a human or a model: the
 * page goes through the same `parseModelPage()` the full sync uses, so the slug,
 * the input schema and the limits are read from kie.ai's own OpenAPI block, and
 * the price is taken from the live price list. `catalog set` remains available
 * for the case this cannot cover — but there the numbers come from a person, and
 * that difference is the whole reason this exists.
 *
 * The result is stored as a manual entry, because a page missing from
 * `llms.txt` will not come back on the next sync — see the module comment.
 *
 * @param {string} ref documentation URL, a kie.ai model link, or a bare slug
 */
export async function addFromDocs(ref, { timeoutMs = 30_000 } = {}) {
  const { fetchModelSpecs, fetchPricing, fetchRegistry, classifyPrice, slugFromAnchor } =
    await import('./registry.mjs');

  const { url, expectSlug } = await resolveDocsUrl(ref, {
    timeoutMs, fetchRegistry, fetchModelSpecs, slugFromAnchor,
  });
  const page = { url, title: ref, group: null, description: null, isMarket: true };

  const { specs, failed } = await fetchModelSpecs([page], { timeoutMs, force: true });
  if (!specs.length) {
    throw validation(
      `No OpenAPI block could be read from ${url}` +
        (failed[0]?.reason ? ` (${failed[0].reason})` : '') +
        `.\nThat page does not describe a model in machine-readable form. Either point at the ` +
        `model's own docs page, or enter it by hand: gcv-kie catalog set --model <id> --type image --credits N`,
    );
  }
  const spec = specs[0];

  // Last line of defence: the page must describe the model that was asked for.
  // Storing one model's schema under another's id is worse than adding nothing.
  if (expectSlug && spec.slug !== expectSlug) {
    throw validation(
      `${url} describes "${spec.slug}", not "${expectSlug}" — refusing to store one model under another's name.\n` +
        `Pass that model's own docs page if you know it.`,
    );
  }

  // Price: the same live list sync uses, filtered down to this slug only.
  const pricing = await fetchPricing({ timeoutMs });
  const rows = pricing.rows.filter((r) => r.slug === spec.slug);

  const model = {
    id: spec.slug,
    provider: 'kie',
    type: spec.type,
    modes: spec.modes,
    price: { unit: null, credits: null, usd: null, variants: 0, basis: null },
    priceVariants: rows.map((r) => ({
      variant: r.variant, credits: r.credits, unit: r.unit,
      unitRaw: r.unitRaw, batch: r.batch, usd: r.usd,
    })),
    limits: spec.limits,
    inputSchema: spec.inputSchema,
    required: spec.required,
    endpoint: spec.endpoint,
    notes: spec.notes,
    title: spec.title,
    vendor: rows[0]?.vendor ?? null,
    source: spec.source,
    verified: true,
    fromDocs: true,
    specParser: spec.specParser,
  };
  classifyPrice(model);

  const saved = upsert(model);
  return {
    model: saved,
    url,
    priceRows: rows.length,
    // No price is not a failure: the model is usable, `estimate` will just
    // refuse to guess. Saying so plainly beats inventing a number.
    priced: saved.price.credits != null,
  };
}

/**
 * Turns a URL or a bare slug into a docs.kie.ai markdown URL.
 *
 * @returns {Promise<{url: string, expectSlug: string|null}>} expectSlug is set
 * when the caller named a specific model, and the parsed page must prove it is
 * that one.
 */
async function resolveDocsUrl(ref, { timeoutMs, fetchRegistry, fetchModelSpecs, slugFromAnchor }) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw validation('Name a documentation URL or a model slug');

  // An explicit docs page: whatever it describes is what the user asked for.
  if (/^https?:\/\/docs\.kie\.ai\//i.test(raw)) {
    return { url: raw.endsWith('.md') ? raw : `${raw.replace(/\/+$/, '')}.md`, expectSlug: null };
  }

  // A kie.ai product link carries the slug in its query string, same as the
  // anchors in the price list.
  const slug = /^https?:\/\//i.test(raw) ? slugFromAnchor(raw) : raw;
  if (!slug) {
    throw validation(
      `Cannot tell which model ${raw} refers to. Pass its docs.kie.ai page, ` +
        `or the slug itself (for example: qwen3/pro-text-to-image).`,
    );
  }

  // The docs URL is not the slug, and the two are not even cut in the same
  // place: "qwen3/pro-text-to-image" lives at /market/qwen3-pro/text-to-image,
  // while "flux-2/pro-text-to-image" lives at /market/flux2/pro-text-to-image —
  // "pro" belongs to the model in one and to the vendor segment in the other.
  // Comparing path shapes therefore cannot work; comparing them with every
  // separator stripped can, because both spellings collapse to one string.
  // Whatever this turns up is still only a candidate: the slug parsed out of the
  // page decides, since storing Flux's schema under Qwen's name is a far worse
  // outcome than failing to find the page at all.
  const pages = await fetchRegistry({ timeoutMs });
  const market = pages.filter((p) => p.isMarket);

  const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = key(slug);
  const pathKey = (p) => key(p.url.replace(/\.md$/, '').split('/market/').pop() ?? '');

  let candidates = market.filter((p) => pathKey(p) === want);
  if (!candidates.length) candidates = market.filter((p) => pathKey(p).endsWith(want));

  if (candidates.length) {
    const { specs } = await fetchModelSpecs(candidates, { timeoutMs, force: true });
    const hit = specs.find((s) => s.slug === slug);
    if (hit) return { url: `${hit.source}.md`, expectSlug: slug };
  }

  throw validation(
    `No documentation page for "${slug}" could be identified` +
      (candidates.length ? ` (checked ${candidates.length} page(s) with a matching name)` : '') +
      `.\nPass the page URL directly: gcv-kie catalog add https://docs.kie.ai/market/...\n` +
      `Or, if you know its price from elsewhere, enter it by hand: ` +
      `gcv-kie catalog set --model ${slug} --type image --credits N`,
  );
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
  // Without overrides: the degradation check compares what the SOURCE returned
  // now against what it returned last time. Manual entries are not the source's
  // doing, and counting them would mask a real drop.
  const previous = load({ overrides: false });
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

  // Manual entries live in their own file, so the rewrite above cannot lose
  // them. Two things still need settling once the fetched catalog has moved.
  const manual = readOverrides();
  const fetchedIds = new Set(built.models.map((m) => m.id));

  // Entries `catalog add` pulled off a docs page were only ever a stopgap for a
  // model sync could not see yet. Now that sync sees it, keeping the copy would
  // freeze a price that the live catalog refreshes on every run — so it retires.
  // Hand-typed entries are never touched here: those are the user's own data.
  const retired = Object.keys(manual).filter((id) => manual[id].fromDocs && fetchedIds.has(id));
  if (retired.length) {
    for (const id of retired) delete manual[id];
    writeOverrides(manual);
  }

  // What remains worth reporting: kie.ai now publishes a model somebody entered
  // by hand, and the hand-entered values go on winning until they are removed.
  const shadowed = built.models.filter((m) => manual[m.id]).map((m) => m.id);

  return {
    updated: true,
    count: built.models.length,
    manual: Object.keys(manual).length,
    shadowed,
    retired,
    source: 'api.kie.ai/client/v1/model-pricing + docs.kie.ai/market',
    needsManual: false,
    stats: built.stats,
    rate: built.rate,
    rateApplied,
    unmatched: built.unmatched.slice(0, 50),
    // Slugs kie.ai names in the price list but publishes no docs page for.
    // Unlike the rest of `unmatched` these are actionable: the id is exact, so
    // `catalog add` can go and fetch whatever the service does publish.
    unmatchedNamed: built.unmatchedNamed,
    // Models whose mode says "takes an image" while their schema offers no field
    // for one. Reported rather than hidden: this is the shape the "references
    // silently ignored" bug takes when it comes back.
    imageInputMissing: built.imageInputMissing,
    failed: built.failed.slice(0, 20),
  };
}
