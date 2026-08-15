/**
 * Generation: preflight → estimate → submit → poll → download.
 *
 * The order is deliberate. The point of no return is createTask: that is where
 * money is spent. Everything checkable in advance (model limits, balance,
 * reference format) is checked BEFORE it.
 */

import { join, extname } from 'node:path';
import { existsSync } from 'node:fs';
import * as api from './api.mjs';
import * as catalog from './catalog.mjs';
import * as ledger from './ledger.mjs';
import {
  resolvePrice,
  modelRefField,
  refFieldDef,
  countInputRefs,
  detectInputFileFields,
  modelInputFiles,
  modelMediaField,
  modelFileField,
  mediaFieldDef,
  fileFieldDef,
  countInputMedia,
  countInputField,
} from './registry.mjs';
import { creditsToUsd } from './config.mjs';
import { GcvError, validation, budget } from './errors.mjs';
import { event, debug } from './output.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** --input may carry a file field as a single URL or as a list of them. */
const toArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/**
 * The media kinds that have their own flag. Reference images are not in this
 * list on purpose: they go through --ref, which has its own field-picking rule
 * (refField) and its own limit (maxRefs).
 */
const MEDIA_KINDS = [
  ['video', '--video'],
  ['audio', '--audio'],
];

/** Human-readable "it does take video_url (video), audio_url (audio)". */
const nameFields = (files) => files.map((f) => `${f.name}${f.kind ? ` (${f.kind})` : ''}`).join(', ');

/** Same, with the role spelled out: "last_frame_url (image, end-frame)". */
const nameSlots = (files) =>
  files.map((f) => `${f.name} (${[f.kind, f.role].filter(Boolean).join(', ') || 'file'})`).join(', ');

/**
 * `--file <field>=<path|url>` grouped by the field it names, in the order the
 * flags were given. The field is the model's own, so nothing here is guessed —
 * preflight either finds that field in the schema or refuses the call.
 *
 * @param {{field: string, value: string}[]} files
 * @returns {Map<string, string[]>}
 */
function groupByField(files) {
  const byField = new Map();
  for (const { field, value } of files) {
    const key = String(field).trim();
    if (!byField.has(key)) byField.set(key, []);
    byField.get(key).push(value);
  }
  return byField;
}

/**
 * The same files sorted by the kind the CATALOG gives their field, so the
 * estimate can charge for them the way the price list does. A field the catalog
 * cannot classify contributes to no axis at all — the price of a guess here is
 * a number the user plans against.
 *
 * @returns {{image: string[], video: string[], audio: string[]}}
 */
function foldNamedFiles(model, files = []) {
  const out = { image: [], video: [], audio: [] };
  for (const { field, value } of files) {
    const kind = modelFileField(model, field)?.kind;
    if (kind && out[kind]) out[kind].push(value);
  }
  return out;
}

/**
 * Fills in required schema fields for which the model already documents a
 * default (e.g. aspect_ratio: "1:1" marked required) but which neither the user
 * nor the prompt supplied. This is not a guess — the value is documented in that
 * model's own OpenAPI schema; we merely use it instead of inventing one. A
 * required field without a default stays absent: preflight catches it before the
 * request, rather than kie.ai afterwards — createTask would return a 500 "This
 * field is required", exactly as it should for an invalid request.
 */
function applyRequiredDefaults(model, input) {
  const required = model.required || [];
  const schema = model.inputSchema || {};
  const out = { ...input };
  for (const field of required) {
    if (out[field] !== undefined) continue;
    const def = schema[field]?.default;
    if (def !== undefined) out[field] = def;
  }
  return out;
}

/**
 * Checks that cost nothing. CLI-CONTRACT §5 → exit 11 on failure.
 * Returns the input with required-field defaults applied — that object, not the
 * original one, is what must flow on into estimate()/createTask().
 * @returns {{ok: boolean, warnings: string[], model: object, input: object}}
 */
export function preflight({ model: modelId, input, refs = [], videos = [], audios = [], files: fileArgs = [], count = 1 }) {
  const warnings = [];
  // Before anything else: a switched-off model must not reach validation, let
  // alone createTask. This is the guard the switch exists for.
  catalog.assertEnabled(modelId);
  const { model, staleness } = catalog.show(modelId);
  input = applyRequiredDefaults(model, input);

  if (!model.verified) {
    warnings.push(
      `Model "${model.id}" is unverified in the catalog — its slug and price may be wrong. ` +
        `Refresh with: gcv-kie catalog refresh`,
    );
  }
  if (staleness.isStale) {
    warnings.push(
      `Catalog is stale (last refreshed: ${staleness.fetchedAt ?? 'never'}). Prices may not match reality.`,
    );
  }

  const lim = model.limits || {};
  const refField = modelRefField(model);
  // A reference with nowhere to go must stop HERE, before createTask. Sending it
  // to image_urls regardless — which is what this code used to do — produces a
  // paid generation that ignored the reference and says nothing about it.
  if (refs.length && !refField) {
    // A model can still take a FILE without taking a reference image — a video
    // to restyle, an audio track to lip-sync. Naming that field turns a dead end
    // into the next command to run.
    const files = detectInputFileFields(model.inputSchema).filter((f) => f.kind !== 'image');
    throw validation(
      `Model ${model.id} does not accept reference images: its schema has no input-image field, ` +
        `so ${refs.length === 1 ? 'the reference' : `all ${refs.length} references`} would be dropped ` +
        `and the generation billed without ${refs.length === 1 ? 'it' : 'them'}. ` +
        (files.length
          ? `It does take ${files.map((f) => `${f.name}${f.kind ? ` (${f.kind})` : ''}`).join(', ')} — ` +
            `pass that through --input '{"${files[0].name}": "https://..."}'.`
          : model.inputSchema
            ? `Models that do take references: gcv-kie models --mode image-to-image (or --mode image-to-video).`
            : `Its schema was never parsed — refresh it (gcv-kie sync), or name the field by hand: ` +
              `gcv-kie catalog set --model ${model.id} --ref-field image_urls.`),
      { refField: null, given: refs.length, inputFileFields: files },
    );
  }
  // The catalog named a field the schema does not have — a typo in `catalog set
  // --ref-field`, or a schema that changed under a manual entry. Sending to it
  // would be the original bug with extra steps: accepted, billed, ignored.
  if (refs.length && model.inputSchema && !refFieldDef(model)) {
    throw validation(
      `Model ${model.id} declares refField "${refField}", but its schema has no such field ` +
        `(it has: ${Object.keys(model.inputSchema).join(', ')}). Sending references there would be ` +
        `accepted and billed, and they would be ignored. Fix the entry: ` +
        `gcv-kie catalog set --model ${model.id} --ref-field <field>, or drop it: gcv-kie catalog unset ${model.id}.`,
      { refField, schemaFields: Object.keys(model.inputSchema) },
    );
  }
  // Video and audio: checked the same way as references and for the same
  // reason. kie.ai accepts a request carrying a field the model does not have,
  // charges for it, and generates without the file — so a model that cannot
  // take a clip must be refused here, where a refusal is still free.
  const givenMedia = { video: videos, audio: audios };
  const mediaFields = [];
  for (const [kind, flag] of MEDIA_KINDS) {
    const files = givenMedia[kind];
    if (!files.length) continue;

    const target = modelMediaField(model, kind);
    if (!target) {
      // Only the other MEDIA kinds get the "goes in with --video/--audio" hint;
      // images have their own flags (--ref for the primary one, --file for the
      // rest) and offering --video for an image field would be a wrong answer.
      const other = modelInputFiles(model).filter((f) => f.kind && f.kind !== kind && f.kind !== 'image');
      throw validation(
        `Model ${model.id} does not accept ${kind} on the input: its schema has no ${kind} field, so ` +
          `${files.length === 1 ? 'the file' : `all ${files.length} files`} would be dropped and the ` +
          `generation billed without ${files.length === 1 ? 'it' : 'them'}. ` +
          (other.length
            ? `It does take ${nameFields(other)} — that one goes in with ${other[0].kind === 'audio' ? '--audio' : '--video'}.`
            : refField
              ? `The only file it takes is a reference image, in ${refField} — pass that with --ref.`
              : `Which models take one: gcv-kie models --json, field limits.inputFiles.`),
        { kind, given: files.length, inputFiles: modelInputFiles(model) },
      );
    }

    // The catalog names a field the schema does not have — a hand-written
    // limits.inputFiles, or a schema that changed under an imported entry.
    // Sending there would be accepted, billed and ignored.
    if (model.inputSchema && !mediaFieldDef(model, kind)) {
      throw validation(
        `Model ${model.id} declares its ${kind} input as "${target.name}", but its schema has no such ` +
          `field (it has: ${Object.keys(model.inputSchema).join(', ')}). Sending the file there would be ` +
          `accepted and billed, and it would be ignored.`,
        { kind, field: target.name, schemaFields: Object.keys(model.inputSchema) },
      );
    }

    // Files already in the model's own field count towards the ceiling: the
    // flag appends to --input, it does not replace it.
    const totalFiles = files.length + countInputMedia(model, input, kind);
    if (target.maxItems != null && totalFiles > target.maxItems) {
      throw validation(
        `Model ${model.id} accepts at most ${target.maxItems} ${kind} file(s) in ${target.name}, ${totalFiles} given` +
          (totalFiles > files.length
            ? ` (${files.length} via ${flag}, ${totalFiles - files.length} already in --input.${target.name})`
            : ''),
        { kind, field: target.name, maxItems: target.maxItems, given: totalFiles, viaFlag: files.length },
      );
    }

    mediaFields.push({ kind, field: target.name, count: files.length });
  }

  // ── --file <field>=<path>: a file addressed to a named field ───────────────
  //
  // --ref/--video/--audio each cover the PRIMARY input of one kind. A model may
  // have more than one — a closing frame, a mask, a character reference beside
  // the picture being edited — and those fields have no flag of their own, so
  // the caller names the field. Everything else is the same as --ref: a local
  // path is uploaded, and a field the model does not declare is refused here,
  // where a refusal is still free.
  const declared = modelInputFiles(model);
  const fileFields = [];
  for (const [field, values] of groupByField(fileArgs)) {
    if (!field) throw validation('--file needs a field name: --file <field>=<path|url>');

    const slot = modelFileField(model, field);
    const inSchema = fileFieldDef(model, field);
    // A field nobody declares is the whole bug this guard exists for: kie.ai
    // accepts an unknown key, charges for the task and generates without the
    // file, so the only cheap moment to say no is now.
    if (!slot && !(inSchema && model.inputSchema)) {
      throw validation(
        `Model ${model.id} has no input field "${field}", so ` +
          `${values.length === 1 ? 'the file' : `all ${values.length} files`} would be dropped and the ` +
          `generation billed without ${values.length === 1 ? 'it' : 'them'}. ` +
          (declared.length
            ? `The fields it does take: ${nameSlots(declared)}.`
            : model.inputSchema
              ? `It takes no files at all (schema fields: ${Object.keys(model.inputSchema).join(', ')}).`
              : `Its schema was never parsed — refresh it: gcv-kie sync.`),
        { field, given: values.length, inputFiles: declared },
      );
    }
    // Declared in limits.inputFiles but absent from the schema: a hand-written
    // entry, or a schema that moved under an imported one. Same outcome as
    // above — accepted, billed, ignored — so it is refused the same way.
    if (slot && model.inputSchema && !inSchema) {
      throw validation(
        `Model ${model.id} lists "${slot.name}" among its input files, but its schema has no such field ` +
          `(it has: ${Object.keys(model.inputSchema).join(', ')}). Sending the file there would be ` +
          `accepted and billed, and it would be ignored.`,
        { field: slot.name, schemaFields: Object.keys(model.inputSchema) },
      );
    }

    const name = slot?.name ?? String(field).trim();
    const ceiling = slot ? slot.maxItems : inSchema?.type === 'array' ? (inSchema.maxItems ?? null) : 1;
    // Everything else headed for the SAME field counts towards its ceiling:
    // --input put some there, and --ref/--video/--audio may name it too.
    const alsoHeaded =
      (sameName(name, refField) ? refs.length : 0) +
      mediaFields.filter((m) => sameName(m.field, name)).reduce((s, m) => s + m.count, 0);
    const total = values.length + alsoHeaded + countInputField(input, name);
    if (ceiling != null && total > ceiling) {
      throw validation(
        `Model ${model.id} accepts at most ${ceiling} file(s) in ${name}, ${total} given` +
          (total > values.length ? ` (${values.length} via --file, ${total - values.length} from --input and the other flags)` : ''),
        { field: name, maxItems: ceiling, given: total, viaFile: values.length },
      );
    }

    fileFields.push({ field: name, kind: slot?.kind ?? null, role: slot?.role ?? null, count: values.length, values });
  }

  // Images already sitting in the model's own field count towards the limit:
  // --ref does not replace them, it is appended to them. A --file naming the
  // reference field is counted here too, not twice: its own ceiling check above
  // already saw the --ref files, and this one sees the --file ones.
  const refsViaFile = fileFields
    .filter((f) => sameName(f.field, refField))
    .reduce((s, f) => s + f.count, 0);
  const totalRefs = refs.length + refsViaFile + countInputRefs(model, input);
  if (lim.maxRefs != null && totalRefs > lim.maxRefs) {
    throw validation(
      `Model ${model.id} accepts at most ${lim.maxRefs} references, ${totalRefs} given` +
        (totalRefs > refs.length ? ` (${refs.length} via --ref, ${totalRefs - refs.length} already in --input.${refField})` : ''),
      { maxRefs: lim.maxRefs, given: totalRefs, viaRef: refs.length, refField },
    );
  }
  const prompt = input?.prompt;
  if (lim.maxPromptChars != null && typeof prompt === 'string' && prompt.length > lim.maxPromptChars) {
    throw validation(
      `Prompt exceeds the model limit: ${prompt.length} > ${lim.maxPromptChars} characters`,
      { maxPromptChars: lim.maxPromptChars, given: prompt.length },
    );
  }
  const ar = input?.aspect_ratio ?? input?.aspectRatio;
  if (ar && Array.isArray(lim.aspectRatios) && lim.aspectRatios.length && !lim.aspectRatios.includes(ar)) {
    throw validation(`Model ${model.id} does not support aspect ratio ${ar}. Available: ${lim.aspectRatios.join(', ')}`, {
      allowed: lim.aspectRatios,
      given: ar,
    });
  }
  const dur = input?.duration ?? input?.duration_sec;
  if (dur != null && lim.maxDurationSec != null && Number(dur) > lim.maxDurationSec) {
    throw validation(`Duration ${dur}s exceeds the model limit of ${lim.maxDurationSec}s`, {
      maxDurationSec: lim.maxDurationSec,
      given: dur,
    });
  }
  // "Nothing to generate from" is asked of the model's own file fields, not of
  // image_urls: for nano-banana-pro the images sit in image_input, and a
  // lip-sync call is a video plus an audio track with no prompt at all.
  const hasMedia =
    videos.length ||
    audios.length ||
    fileFields.length ||
    countInputMedia(model, input, 'video') ||
    countInputMedia(model, input, 'audio');
  if (!prompt && !countInputRefs(model, input) && !refs.length && !hasMedia) {
    throw validation('Need --prompt, or at least one --ref/--video/--audio/--file/--input with model parameters');
  }
  if (count < 1 || count > 50) {
    throw validation(`--count is out of sane bounds: ${count} (allowed 1..50)`);
  }

  const namedFiles = fileFields.flatMap((f) => f.values.map((v) => [`--file ${f.field}`, v]));
  for (const [label, given] of [
    ...[['Reference', refs], ['Video', videos], ['Audio', audios]].flatMap(([l, list]) => list.map((f) => [l, f])),
    ...namedFiles,
  ]) {
    if (!/^https?:\/\//.test(given) && !existsSync(given)) {
      throw validation(`${label} not found and is not a URL: ${given}`);
    }
  }

  // A required file field is satisfied by the flag that fills it: the URLs are
  // put there after this check and before createTask. Without this, recraft's
  // `image` — required AND the reference field — refused every call that passed
  // --ref, and volcengine's required video_url would refuse every --video.
  const filledByFiles = new Set([
    ...mediaFields.map((m) => m.field.trim().toLowerCase()),
    ...fileFields.map((f) => f.field.trim().toLowerCase()),
  ]);
  if (refs.length && refField) filledByFiles.add(refField.trim().toLowerCase());
  const missingRequired = (model.required || []).filter(
    (f) => input[f] === undefined && !filledByFiles.has(String(f).trim().toLowerCase()),
  );
  if (missingRequired.length) {
    throw validation(
      `Model ${model.id} requires field(s) with no default: ${missingRequired.join(', ')}. ` +
        `Pass them via --input '{"${missingRequired[0]}": ...}'. See gcv-kie schema ${model.id}.`,
      { missingRequired },
    );
  }

  return { ok: true, warnings, model, input, refField, mediaFields, fileFields };
}

/** Two field names are the same field — the docs' stray spaces do not count. */
const sameName = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/**
 * Cost estimate. Spends no money.
 *
 * For many kie models the price depends on request parameters (resolution,
 * whether there is video/audio on the input) — the catalog stores a range. But
 * those parameters are known BEFORE generation, in --input, so the range can
 * often be narrowed to an exact number: see resolvePrice() in registry.mjs. Only
 * what is genuinely confirmed by the schema or a documented billing rule gets
 * resolved — a missing axis is never guessed, and the range stands instead.
 *
 * The estimate returns both bounds: `estCredits` is the lower one,
 * `estCreditsMax` the upper. Safety limits use the UPPER bound: understating an
 * estimate is more dangerous than overstating it. An unknown price stays unknown.
 */
export function estimate({ model: modelId, count = 1, input = {}, refs = [], videos = [], audios = [], files = [] }) {
  // Costing a model you have forbidden yourself to call is a trap: the number
  // looks like a plan, and the plan cannot be carried out.
  catalog.assertEnabled(modelId);
  const { model, staleness } = catalog.show(modelId);
  const price = model.price ?? {};

  // A file addressed by --file is priced as what it IS, not as a nameless extra:
  // an image counts towards the input-image surcharge, a clip towards the "with
  // video on the input" axis of the price list. Sorting it by the kind the
  // catalog gives the field is the only honest way to do that — quoting the
  // cheaper "no video on input" variant for a call that carries one is how an
  // estimate lies.
  const byKind = foldNamedFiles(model, files);
  refs = [...refs, ...byKind.image];
  videos = [...videos, ...byKind.video];
  audios = [...audios, ...byKind.audio];

  let perUnit = price.credits ?? null;
  let perUnitMax = price.creditsMax ?? perUnit;
  let resolved = null;

  if (price.basis === 'range' && model.priceVariants?.length) {
    // The video/audio axes of the price list ("with video", "with audio") are
    // decided by files that are not in `input` yet — they land in the model's
    // own field only after preflight. Passing them explicitly is what keeps the
    // estimate from quoting the cheaper "no video on input" variant for a call
    // that carries one.
    resolved = resolvePrice(model, input, refs, { video: videos, audio: audios });
    if (resolved) {
      perUnit = resolved.credits;
      perUnitMax = resolved.exact ? resolved.credits : resolved.creditsMax;
    }
  }

  // Per-second pricing — multiply by duration when one is given.
  let units = count;
  const dur = Number(input.duration ?? input.duration_sec ?? 0);
  if (price.unit === 'per_second' && dur > 0) units = count * dur;
  // Per-batch pricing ("per 4 images") — round up to whole batches.
  const batch = price.batch && price.batch > 1 ? price.batch : 1;
  if (batch > 1) units = Math.ceil(units / batch);

  // Separate surcharge for input images, where the service charges one. Images
  // passed through --input count too — in whichever field this model names them.
  const refCount = refs.length + countInputRefs(model, input);
  const surcharge = price.inputSurcharge?.credits ? price.inputSurcharge.credits * refCount : 0;

  const estCredits = perUnit == null ? null : perUnit * units + surcharge;
  const estCreditsMax = perUnitMax == null ? null : perUnitMax * units + surcharge;
  const isRange = estCredits !== estCreditsMax;
  const isExact = price.basis === 'range' && resolved?.exact === true;

  let note = null;
  if (isExact) {
    note = `Exact price for these request parameters (${resolved.narrowedBy.join(', ')}).`;
  } else if (isRange && resolved?.missingFields?.length) {
    // The most useful case: the deciding field exists in the schema, it just was
    // not passed. Say plainly what to add.
    const mf = resolved.missingFields[0];
    const already = resolved.narrowedBy.length ? ` (already narrowed by ${resolved.narrowedBy.join(', ')})` : '';
    note =
      `Price depends on the "${mf.field}" parameter (available: ${mf.values.join(', ')}), which is unset${already}. ` +
      `Pass --input '{"${mf.field}":"${mf.values[0]}"}' for an exact estimate. ` +
      `Range: ${estCredits}–${estCreditsMax} credits. Safety limits use the upper bound.`;
  } else if (isRange && resolved?.narrowedBy?.length) {
    // Partially narrowed (e.g. by video on the input), but the remaining axis is
    // not exposed as a schema parameter — there is nothing left to narrow by.
    note =
      `Price narrowed by ${resolved.narrowedBy.join(', ')} down to ${resolved.remaining} variant(s) ` +
      `out of ${resolved.total}. The remaining difference is not exposed as an input parameter — ` +
      `it cannot be narrowed further. Range: ${estCredits}–${estCreditsMax} credits. ` +
      `Safety limits use the upper bound.`;
  } else if (isRange) {
    note =
      `Price depends on request parameters (${price.variants} variants in the price list), but none ` +
      `matched a schema field or a known billing rule — the parameter may not be exposed as an API ` +
      `input at all. Range: ${estCredits}–${estCreditsMax} credits. ` +
      `Safety limits use the upper bound.`;
  }

  return {
    model: model.id,
    count,
    units,
    batch,
    priceUnit: price.unit ?? null,
    creditsPerUnit: perUnit,
    creditsPerUnitMax: perUnitMax,
    inputSurchargeCredits: surcharge || null,
    estCredits,
    estCreditsMax,
    estUsd: creditsToUsd(estCredits),
    estUsdMax: creditsToUsd(estCreditsMax),
    isRange,
    priceBasis: isExact ? 'exact' : (price.basis ?? null),
    priceVariants: price.variants ?? null,
    resolvedBy: resolved?.narrowedBy?.length ? resolved.narrowedBy : null,
    missingFields: resolved?.missingFields?.length ? resolved.missingFields : null,
    known: perUnit != null,
    staleness,
    ...(note ? { note } : {}),
    ...(perUnit == null
      ? {
          hint:
            `The price of model ${model.id} is unknown — the catalog does not have it. ` +
            `No estimate can be built. Refresh the catalog: gcv-kie sync`,
        }
      : {}),
  };
}

/**
 * Local safety limits, applied before createTask.
 * They use the UPPER bound of the estimate: if the price depends on resolution,
 * the most expensive variant may apply, and finding that out after the charge is
 * too late.
 */
function guardBudget({ est, maxCostCredits, balance, count }) {
  const worst = est.estCreditsMax ?? est.estCredits;

  if (maxCostCredits != null) {
    if (worst == null) {
      throw budget(
        `--max-cost ${maxCostCredits} was given, but the model price is unknown — the limit cannot be checked. ` +
          `Refresh the catalog (gcv-kie catalog refresh) or drop --max-cost.`,
      );
    }
    if (worst > maxCostCredits) {
      throw budget(
        est.isRange
          ? `Estimate up to ${worst} credits (range ${est.estCredits}–${worst}) exceeds --max-cost ${maxCostCredits}`
          : `Estimate of ${worst} credits exceeds --max-cost ${maxCostCredits}`,
        { estCredits: est.estCredits, estCreditsMax: worst, maxCostCredits },
      );
    }
  }

  if (balance != null && worst != null && worst > balance) {
    throw new GcvError(
      'INSUFFICIENT_FUNDS',
      `Not enough credits: up to ${worst} needed, ${balance} on the account` + (count > 1 ? ` (${count} generations)` : ''),
      { details: { need: worst, have: balance, estCreditsMin: est.estCredits } },
    );
  }
}

/** Replaces local paths with public URLs. Uploading is free — see generate(). */
async function resolveFiles(apiKey, files, timeoutMs) {
  const urls = [];
  for (const f of files) {
    if (/^https?:\/\//.test(f)) {
      urls.push(f);
      continue;
    }
    event('uploading', { file: f });
    const up = await api.uploadFile(apiKey, f, { timeoutMs });
    debug(`${f} → ${up.url}`);
    urls.push(up.url);
  }
  return urls;
}

/**
 * Puts already-uploaded URLs into one input field.
 *
 * Array field → append to whatever --input already put there. Single-URL field
 * (first_frame_url, recraft's image, video_url) → one value. Without a parsed
 * schema the shape follows the declared ceiling: a limit of 1 means one URL,
 * not a list of one.
 */
function putUrls(input, field, def, ceiling, urls) {
  const isArray = def ? def.type === 'array' : (ceiling ?? 0) !== 1;
  input[field] = isArray ? [...toArray(input[field]), ...urls] : urls[0];
  debug(`→ input.${field} (${isArray ? `${urls.length} appended` : 'single URL'})`);
  return isArray;
}

/**
 * The full generation cycle.
 * @returns {Promise<{tasks: object[], totals: object, warnings: string[]}>}
 */
export async function generate(apiKey, opts) {
  const {
    model: modelId,
    prompt,
    input: rawInput = {},
    refs = [],
    videos = [],
    audios = [],
    files = [],
    count = 1,
    out = null,
    wait = false,
    pollSec = 10,
    timeoutMs = 60_000,
    waitTimeoutSec = 900,
    maxCostCredits = null,
    idempotencyKey: userKey = null,
    force = false,
    dryRun = false,
    runId = null,
    balance = null,
    callBackUrl = null,
  } = opts;

  let input = { ...rawInput };
  if (prompt) input.prompt = prompt;

  // pre.input carries the required-field defaults from the schema (see
  // applyRequiredDefaults). Everything downstream uses it, not the raw input.
  const pre = preflight({ model: modelId, input, refs, videos, audios, files, count });
  input = pre.input;
  const est = estimate({ model: modelId, count, input, refs, videos, audios, files });

  guardBudget({ est, maxCostCredits, balance, count });

  if (dryRun) {
    return {
      dryRun: true,
      tasks: [],
      estimate: est,
      // Where the files WOULD go. A dry run that hides this cannot answer the
      // one question worth asking before paying: will the model see them?
      refField: refs.length ? pre.refField : null,
      mediaFields: pre.mediaFields,
      fileFields: pre.fileFields.map(({ field, kind, role, count: n }) => ({ field, kind, role, count: n })),
      warnings: pre.warnings,
      totals: { estCredits: est.estCredits, creditsConsumed: 0, actualUsd: 0 },
    };
  }

  // Files go after preflight but before createTask: uploading is free.
  //
  // Each kind lands in the field THIS model documents, not in a hardcoded name.
  // preflight has already refused the case where there is no such field, so by
  // here one exists for every file we hold. Getting this wrong is not a failed
  // request: kie accepts the task, charges for it, and generates without the
  // file.
  if (refs.length) {
    const urls = await resolveFiles(apiKey, refs, timeoutMs);
    putUrls(input, pre.refField, refFieldDef(pre.model), pre.model.limits?.maxRefs, urls);
  }
  for (const { kind, field } of pre.mediaFields) {
    const sent = kind === 'video' ? videos : audios;
    const urls = await resolveFiles(apiKey, sent, timeoutMs);
    putUrls(input, field, mediaFieldDef(pre.model, kind), modelMediaField(pre.model, kind)?.maxItems, urls);
  }
  // Last, so a --file naming the same array field as --ref lands after it: the
  // caller wrote --ref first, and the order of the list is the order they gave.
  for (const { field, values } of pre.fileFields) {
    const urls = await resolveFiles(apiKey, values, timeoutMs);
    putUrls(input, field, fileFieldDef(pre.model, field), modelFileField(pre.model, field)?.maxItems, urls);
  }

  const key = userKey || ledger.idempotencyKey({ model: modelId, input, count });
  if (!force) {
    const hit = ledger.lookupIdempotent(key);
    if (hit) {
      event('idempotent-hit', { key, taskIds: hit.taskIds });
      const tasks = [];
      for (const taskId of hit.taskIds) tasks.push(await api.getTask(apiKey, taskId, timeoutMs));
      const finished = wait
        ? await Promise.all(tasks.map((t) => pollUntilDone(apiKey, t.taskId, { pollSec, waitTimeoutSec, timeoutMs })))
        : tasks;
      return finalize({ tasks: finished, model: pre.model, est, out, apiKey, runId, warnings: pre.warnings, reused: true });
    }
  }

  const taskIds = [];
  for (let i = 0; i < count; i++) {
    const taskId = await api.createTask(apiKey, { model: modelId, input, callBackUrl }, timeoutMs);
    taskIds.push(taskId);
    event('submitted', { taskId, model: modelId, index: i + 1, of: count, estCredits: est.creditsPerUnit });
    // Ledger entry right after submit: the money is already gone even if we crash next.
    ledger.record({ model: modelId, taskId, runId, state: 'submitted', estCredits: est.creditsPerUnit, prompt: input.prompt });
  }
  ledger.rememberIdempotent(key, taskIds);

  let tasks;
  if (wait) {
    tasks = await Promise.all(
      taskIds.map((id) => pollUntilDone(apiKey, id, { pollSec, waitTimeoutSec, timeoutMs })),
    );
  } else {
    tasks = await Promise.all(taskIds.map((id) => api.getTask(apiKey, id, timeoutMs)));
  }

  return finalize({ tasks, model: pre.model, est, out, apiKey, runId, warnings: pre.warnings });
}

/** Polls until a terminal state or a timeout. */
export async function pollUntilDone(apiKey, taskId, { pollSec = 10, waitTimeoutSec = 900, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + waitTimeoutSec * 1000;
  let last = null;

  while (Date.now() < deadline) {
    last = await api.getTask(apiKey, taskId, timeoutMs);
    if (api.TERMINAL_STATES.has(last.state)) {
      if (last.state === 'fail') {
        event('failed', { taskId, message: last.failMsg || last.failCode || 'generation failed' });
      } else {
        event('succeeded', { taskId, creditsConsumed: last.creditsConsumed, costTimeMs: last.costTimeMs });
      }
      return last;
    }
    event('progress', { taskId, state: last.state, progress: last.progress });
    await sleep(pollSec * 1000);
  }

  throw new GcvError('TIMEOUT', `Task ${taskId} did not finish within ${waitTimeoutSec}s (last state: ${last?.state})`, {
    retryable: true,
    details: { taskId, lastState: last?.state, progress: last?.progress },
  });
}

/** Download plus assembly of the §7 contract response. */
async function finalize({ tasks, model, est, out, apiKey, runId, warnings, reused = false }) {
  const { downloadTo } = await import('./http.mjs');
  const result = [];
  // The timestamp goes into the file name — not only into a subfolder or the
  // ledger. The default download folder is flat (no per-date subfolder), so the
  // file name is the only thing preventing a second generation of the same model
  // on the same day from silently overwriting the first one's file.
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

  for (const [i, t] of tasks.entries()) {
    let files = [];
    if (out && t.state === 'success' && t.resultUrls.length) {
      for (const [j, url] of t.resultUrls.entries()) {
        const ext = guessExt(url, model.type);
        const name = `${stamp}_${String(i + 1).padStart(2, '0')}${t.resultUrls.length > 1 ? `_${j + 1}` : ''}_${slug(model.id)}${ext}`;
        const dest = join(out, name);
        const saved = await downloadTo(url, dest);
        files.push(saved.path);
      }
      event('downloaded', { taskId: t.taskId, files });
    }

    // On a reused result nothing was actually spent — the task was already
    // written to the ledger by the first, real call. Recording it again here
    // would double the totals in jobs/spend for no reason.
    if (!reused && api.TERMINAL_STATES.has(t.state)) {
      ledger.record({
        model: model.id,
        taskId: t.taskId,
        runId,
        state: t.state,
        estCredits: est.creditsPerUnit,
        creditsConsumed: t.creditsConsumed,
      });
    }

    result.push({
      taskId: t.taskId,
      model: model.id,
      state: t.state,
      progress: t.progress,
      estCredits: est.creditsPerUnit,
      creditsConsumed: t.creditsConsumed,
      estUsd: creditsToUsd(est.creditsPerUnit),
      actualUsd: creditsToUsd(t.creditsConsumed),
      resultUrls: t.resultUrls,
      files,
      failCode: t.failCode,
      failMsg: t.failMsg,
      costTimeMs: t.costTimeMs,
    });
  }

  const consumed = result.reduce((s, r) => s + (r.creditsConsumed ?? 0), 0);
  return {
    reused,
    tasks: result,
    warnings,
    totals: {
      count: result.length,
      succeeded: result.filter((r) => r.state === 'success').length,
      failed: result.filter((r) => r.state === 'fail').length,
      estCredits: est.estCredits,
      creditsConsumed: consumed,
      actualUsd: creditsToUsd(consumed),
    },
  };
}

function guessExt(url, type) {
  const m = url.split('?')[0].match(/\.([a-z0-9]{2,4})$/i);
  if (m) return `.${m[1].toLowerCase()}`;
  return { image: '.png', video: '.mp4', audio: '.mp3' }[type] || '.bin';
}

const slug = (s) => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

export { extname };
