/**
 * The real kie.ai catalog build from three machine-readable sources.
 *
 *   1. POST api.kie.ai/client/v1/model-pricing/page  → prices (credits + USD)
 *   2. GET  docs.kie.ai/llms.txt                     → registry of model pages
 *   3. GET  docs.kie.ai/market/**.md                 → OpenAPI: exact slug,
 *                                                      input schema, limits
 *
 * No value is ever invented. Whatever could not be matched lands in `unmatched`
 * and is visible to the user, instead of being silently filled with a guess.
 */

import { parseYaml, extractYamlBlock } from './yaml.mjs';
import { debug, event } from './output.mjs';

const PRICING_URL = 'https://api.kie.ai/client/v1/model-pricing/page';
const PRICING_COUNT_URL = 'https://api.kie.ai/client/v1/model-pricing/count';
const LLMS_URL = 'https://docs.kie.ai/llms.txt';
const PAGE_SIZE = 100; // hard limit on the kie side
const CONCURRENCY = 6;

async function getJson(url, { method = 'GET', body, timeoutMs = 30_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      signal: ac.signal,
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getText(url, timeoutMs = 30_000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// ── 1. Prices ────────────────────────────────────────────────────────────────

/** Units in the source contain typos and stray spaces — canonicalise them. */
const UNIT_CANON = [
  [/per\s+se?c(ond)?/i, 'per_second'],
  [/per\s+(\d+)\s+images?/i, 'per_n_images'],
  [/per\s+image/i, 'per_image'],
  [/per\s+(video|vedio)/i, 'per_video'],
  [/per\s+upscale/i, 'per_upscale'],
  [/per\s+megapixel/i, 'per_megapixel'],
  [/per\s+1000\s+characters/i, 'per_1000_chars'],
  [/per\s+(million|milion)(\s+tokens)?/i, 'per_million_tokens'],
  [/per\s+request/i, 'per_request'],
];

/**
 * kie.ai carries the exact slug in the anchor's query string for roughly half of
 * the price rows:
 *
 *   https://kie.ai/qwen-image-3?model=qwen3%2Fpro-image-to-image
 *
 * This is the only place in the whole price list where a machine-readable
 * identifier appears — `modelDescription` is a shop-window name ("Qwen image 3.0
 * Pro, output, 2K"). Matching by name is a heuristic and it misses; this is an
 * identity and it cannot.
 */
export function slugFromAnchor(anchor) {
  const m = String(anchor ?? '').match(/[?&]model=([^&#]+)/);
  if (!m) return null;
  let slug;
  try {
    slug = decodeURIComponent(m[1]).trim();
  } catch {
    return null; // a malformed escape sequence is not a slug
  }
  return slug.includes('/') ? slug : null;
}

/** Some rows put the slug straight into modelDescription: "bytedance/seedance-2-5, 720p". */
const SLUG_SHAPE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*$/i;

export function slugFromDescription(base) {
  const s = String(base ?? '').trim();
  return SLUG_SHAPE.test(s) ? s : null;
}

export function normalizeUnit(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  for (const [re, canon] of UNIT_CANON) {
    const m = s.match(re);
    if (m) return canon === 'per_n_images' ? { unit: 'per_image', batch: Number(m[1]) } : { unit: canon, batch: 1 };
  }
  return { unit: null, batch: 1, raw: s };
}

export async function fetchPricing({ timeoutMs = 30_000, onProgress } = {}) {
  const counts = await getJson(PRICING_COUNT_URL, { timeoutMs }).catch(() => null);

  const rows = [];
  let page = 1;
  let pages = 1;
  do {
    const j = await getJson(PRICING_URL, { method: 'POST', body: { pageNum: page, pageSize: PAGE_SIZE }, timeoutMs });
    if (j?.code !== 200 || !j?.data?.records) throw new Error(`Price list not returned: ${j?.msg ?? 'unknown error'}`);
    rows.push(...j.data.records);
    pages = j.data.pages ?? 1;
    onProgress?.({ stage: 'pricing', page, pages, rows: rows.length });
    page++;
  } while (page <= pages);

  const parsed = rows.map((r) => {
    const u = normalizeUnit(r.creditUnit);
    const credits = Number(r.creditPrice);
    const usd = Number(r.usdPrice);
    const base = String(r.modelDescription ?? '').split(',')[0].trim();
    return {
      display: String(r.modelDescription ?? '').trim(),
      base,
      // Exact slug when the source gives one, null when it only gives a name.
      slug: slugFromAnchor(r.anchor) ?? slugFromDescription(base),
      variant: String(r.modelDescription ?? '').split(',').slice(1).join(',').trim() || null,
      category: r.interfaceType ?? null,
      vendor: r.provider ?? null,
      credits: Number.isFinite(credits) ? credits : null,
      unit: u?.unit ?? null,
      unitRaw: r.creditUnit ?? null,
      batch: u?.batch ?? 1,
      usd: Number.isFinite(usd) ? usd : null,
      anchor: r.anchor ?? null,
    };
  });

  return { rows: parsed, counts: counts?.data ?? null, fetchedAt: new Date().toISOString() };
}

/**
 * Credit-to-USD rate. Not an average: we take the mode of the usd/credits
 * ratios, because usd is rounded in the source and spreads over 0.00487…0.00504.
 */
export function deriveCreditRate(rows) {
  const ratios = rows
    .filter((r) => r.credits > 0 && r.usd > 0)
    .map((r) => Math.round((r.usd / r.credits) * 10_000) / 10_000);
  if (!ratios.length) return null;

  const freq = new Map();
  for (const v of ratios) freq.set(v, (freq.get(v) ?? 0) + 1);
  const [rate, hits] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
  return { rate, hits, samples: ratios.length, confidence: hits / ratios.length };
}

// ── 2. Registry of model pages ───────────────────────────────────────────────

export async function fetchRegistry({ timeoutMs = 30_000 } = {}) {
  const txt = await getText(LLMS_URL, timeoutMs);
  const pages = [];
  const seen = new Set();

  for (const line of txt.split('\n')) {
    const m = line.match(/^-\s*(?:(.+?)\s*)?\[([^\]]+)\]\((https:\/\/docs\.kie\.ai\/[^)]+\.md)\):\s*(.*)$/);
    if (!m) continue;
    const [, group, title, url, description] = m;
    if (url.includes('/cn/')) continue;            // Chinese version — a duplicate
    if (/callbacks?\.md$/.test(url)) continue;      // webhook pages, not models
    if (seen.has(url)) continue;
    seen.add(url);
    pages.push({
      url,
      title: title.trim(),
      group: (group ?? '').replace(/\s+/g, ' ').trim() || null,
      description: description.trim() || null,
      isMarket: url.includes('/market/'),
    });
  }
  return pages;
}

// ── 3. Model specification ───────────────────────────────────────────────────

const TYPE_BY_GROUP = [
  [/image/i, 'image'],
  [/video/i, 'video'],
  [/suno|music|audio|voice|tts|elevenlabs/i, 'audio'],
  [/chat/i, 'text'],
];

function guessType(page, slug) {
  // The slug is more precise than the docs section: "grok-imagine/image-to-video"
  // sits under Image Models but is video. Look at the mode suffix first.
  const s = String(slug ?? '');
  if (/to-video$|-video$|\bvideo\b/i.test(s)) return 'video';
  if (/to-image$|-image$|image-edit$|upscale$/i.test(s)) return 'image';
  if (/music|audio|voice|tts|speech/i.test(s)) return 'audio';

  const hay = `${page.group ?? ''} ${page.title} ${s}`;
  for (const [re, t] of TYPE_BY_GROUP) if (re.test(hay)) return t;
  return null;
}

/** Utilities (upscale, background removal) are not generators — keep them out of `pick`. */
const UTILITY = /upscale|remove-background|background-removal|separate|isolation|vocal-removal|midi|lyrics|layer-decomposition/i;

export const isUtility = (id) => UTILITY.test(String(id ?? ''));

// ── Reference field ──────────────────────────────────────────────────────────

/**
 * kie.ai has no single name for "the input image". Measured across the live
 * catalog (135 models): `image_url` 30 models, `image_urls` 18,
 * `reference_image_urls` 8, `first_frame_url` 6, `image_input` 2, `image` 2,
 * plus a handful of one-off spellings. A fixed list of two names left 15 models
 * looking like they take no references at all.
 *
 * The order below is the order `--ref` prefers, and it is deliberate:
 * `reference_image_urls` beats `first_frame_url` on bytedance/seedance-2,
 * because a reference is what the user handed us — the opening frame of a video
 * is a different role that happens to also take an image.
 *
 * Absent on purpose: `mask_url`, `last_frame_url`, `end_image_url`,
 * `tail_image_url`. They carry images too, but a reference silently landing in a
 * mask is the very bug this list exists to prevent.
 */
const REF_FIELD_PRIORITY = [
  'image_urls',
  'image_url',
  'input_urls',
  'reference_image_urls',
  'reference_images',
  'reference_image',
  'image_references',
  'images',
  'image_input',
  'image',
  'first_frame_image_url',
  'first_frame_url',
];

/**
 * Roles that carry an image without ever being a reference: the mask to paint
 * through, the frame to end on. Matched on the name, because that is the only
 * place the role is stated.
 */
const NOT_A_REF =
  /mask|(^|_)(last|end|tail)(_|$)|(^|_)(size|resolution|count|format|quality|strength|weight|scale|fidelity|mode|type|style|ratio|source|orientation)(_|$)|^(num|max|min)_/;

/**
 * The sentence kie.ai appends to a file-URL field, in every spelling it uses:
 *
 *   "(File URL after upload, not file content; Accepted types: image/jpeg, image/png)"
 *   "(... not the file content; supported formats: audio/mpeg, audio/wav, ...)"
 *   "... Accepted file types: audio/mpeg, audio/wav. Max file size: 10MB."
 *   "(Uploaded file URLs, not file content; supported types: image/jpeg, ...)"
 *
 * Measured on the current catalog: "Accepted types:" 56 fields, "Accepted file
 * types:" 5, "supported formats:" 4, "supported types:" 1. Reading only the
 * first spelling left 11 fields undeclared — among them the audio inputs of
 * omnihuman-1-5, both kling avatars and volcengine's lip-sync, i.e. exactly the
 * models a caller would be asking about.
 */
const DECLARED_TYPES = /(?:accepted|supported)\s+(?:file\s+)?(?:types|formats)\s*:\s*([^)]*)/i;

/**
 * What kind of file a field takes, read off that sentence.
 *
 * This is the closest thing to a machine-readable answer the docs give, and it
 * beats the field name: wan/2-6-video-to-video documents `video_urls` as "The
 * URL of the image used to generate video" — the prose says image, the accepted
 * types say video/mp4, and the types are right.
 *
 * A declaration listing bare extensions ("Supported formats: MOV, MP4, HDR" —
 * volcengine's video_url) names no MIME type and therefore decides nothing: it
 * returns null and the caller falls back to the next signal, rather than being
 * told "no kind" as if the field carried no file.
 *
 * @returns {'image'|'video'|'audio'|null} null when the field declares no types
 */
function mediaKind(def) {
  const m = String(def.description ?? '').match(DECLARED_TYPES);
  if (!m) return null;
  const types = m[1].toLowerCase();
  if (/image\//.test(types)) return 'image';
  if (/video\//.test(types)) return 'video';
  if (/audio\//.test(types)) return 'audio';
  return null;
}

/** A URL-shaped field: a string, or a list of them, with no closed set of values. */
function isUrlField(def) {
  if (def.type !== 'string' && def.type !== 'array') return false;
  return !Array.isArray(def.enum);
}

/** A name that ends in the URL it carries: image_url, video_urls, driving_audio_url. */
const URL_NAME = /(^|_)urls?$/i;

/**
 * The kind stated by the NAME, for the fields kie.ai leaves undeclared. Only
 * consulted after mediaKind has had its say, and only for names that end in
 * _url/_urls — the shape that means "a file goes here".
 *
 * The suffix rule is doing real work, not decoration. `audio_setting`
 * (wan/2-7-videoedit, happyhorse/video-edit) is a strategy string, and `voice`
 * (both elevenlabs TTS models) is a preset name like "Rachel". Both mention
 * sound and neither takes a file; a rule matching on the word alone would offer
 * to upload an mp3 into them.
 */
const KIND_BY_NAME = [
  [/(^|_)(clips?|videos?|footage)(_|$)/i, 'video'],
  [/(^|_)(audios?|voice|speech|music)(_|$)/i, 'audio'],
];

/** The same kinds spelled out in prose, used only to confirm what the name says. */
const KIND_IN_PROSE = {
  video: /\b(video|videos|clip|clips|footage)\b/i,
  audio: /\b(audio|voice|speech|music|sound|soundtrack)\b/i,
};

/**
 * The kind two independent signals agree on: the field NAME says which one, and
 * the DESCRIPTION has to say the same word back. Neither is trusted alone, and
 * both halves of that rule were measured against the live catalog:
 *
 *   - name alone would still miss nothing today, but it is the signal that costs
 *     a paid generation when it is wrong — an offered slot kie.ai then ignores;
 *   - prose alone is wrong right now, twice: grok-imagine/image-to-video's
 *     `image_urls` ("…as a reference for video generation") and
 *     bytedance/seedance-1.5-pro's `input_urls` ("…for image-to-video
 *     generation") are reference images that both mention video.
 *
 * Together they add exactly one field the old name-only rule could not see —
 * `first_clip_url` on wan/2-7-image-to-video, "First clip video URL, used for
 * video continuation" — and change nothing else in the catalog.
 */
function mediaKindByName(name, def) {
  if (!URL_NAME.test(name)) return null;
  const named = KIND_BY_NAME.find(([re]) => re.test(name))?.[1];
  if (!named) return null;
  return KIND_IN_PROSE[named].test(String(def.description ?? '')) ? named : null;
}

/**
 * What kind of file a field takes, in order of how much the signal can be
 * trusted — the same ladder looksLikeImage climbs, and for the same reason: the
 * declaration when there is one, the name and the prose when there is not.
 *
 *   1. declared types (mediaKind) — 61 of the catalog's file fields, and a veto:
 *      a field that declares image/* is not a video input whatever it is named;
 *   2. name and description agreeing on video or audio (see mediaKindByName);
 *   3. an image, by the same three signals 0.3.0 gave references.
 *
 * Rung 1 alone answers "does this model take a video?" for 5 of the 9 models
 * that do. The four it misses are lip-sync and video-edit models — the entire
 * reason the question is being asked.
 *
 * @returns {'image'|'video'|'audio'|null} null for a URL field nothing could
 *   classify — a question, not an answer, and one this module refuses to guess at
 */
function inputFileKind(name, def) {
  const declared = mediaKind(def);
  if (declared) return declared;
  const media = mediaKindByName(name, def);
  if (media) return media;
  return looksLikeImage(name, def) ? 'image' : null;
}

/**
 * How many files fit in one field. An array with a declared ceiling gives the
 * number, an array without one gives null ("takes several, limit not stated"),
 * and a single URL field gives exactly 1 — the same three-way answer maxRefs
 * gives, because it is the same question asked of a different field.
 */
function itemCeiling(def) {
  const max = Number(def.maxItems);
  if (Number.isFinite(max) && max > 0) return max;
  return def.type === 'array' ? null : 1;
}

/**
 * A field carries an input image. Three signals, in order of how much they can
 * be trusted:
 *
 *   1. declared accepted types — image/* yes, video/* and audio/* never;
 *   2. the name mentions an image (image_input, reference_image);
 *   3. the description mentions one and the field is a URL (input_urls, which
 *      names nothing at all — 9 models, every one of them image-to-image).
 *
 * Signal 1 is also a veto: a field that declares video or audio is not an image
 * field whatever its name or prose says.
 */
function looksLikeImage(name, def) {
  const kind = mediaKind(def);
  if (kind) return kind === 'image';
  if (/image|photo/.test(name)) return true;
  return /\b(image|photo)s?\b/i.test(String(def.description ?? '')) && /(^|_)urls?$/.test(name);
}

/**
 * An image field that may receive `--ref`. Same three signals, minus the roles
 * that carry an image without ever being a reference — a mask to paint through,
 * a frame to end on. Those are still input images (and still listed in
 * inputFiles); they are just not where an unqualified reference goes.
 */
function looksLikeRef(name, def) {
  if (!isUrlField(def)) return false;
  if (NOT_A_REF.test(name)) return false;
  return looksLikeImage(name, def);
}

/**
 * What a file field is FOR, when the name states it plainly. Optional by design:
 * an unrecognised role is `null` and the consumer shows the field under its own
 * name. Inventing a role would be a guess about semantics; the fact that the
 * input exists at all is what the caller could not get anywhere else.
 *
 * `primary` is not in this table — it is not read off the name. It marks the one
 * entry `refField` points at, and is stamped in inputFiles() so the pointer and
 * the list cannot drift apart.
 */
const FILE_ROLES = [
  [/mask/i, 'mask'],
  [/(^|_)(last|end|tail)(_|$)/i, 'end-frame'],
  [/(^|_)(first|start|begin)(_|$)/i, 'start-frame'],
  [/reference/i, 'reference'],
];

const fileRole = (name) => FILE_ROLES.find(([re]) => re.test(name))?.[1] ?? null;

/**
 * Every file the model takes on its input, with the kind and the ceiling of
 * each. Used to explain a refusal ("it does take video_url (video)") and to
 * build limits.inputFiles.
 *
 * Names are reported trimmed, and a name that collides with an earlier one once
 * trimmed is dropped: happyhorse/image-to-video's page carries `image_urls` and
 * `image_urls ` as two keys, and listing both would offer the caller a second,
 * phantom slot for the same field. Whitespace around a JSON key is noise in the
 * docs source, not part of kie's request format — see findRefField.
 *
 * @returns {{name: string, kind: 'image'|'video'|'audio'|null, maxItems: number|null}[]}
 */
export function detectInputFileFields(props) {
  const out = [];
  const seen = new Set();
  for (const [raw, def] of Object.entries(props ?? {})) {
    if (!def || typeof def !== 'object' || !isUrlField(def)) continue;
    const name = raw.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    const kind = inputFileKind(name, def);
    if (!kind && !URL_NAME.test(name)) continue;
    seen.add(key);
    out.push({ name, kind, maxItems: itemCeiling(def) });
  }
  return out;
}

/**
 * Every file input the model has — images included — each with its kind, its
 * ceiling and, where the name states one, its role.
 *
 * Images used to be left out of this list on purpose: where they go was decided
 * in exactly one place (refField), and a second list repeating that answer is
 * how two answers come to disagree. The cost of that rule turned out to be
 * measurable: 15 models have a SECOND image input — a closing frame, a mask, a
 * character reference — and with only one name to report, those inputs did not
 * exist as far as any consumer could tell.
 *
 * So the list grew to hold them, and `refField` stopped being a second answer:
 * it is now a POINTER into this list (the entry stamped `role: "primary"`).
 * There is still exactly one answer, and nothing for the two to disagree about.
 *
 * @returns {{name: string, kind: 'image'|'video'|'audio'|null, maxItems: number|null, role: string|null}[]}
 */
export function inputFiles(props) {
  const ref = findRefField(props)?.name?.toLowerCase() ?? null;
  return detectInputFileFields(props).map((f) => ({
    ...f,
    role: f.name.toLowerCase() === ref ? 'primary' : fileRole(f.name),
  }));
}

/**
 * The model's media inputs other than images: video, audio, and whatever kind
 * kie.ai publishes next — a new one lands here without a new field in the
 * contract. A thin view over inputFiles(), kept because "can I attach a clip"
 * is a question worth asking on its own.
 *
 * @returns {{name: string, kind: 'video'|'audio', maxItems: number|null}[]}
 */
export function mediaInputs(props) {
  return inputFiles(props).filter((f) => f.kind && f.kind !== 'image');
}

/**
 * The one place in this module that decides where a model's input images go.
 * `parseModelPage`, `inferModes`, the catalog and `generate` all ask it, so they
 * cannot disagree — and they used to: the catalog said "no references" for a
 * model whose schema plainly had a field for them.
 *
 * @param {object} props `inputSchema` properties (raw from the docs, or the
 *   normalised copy stored in the catalog — both carry the same names)
 * @returns {{name: string, def: object}|null}
 */
function findRefField(props) {
  if (!props || typeof props !== 'object') return null;

  // A few docs pages carry a trailing space in a property name ("image_urls ").
  // Matching on the trimmed name keeps those models usable, and the trimmed name
  // is what gets reported: whitespace around a JSON key is noise in the docs
  // source, not part of kie's request format.
  // The key is matched case-insensitively but reported exactly as the docs spell
  // it: the case of a field name IS part of the request format, unlike the space.
  const byName = new Map();
  for (const [raw, def] of Object.entries(props)) {
    if (!def || typeof def !== 'object') continue;
    const key = raw.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, { name: raw.trim(), def });
  }

  for (const key of REF_FIELD_PRIORITY) {
    const hit = byName.get(key);
    // Even a known name is vetoed by declared types: a field that accepts
    // video/mp4 is not where a reference image goes, whatever it is called.
    if (hit && isUrlField(hit.def) && !['video', 'audio'].includes(mediaKind(hit.def))) return hit;
  }
  for (const [key, hit] of byName) {
    if (looksLikeRef(key, hit.def)) return hit;
  }
  return null;
}

/** @returns {string|null} the input-image field, null when the model takes none. */
export function detectRefField(props) {
  return findRefField(props)?.name ?? null;
}

/**
 * `refField` and `maxRefs` answer two different questions and must not be
 * conflated. `refField` says WHETHER the model takes references (and where they
 * go); `maxRefs` says HOW MANY at most.
 *
 * `maxRefs: null` alongside a `refField` means "takes them, the limit is not
 * declared" — an array field with no `maxItems`. That is a different fact from
 * `refField: null`, which means the model takes none, and the old code returned
 * null for both. Digging a number out of the prose ("supports up to 2 images")
 * is not on the table: a guessed limit is how a request gets rejected after the
 * money is gone.
 *
 * @returns {{refField: string|null, maxRefs: number|null}}
 */
export function refLimits(props) {
  const found = findRefField(props);
  if (!found) return { refField: null, maxRefs: null };
  return { refField: found.name, maxRefs: itemCeiling(found.def) };
}

/**
 * Where a catalog model wants its references. The catalog is asked first — that
 * is what `sync` recorded — and an entry written before the field existed falls
 * back to its stored schema, so `generate` keeps working without a re-sync.
 *
 * @returns {string|null}
 */
export function modelRefField(model) {
  return model?.limits?.refField ?? detectRefField(model?.inputSchema);
}

/**
 * A field's definition in the stored schema, matched the same forgiving way
 * findRefField matches (see the note there on trailing spaces). `generate` needs
 * it to tell an array field from a single-URL one.
 */
function fieldDef(model, field) {
  if (!field) return null;
  const want = String(field).trim().toLowerCase();
  for (const [raw, def] of Object.entries(model?.inputSchema ?? {})) {
    if (raw.trim().toLowerCase() === want && def && typeof def === 'object') return def;
  }
  return null;
}

export function refFieldDef(model) {
  return fieldDef(model, modelRefField(model));
}

/**
 * The model's file inputs the same way modelRefField answers for references: the
 * catalog first, because that is what `sync` recorded, then the stored schema,
 * so an entry written before the field existed answers without a re-sync.
 *
 * The stored list is also re-derived when it contradicts the pointer into it. A
 * catalog written by 0.4.0 lists video and audio but no images, so its
 * `refField` names a field its own `inputFiles` does not contain — the one state
 * the two must never be in. Re-deriving from the stored schema is what keeps the
 * invariant true for a caller who has not run `sync` since upgrading; when there
 * is no schema to re-derive from, the stored list stands, because a shorter list
 * is still better than an empty one.
 *
 * @returns {{name: string, kind: string|null, maxItems: number|null, role: string|null}[]}
 */
export function modelInputFiles(model) {
  return resolveInputFiles(model?.limits, model?.inputSchema);
}

/**
 * The same resolution the catalog performs when it normalises an entry, kept
 * here so the two cannot answer differently.
 *
 * @param {object} [limits] the stored `limits` (refField, inputFiles)
 * @param {object} [schema] the stored `inputSchema`
 */
export function resolveInputFiles(limits, schema) {
  const stored = Array.isArray(limits?.inputFiles) ? limits.inputFiles : null;
  if (!stored) return inputFiles(schema);

  const ref = limits?.refField;
  // A list that has a home for the refField is a whole answer — that is what
  // `sync` recorded, and it wins.
  if (!ref || stored.some((f) => sameField(f?.name, ref))) return stored;
  if (!schema) return stored;

  // It does not, so it was written by a version that left images out. Re-derive
  // from the schema, and keep whatever the stored list knew that the derivation
  // could not work out for itself — a hand-written entry may carry a kind for a
  // field whose description says nothing at all.
  const merged = new Map();
  for (const f of inputFiles(schema)) merged.set(String(f.name).trim().toLowerCase(), f);
  for (const f of stored) {
    const key = String(f?.name ?? '').trim().toLowerCase();
    if (!key) continue;
    const derived = merged.get(key);
    merged.set(
      key,
      derived
        ? { ...derived, kind: derived.kind ?? f.kind ?? null }
        : { name: String(f.name).trim(), kind: f.kind ?? null, maxItems: f.maxItems ?? null, role: f.role ?? null },
    );
  }
  return [...merged.values()];
}

/** Two field names are the same field — see findRefField on trailing spaces. */
const sameField = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/**
 * One named file input of this model, null when it has no such field. This is
 * what `--file <field>=<path>` is checked against: a field the model does not
 * declare must be refused before the task is created, because kie.ai accepts an
 * unknown field, charges for it and generates without the file.
 *
 * @returns {{name: string, kind: string|null, maxItems: number|null, role: string|null}|null}
 */
export function modelFileField(model, field) {
  return modelInputFiles(model).find((f) => sameField(f.name, field)) ?? null;
}

export function fileFieldDef(model, field) {
  return fieldDef(model, field);
}

/**
 * Files already sitting in one named field of `--input`. The same accounting
 * countInputRefs does for references: a flag appends to what is there, and the
 * declared ceiling applies to the sum.
 *
 * @returns {number}
 */
export function countInputField(input, field) {
  if (!field || !input) return 0;
  const name = String(field).trim();
  const value = input[name] ?? input[`${name} `];
  if (Array.isArray(value)) return value.length;
  return value ? 1 : 0;
}

/**
 * Where a video (or an audio track) goes on this model, null when it takes
 * none. The one place that decides it, for the same reason findRefField is the
 * one place that decides where references go.
 *
 * @param {'video'|'audio'} kind
 */
export function modelMediaField(model, kind) {
  return modelInputFiles(model).find((f) => f.kind === kind) ?? null;
}

export function mediaFieldDef(model, kind) {
  return fieldDef(model, modelMediaField(model, kind)?.name);
}

/**
 * Media of that kind already sitting in `--input`, counted in the model's OWN
 * field. Same role as countInputRefs: `--video` is appended to what is there,
 * not a replacement for it, and the ceiling applies to the sum.
 *
 * @returns {number}
 */
export function countInputMedia(model, input, kind) {
  return countInputField(input, modelMediaField(model, kind)?.name);
}

/**
 * Input images already present in `--input`, counted in the model's OWN field.
 * Counting only `image_urls` understated the input surcharge for every model
 * that names the field differently — and the surcharge is money.
 *
 * @returns {number}
 */
export function countInputRefs(model, input) {
  return countInputField(input, modelRefField(model));
}

/**
 * Bumped whenever parseModelPage starts extracting something it did not extract
 * before. The schema cache (30-day TTL, see fetchModelSpecs) is only valid for
 * the parser that filled it: without this, a model parsed by the old parser
 * would keep its old `modes` and no `refField` for a month after an upgrade —
 * a cached wrong answer, which is the expensive kind.
 *
 * 2 — reference field detected by name AND shape, reported as limits.refField.
 * 3 — video and audio inputs reported as limits.inputFiles, and the declared
 *     "Accepted types:" sentence read in all four spellings kie.ai uses.
 * 4 — limits.inputFiles holds EVERY file input including images, each with a
 *     role; video and audio also detected by name plus prose; schema keys
 *     trimmed and de-duplicated.
 */
export const SPEC_PARSER = 4;

/**
 * Property names as the request format has them: trimmed, and with a key that
 * collides with an earlier one once trimmed dropped rather than kept alongside
 * it. Two docs pages carry a stray space (`image_urls `, `reference_image `),
 * and one of them publishes the spaced and the unspaced spelling of the same
 * field — a consumer reading the schema saw two fields where the model has one.
 *
 * First spelling wins, so the answer does not depend on key order beyond what
 * the page itself states.
 */
export function normalizeSchemaKeys(schema) {
  if (!schema || typeof schema !== 'object') return schema ?? null;
  const out = {};
  for (const [raw, def] of Object.entries(schema)) {
    const name = raw.trim();
    if (name in out) continue;
    out[name] = def;
  }
  return out;
}

/** Extracts everything the catalog needs from a page's OpenAPI block. */
export function parseModelPage(markdown, page) {
  const yaml = extractYamlBlock(markdown);
  if (!yaml) return null;
  const doc = parseYaml(yaml);
  if (!doc?.paths) return null;

  const pathKey = Object.keys(doc.paths).find((p) => /createTask|generate|jobs/i.test(p)) ?? Object.keys(doc.paths)[0];
  const op = doc.paths[pathKey]?.post ?? doc.paths[pathKey]?.get;
  const schema = op?.requestBody?.content?.['application/json']?.schema;
  if (!schema?.properties) return null;

  const modelProp = schema.properties.model;
  const slug = modelProp?.default ?? (Array.isArray(modelProp?.enum) ? modelProp.enum[0] : null);
  if (!slug || typeof slug !== 'string') return null;

  const input = schema.properties.input ?? {};
  // Trimmed and de-duplicated here rather than on read: the stray space is a
  // typo in the docs source, and everything downstream — the stored schema, the
  // field list, the request itself — should never have to know about it.
  const props = normalizeSchemaKeys(input.properties ?? {}) ?? {};

  const inputSchema = {};
  for (const [name, def] of Object.entries(props)) {
    if (!def || typeof def !== 'object') continue;
    inputSchema[name] = {
      type: def.type ?? null,
      ...(def.enum ? { enum: def.enum } : {}),
      ...(def.default !== undefined ? { default: def.default } : {}),
      ...(def.maxLength ? { maxLength: def.maxLength } : {}),
      ...(def.maxItems ? { maxItems: def.maxItems } : {}),
      ...(def.minimum !== undefined ? { minimum: def.minimum } : {}),
      ...(def.maximum !== undefined ? { maximum: def.maximum } : {}),
      ...(def.description ? { description: String(def.description).replace(/\s+/g, ' ').slice(0, 200) } : {}),
    };
  }

  const { refField, maxRefs } = refLimits(props);
  const durField = props.duration ?? props.duration_sec ?? props.video_length;

  const durEnum = Array.isArray(durField?.enum) ? durField.enum.map(Number).filter(Number.isFinite) : null;

  return {
    slug,
    type: guessType(page, slug),
    modes: inferModes(slug, page, props),
    endpoint: pathKey,
    inputSchema: Object.keys(inputSchema).length ? inputSchema : null,
    required: Array.isArray(input.required) ? input.required : null,
    limits: {
      // Whether the model takes references, and where they go. maxRefs alone
      // cannot answer that — see refLimits().
      refField,
      maxRefs,
      // Every file the model takes, images included, each with its field, its
      // ceiling and its role — `refField` above is the entry marked "primary".
      // `modes` cannot stand in for this: wan/2-6-video-to-video takes a video
      // and is listed text-to-video, wan/2-7-videoedit takes one and is listed
      // image-to-image.
      inputFiles: inputFiles(props),
      maxPromptChars: props.prompt?.maxLength ?? null,
      aspectRatios: props.aspect_ratio?.enum ?? props.image_size?.enum ?? null,
      maxDurationSec: durField?.maximum ?? (durEnum?.length ? Math.max(...durEnum) : null),
      resolutions: props.resolution?.enum ?? props.quality?.enum ?? null,
    },
    notes: page.description || null,
    source: page.url.replace(/\.md$/, ''),
    title: page.title,
    specParser: SPEC_PARSER,
  };
}

function inferModes(slug, page, props) {
  const modes = new Set();
  const hay = `${slug} ${page.title}`.toLowerCase();
  if (/text-to-image|t2i/.test(hay)) modes.add('text-to-image');
  if (/image-to-image|edit|i2i/.test(hay)) modes.add('image-to-image');
  if (/text-to-video|t2v/.test(hay)) modes.add('text-to-video');
  if (/image-to-video|i2v/.test(hay)) modes.add('image-to-video');
  if (/text-to-music|music|suno/.test(hay)) modes.add('text-to-music');
  if (!modes.size) {
    // The name says nothing about the mode, so the schema answers instead. Same
    // detection as the catalog uses, so a model that accepts images is never
    // listed as text-only: nano-banana-pro (image_input) used to be.
    //
    // Both modes when the schema has both a prompt and a reference field — that
    // is not a hedge, it is what the model does: nano-banana-pro generates from
    // a prompt AND edits from images. Picking one would hide it from half the
    // listings.
    const hasRefs = !!detectRefField(props);
    const hasPrompt = !!props.prompt;
    const t = guessType(page, slug);
    if (t === 'image') {
      if (hasPrompt || !hasRefs) modes.add('text-to-image');
      if (hasRefs) modes.add('image-to-image');
    }
    if (t === 'video') {
      if (hasPrompt || !hasRefs) modes.add('text-to-video');
      if (hasRefs) modes.add('image-to-video');
    }
  }
  return [...modes];
}

const SPEC_TTL_DAYS = 30;

/**
 * A model's parameter schema changes far less often than its price — almost
 * never after publication. Hence its own, much longer TTL: a page parsed once is
 * not re-read for 30 days. The price is still refreshed on every sync (see
 * fetchPricing) — price freshness does not depend on the schema cache.
 *
 * @param {Map<string, {spec: object, fetchedAt: string}>} cache keyed by page.url
 */
export async function fetchModelSpecs(pages, { timeoutMs = 30_000, onProgress, cache = new Map(), force = false } = {}) {
  const specs = [];
  const failed = [];
  const reused = [];
  let done = 0;
  const now = Date.now();
  const ttlMs = SPEC_TTL_DAYS * 86_400_000;

  const marketPages = pages.filter((p) => p.isMarket);
  const queue = [...marketPages];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const page = queue.shift();
      if (!page) break;

      const cached = cache.get(page.url);
      if (!force && cached && now - Date.parse(cached.fetchedAt) < ttlMs) {
        // A cached entry with spec === null records a page that yielded nothing
        // last time. Remembering that is what keeps a refresh cheap: roughly
        // every second page in the registry has no parsable OpenAPI block, and
        // without a negative entry those get re-fetched on every single run.
        if (cached.spec) specs.push(cached.spec);
        reused.push(page.url);
        done++;
        onProgress?.({ stage: 'specs', done, total: marketPages.length, reused: reused.length });
        continue;
      }

      try {
        const md = await getText(page.url, timeoutMs);
        const spec = parseModelPage(md, page);
        if (spec) specs.push({ ...spec, specFetchedAt: new Date().toISOString() });
        else failed.push({ url: page.url, reason: 'no slug or schema found' });
      } catch (e) {
        failed.push({ url: page.url, reason: e.message });
      }
      done++;
      onProgress?.({ stage: 'specs', done, total: marketPages.length, reused: reused.length });
    }
  });
  await Promise.all(workers);
  return { specs, failed, reused: reused.length };
}

/** Builds a "page url → already parsed spec" cache from the previous catalog. */
export function specCacheFromModels(models) {
  const cache = new Map();
  for (const m of models) {
    if (!m.source || !m.inputSchema) continue; // nothing to cache without a schema
    // A spec left by an older parser is not reused: it was read with narrower
    // rules, so its modes and limits may be wrong in ways only a re-read fixes.
    if (m.specParser !== SPEC_PARSER) continue;
    cache.set(`${m.source}.md`, {
      fetchedAt: m.specFetchedAt ?? m.fetchedAt,
      spec: {
        slug: m.id, type: m.type, modes: m.modes ?? [], endpoint: m.endpoint,
        inputSchema: m.inputSchema, required: m.required, limits: m.limits,
        notes: m.notes, source: m.source, title: m.title,
        specParser: m.specParser, specFetchedAt: m.specFetchedAt ?? m.fetchedAt,
      },
    });
  }
  return cache;
}

// ── 4. Matching prices to slugs ──────────────────────────────────────────────

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The price list speaks in families ("seedream 5 Pro"), the docs in per-mode
 * slugs ("seedream/5-pro-text-to-image"). Matching happens in two passes: family
 * first, then mode taken from the variant field.
 */
const MODE_PATTERNS = [
  [/text[\s\-_]*to[\s\-_]*image|\bt2i\b/i, 'text-to-image'],
  [/image[\s\-_]*to[\s\-_]*image|\bi2i\b|\bedit\b|input image/i, 'image-to-image'],
  [/text[\s\-_]*to[\s\-_]*video|\bt2v\b/i, 'text-to-video'],
  [/image[\s\-_]*to[\s\-_]*video|\bi2v\b|\br2v\b/i, 'image-to-video'],
  [/text[\s\-_]*to[\s\-_]*music|\bmusic\b/i, 'text-to-music'],
];

const detectMode = (text) => MODE_PATTERNS.find(([re]) => re.test(String(text ?? '')))?.[1] ?? null;

/** Strips the mode suffix off a slug, leaving the family key. */
const MODE_SUFFIX = /[-/](text-to-image|image-to-image|text-to-video|image-to-video|image-edit|edit|remix|t2i|i2i|t2v|i2v|r2v)$/;

function familyKeys(raw) {
  const base = String(raw ?? '');
  const stripped = base.replace(MODE_SUFFIX, '');
  const keys = new Set();

  const add = (s) => {
    const k = norm(s);
    if (k.length >= 3) keys.add(k);
  };

  add(base);
  add(stripped);
  // Filler words and versions: "Qwen image 3.0 Pro" ↔ "qwen3/pro-text-to-image"
  const loose = stripped
    .replace(/\b(api|model|models|the)\b/gi, ' ')
    .replace(/(\d)\.0\b/g, '$1');
  add(loose);
  add(loose.replace(/\b(image|video|audio|music)\b/gi, ' '));
  return [...keys];
}

function buildFamilyIndex(specs) {
  const index = new Map();
  for (const s of specs) {
    const sources = [s.slug, s.slug.split('/').pop(), s.title, s.title.replace(/\s*-\s*/g, ' ')];
    for (const src of sources) {
      for (const k of familyKeys(src)) {
        if (!index.has(k)) index.set(k, new Set());
        index.get(k).add(s);
      }
    }
  }
  return index;
}

/**
 * @param {Map<string, object>} bySlug every parsed spec, keyed by its exact slug
 * @returns {object[]} the specs a price row belongs to. An empty array means the
 * match failed. Assigning a price by guesswork is forbidden: an empty result is
 * more honest than a wrong one.
 */
function matchSpecs(row, index, bySlug) {
  // The source named the model outright — take it and skip the guessing entirely.
  if (row.slug) {
    const exact = bySlug.get(row.slug);
    if (exact) return [exact];
    // A slug we have no docs page for. Falling back to the name heuristic here
    // would be actively harmful: "qwen3/pro-image-to-image" would land on
    // "qwen3/pro-text-to-image" through the shared family key and quietly put
    // the wrong price on a real model. An explicit name that we cannot resolve
    // means the model is missing, not that some neighbour will do.
    return [];
  }

  // No machine-readable slug, so back to matching names. The anchor's last path
  // segment belongs here: for rows like "Qwen z-image, text-to-image, 1.0s" the
  // product URL (kie.ai/z-image) is the only thing that names the model at all —
  // the display text names the vendor and the mode instead.
  const anchorTail = String(row.anchor ?? '').split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
  const candidates = [row.base, anchorTail, row.display];

  let family = null;
  for (const c of candidates) {
    for (const k of familyKeys(c)) {
      const hit = index.get(k);
      if (hit?.size) { family = [...hit]; break; }
    }
    if (family) break;
  }
  if (!family) return [];
  if (family.length === 1) return family;

  // Several models in the family — split them by the mode from the price variant.
  const mode = detectMode(row.variant) ?? detectMode(row.display);
  if (!mode) return family;                       // one price for the whole family
  const byMode = family.filter((s) => s.modes?.includes(mode));
  return byMode.length ? byMode : [];
}

// ── 5. Classifying price variants ────────────────────────────────────────────

/**
 * Some price rows are not the generation price but an input surcharge: "input,
 * 2K", "input image, First image free", "image input". Taking those as the main
 * price understates the estimate several times over, so variants are separated.
 */
const INPUT_VARIANT = /(^|[,\s])input($|[,\s])|input image|image input|first image free|additional image|per\s+image\s+input/i;

export function classifyVariant(v) {
  if (INPUT_VARIANT.test(v.variant ?? '')) return 'input';
  return 'output';
}

/**
 * The model's main price. With several output variants (usually different
 * resolutions) the honest answer is a range, not a single number: which variant
 * applies depends on the request parameters.
 */
export function classifyPrice(model) {
  const priced = model.priceVariants.filter((v) => Number.isFinite(v.credits));
  if (!priced.length) return;

  for (const v of priced) v.kind = classifyVariant(v);

  const inputs = priced.filter((v) => v.kind === 'input');
  let outputs = priced.filter((v) => v.kind === 'output');

  // Different units among the "output" variants mean different OPERATIONS of the
  // model (per-second generation plus a separate per-operation upscale on the
  // same docs page), not a price spread for one and the same action. They must
  // not be merged into a range: multiplying the upper bound by duration would
  // turn an upscale (charged per operation, not per second) into a fictional
  // number that never appears on a real invoice. The dominant unit is taken as
  // the base generation price; the rest become auxiliary — visible in
  // priceVariants, but excluded from the estimate and from resolvePrice().
  const unitCounts = new Map();
  for (const v of outputs) unitCounts.set(v.unit, (unitCounts.get(v.unit) ?? 0) + 1);
  if (unitCounts.size > 1) {
    // "Upscale" is a separate, explicitly named operation (kie even has
    // dedicated Topaz Image/Video Upscale models) — it is never the main one,
    // even when the price list carries more upscale variants. Counting by
    // frequency is dangerous here: 3 upscales against 3 generations is a tie,
    // and the naive count did once genuinely pick upscale as the main operation.
    const upscaleVariants = outputs.filter((v) => /\bupscale\b/i.test(v.variant ?? ''));
    const genVariants = outputs.filter((v) => !/\bupscale\b/i.test(v.variant ?? ''));
    const dominantUnit =
      upscaleVariants.length && genVariants.length
        ? genVariants[0].unit
        : [...unitCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    for (const v of outputs) if (v.unit !== dominantUnit) v.kind = 'auxiliary';
    outputs = outputs.filter((v) => v.unit === dominantUnit);
  }

  const basisSet = outputs.length ? outputs : priced;

  const min = basisSet.reduce((a, b) => (a.credits <= b.credits ? a : b));
  const max = basisSet.reduce((a, b) => (a.credits >= b.credits ? a : b));
  const isRange = min.credits !== max.credits;

  model.price = {
    unit: min.unit ?? max.unit,
    credits: min.credits,
    creditsMax: max.credits,
    usd: min.usd,
    usdMax: max.usd,
    batch: min.batch ?? 1,
    variants: basisSet.length,
    basis: isRange ? 'range' : 'single',
    // Surcharge for input images, where the service charges one separately.
    inputSurcharge: inputs.length
      ? { credits: Math.min(...inputs.map((v) => v.credits)), unit: inputs[0].unit }
      : null,
  };
}

// ── 6. Exact price for a specific request ────────────────────────────────────

/**
 * A price range almost always means "the price depends on a request parameter"
 * (resolution, presence of video/audio on the input) — and that parameter is
 * known BEFORE generation, in --input. We resolve it to a concrete number
 * wherever that can be done honestly: from an enum field of the schema, or from
 * a documented billing rule ("cheaper with video on the input", as kie.ai/pricing
 * states explicitly).
 *
 * A missing axis is never guessed: an unresolved axis simply does not take part
 * in the narrowing, and the function returns a range instead of an exact number.
 */
const RESOLUTION_TOKENS = ['4k', '2k', '1.5k', '1k', '1080p', '1080', '720p', '720', '480p', '480', '360p', '360'];

function extractResolutionToken(text) {
  const t = norm(text);
  for (const tok of RESOLUTION_TOKENS) {
    if (t.includes(norm(tok))) return tok;
  }
  return null;
}

const extractVideoPresence = (t) => (/with video/i.test(t) ? true : /no video|without video/i.test(t) ? false : null);
const extractAudioPresence = (t) => (/with audio/i.test(t) ? true : /without audio|no audio/i.test(t) ? false : null);

/**
 * @param {object} model normalised catalog model (price, priceVariants, inputSchema)
 * @param {object} [input] request parameters (--input, merged with --prompt)
 * @param {string[]} [refs] references (--ref), used to detect video/reference input
 * @param {{video?: string[], audio?: string[]}} [media] files passed as --video
 *   and --audio. They are not in `input` yet at estimate time — they land in the
 *   model's own field only after preflight — and a price axis that ignored them
 *   would quote "no video on input" for a call that carries one.
 * @returns {null|{credits:number, usd:?number, unit:?string, exact:true, narrowedBy:string[]}|
 *                {credits:number, creditsMax:number, exact:false, narrowedBy:string[], remaining:number, total:number}}
 *   null — the model has no price variants at all (so the price is single anyway, see classifyPrice)
 */
export function resolvePrice(model, input = {}, refs = [], media = {}) {
  const outputs = (model.priceVariants || []).filter((v) => v.kind === 'output' && Number.isFinite(v.credits));
  if (!outputs.length) return null;
  if (outputs.length === 1) {
    return { credits: outputs[0].credits, usd: outputs[0].usd ?? null, unit: outputs[0].unit ?? null, exact: true, narrowedBy: [] };
  }

  let candidates = outputs;
  const narrowedBy = [];
  // Fields that WOULD genuinely decide the variant but are set neither in the
  // input nor by a schema default. Unlike narrowedBy, this is not "no suitable
  // field found at all" but "the field exists, just tell us which value".
  const missingFields = [];

  if (outputs.some((v) => extractVideoPresence(v.variant) != null)) {
    // "Something on the input" — references passed as --ref, images already in
    // the model's own field, or a video (as --video, or already in the field
    // this model names for one). The field names come from the schema (see
    // modelRefField / modelMediaField): naming a couple of them here by hand is
    // what made this module disagree with itself about what a reference field is.
    const hasVideoInput =
      refs.length > 0 ||
      countInputRefs(model, input) > 0 ||
      (media.video?.length ?? 0) > 0 ||
      countInputMedia(model, input, 'video') > 0 ||
      !!input?.first_frame_url;
    const filtered = candidates.filter((v) => extractVideoPresence(v.variant) == null || extractVideoPresence(v.variant) === hasVideoInput);
    if (filtered.length) {
      candidates = filtered;
      narrowedBy.push(`video on input: ${hasVideoInput ? 'yes' : 'no'}`);
    }
  }

  if (outputs.some((v) => extractAudioPresence(v.variant) != null)) {
    const hasAudio =
      (media.audio?.length ?? 0) > 0 ||
      countInputMedia(model, input, 'audio') > 0 ||
      input?.with_audio === true;
    const filtered = candidates.filter((v) => extractAudioPresence(v.variant) == null || extractAudioPresence(v.variant) === hasAudio);
    if (filtered.length) {
      candidates = filtered;
      narrowedBy.push(`audio on input: ${hasAudio ? 'yes' : 'no'}`);
    }
  }

  if (outputs.some((v) => extractResolutionToken(v.variant))) {
    const resField = Object.entries(model.inputSchema || {}).find(
      ([, def]) => Array.isArray(def?.enum) && def.enum.some((ev) => extractResolutionToken(ev)),
    );
    if (resField) {
      const resValue = input?.[resField[0]] ?? resField[1].default;
      if (resValue != null) {
        const token = extractResolutionToken(String(resValue));
        if (token) {
          const filtered = candidates.filter((v) => !extractResolutionToken(v.variant) || extractResolutionToken(v.variant) === token);
          if (filtered.length) {
            candidates = filtered;
            narrowedBy.push(`${resField[0]}=${resValue}`);
          }
        }
      } else {
        // The deciding field exists — it simply was not set.
        missingFields.push({ field: resField[0], values: resField[1].enum });
      }
    }
  }

  const distinctCredits = new Set(candidates.map((v) => v.credits));
  if (distinctCredits.size === 1) {
    const v = candidates[0];
    return { credits: v.credits, usd: v.usd ?? null, unit: v.unit ?? null, exact: true, narrowedBy };
  }
  return {
    credits: Math.min(...candidates.map((v) => v.credits)),
    creditsMax: Math.max(...candidates.map((v) => v.credits)),
    exact: false,
    narrowedBy,
    missingFields,
    remaining: candidates.length,
    total: outputs.length,
  };
}

// ── 7. Catalog assembly ──────────────────────────────────────────────────────

/**
 * @param {object[]} [previousModels] models from the previous catalog. Their
 * parsed schemas are reused while within SPEC_TTL_DAYS — most models do not
 * change their schema between releases, and kie's docs pages do not support
 * conditional GET, so remembering the previous parse is the only way to avoid
 * spending network on them again.
 * @param {boolean} [force] ignore the schema cache and re-parse everything
 * @param {object[]} [pages] a previously fetched page registry. Passing it skips
 * the llms.txt request — useful for callers that rebuild prices often but keep
 * the page list, since the list changes about as rarely as the schemas do.
 * @param {Map} [specCache] a ready-made url → {spec, fetchedAt} map, used instead
 * of deriving one from previousModels. Entries with spec === null mark pages
 * already known to carry no schema.
 */
export async function buildCatalog({ timeoutMs = 30_000, onProgress, previousModels = [], force = false, pages = null, specCache = null } = {}) {
  onProgress?.({ stage: 'start' });

  const [pricing, registry] = await Promise.all([
    fetchPricing({ timeoutMs, onProgress }),
    pages?.length ? Promise.resolve(pages) : fetchRegistry({ timeoutMs }),
  ]);
  debug(`pricing: ${pricing.rows.length} rows, registry: ${registry.length} pages`);

  const cache = specCache ?? specCacheFromModels(previousModels);
  const { specs, failed, reused } = await fetchModelSpecs(registry, { timeoutMs, onProgress, cache, force });
  debug(`specs parsed: ${specs.length} (reused ${reused}), failed: ${failed.length}`);

  const rate = deriveCreditRate(pricing.rows);
  const index = buildFamilyIndex(specs);

  const byslug = new Map();
  for (const s of specs) {
    byslug.set(s.slug, {
      id: s.slug,
      provider: 'kie',
      type: s.type,
      modes: s.modes,
      price: { unit: null, credits: null, usd: null, variants: 0, basis: null },
      priceVariants: [],
      limits: s.limits,
      inputSchema: s.inputSchema,
      required: s.required,
      endpoint: s.endpoint,
      notes: s.notes,
      title: s.title,
      source: s.source,
      verified: true,
      fetchedAt: pricing.fetchedAt,       // PRICE freshness — refreshed on every sync
      specFetchedAt: s.specFetchedAt,     // SCHEMA freshness — its own, far rarer
      specParser: s.specParser ?? SPEC_PARSER, // which parser read that schema
    });
  }

  const specBySlug = new Map(specs.map((s) => [s.slug, s]));

  const unmatched = [];
  for (const row of pricing.rows) {
    const matched = matchSpecs(row, index, specBySlug);
    if (!matched.length) {
      unmatched.push({
        display: row.display,
        // Present = kie.ai names the model but publishes no docs page for it.
        // These are the rows worth acting on: the slug is known, so the model
        // can be added deliberately (`catalog add`) instead of guessed at.
        slug: row.slug ?? null,
        anchor: row.anchor ?? null,
        credits: row.credits,
        unit: row.unit,
        usd: row.usd,
        category: row.category,
      });
      continue;
    }
    for (const spec of matched) {
      const model = byslug.get(spec.slug);
      if (!model) continue;
      model.priceVariants.push({
        variant: row.variant, credits: row.credits, unit: row.unit,
        unitRaw: row.unitRaw, batch: row.batch, usd: row.usd,
      });
      if (!model.type && row.category) model.type = row.category === 'music' ? 'audio' : row.category;
      if (!model.vendor && row.vendor) model.vendor = row.vendor;
    }
  }

  for (const model of byslug.values()) classifyPrice(model);

  const models = [...byslug.values()];
  const withPrice = models.filter((m) => m.price.credits != null).length;

  // A model whose mode says it takes an image, with no field to put one in, is a
  // contradiction — either kie.ai publishes a schema that does not match the
  // model, or this parser learned a field name it does not know yet. Either way
  // it must be SAID, not swallowed: the whole class of bug this catalog had was
  // "the model takes references, the catalog quietly says it does not".
  const imageInputMissing = models
    .filter((m) => (m.modes ?? []).some((x) => x === 'image-to-image' || x === 'image-to-video'))
    .filter((m) => !m.limits?.refField)
    .map((m) => m.id);
  // Split the leftovers: rows naming a slug we have no page for are actionable,
  // rows carrying only a shop-window name are not.
  const unmatchedNamed = [...new Set(unmatched.filter((u) => u.slug).map((u) => u.slug))];

  return {
    models,
    rate,
    // Returned so the caller can cache it and pass it back as `pages` next time.
    pages: registry,
    stats: {
      priceRows: pricing.rows.length,
      registryPages: registry.length,
      specsParsed: specs.length,
      specsFetched: specs.length - reused,
      specsReused: reused,
      specsFailed: failed.length,
      models: models.length,
      withPrice,
      withoutPrice: models.length - withPrice,
      withRefField: models.filter((m) => m.limits?.refField).length,
      // What the web wrapper splits "Create video" from "Edit video" by. Counted
      // here so a parser change that quietly loses them is visible in one line
      // of sync output rather than in a screen that silently stops offering the
      // attach button.
      withVideoInput: models.filter((m) => (m.limits?.inputFiles ?? []).some((f) => f.kind === 'video')).length,
      withAudioInput: models.filter((m) => (m.limits?.inputFiles ?? []).some((f) => f.kind === 'audio')).length,
      // Models with a SECOND image input — a closing frame, a mask, a character
      // reference. Counted for the same reason: these were the fields nothing
      // could name while refField was the only answer, and a rule change that
      // quietly loses them again should show up here rather than in a screen
      // that stops offering the slot.
      withExtraImageInput: models.filter(
        (m) => (m.limits?.inputFiles ?? []).filter((f) => f.kind === 'image' && f.name !== m.limits?.refField).length > 0,
      ).length,
      imageInputMissing: imageInputMissing.length,
      unmatchedPrices: unmatched.length,
      unmatchedNamed: unmatchedNamed.length,
      pricedBySlug: pricing.rows.filter((r) => r.slug).length,
    },
    unmatched,
    unmatchedNamed,
    // Models that claim an image on the input and have nowhere to put one.
    imageInputMissing,
    failed,
    fetchedAt: pricing.fetchedAt,
  };
}
