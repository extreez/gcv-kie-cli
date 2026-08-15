/**
 * The input files — reference images, video and audio — checked against the
 * WHOLE published catalog: all 135 kie.ai models as of 2026-08-13, not a handful
 * of examples.
 *
 * fixtures/catalog-schemas.json is a snapshot of every model's input schema,
 * reduced to what the detection actually reads: field name, type, item limit,
 * whether the field declares accepted file types, and whether its description
 * mentions an image. Each entry carries the expected {refField, maxRefs}.
 *
 * Those expectations were reviewed by hand, not merely recorded: 76 models take
 * reference images, 59 take none, and the three models that name an image in
 * their id while publishing no field for one are listed in KNOWN_CONTRADICTIONS
 * below with the reason. Regenerating the file without re-reviewing it would
 * turn this test into a rubber stamp.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { refLimits, detectInputFileFields, mediaInputs } from '../src/registry.mjs';

const CATALOG = JSON.parse(readFileSync(new URL('./fixtures/catalog-schemas.json', import.meta.url), 'utf8'));

/** Rebuilds a schema the detector can read from the reduced fixture. */
function schemaOf(entry) {
  const props = {};
  for (const [name, f] of Object.entries(entry.fields)) {
    const def = { type: f.type };
    if (f.maxItems) def.maxItems = f.maxItems;
    if (f.enum) def.enum = ['a', 'b'];
    if (f.accepts) def.description = `(File URL after upload, not file content; Accepted types: ${f.accepts})`;
    else if (f.mentionsImage) def.description = 'image on the input';
    props[name] = def;
  }
  return props;
}

/**
 * Models that name an image in their id or mode while their published schema has
 * none. Every one was checked against its docs page: this is kie.ai's data, not
 * a detection failure. `sync` reports them, and `generate --ref` refuses them
 * (exit 11) instead of billing a generation that ignores the reference.
 */
const KNOWN_CONTRADICTIONS = new Map([
  ['qwen2/image-edit', 'kie.ai serves it the qwen2/text-to-image page, which has no image field'],
  ['grok-imagine/upscale', 'upscales a previous task by task_id — it takes no file at all'],
  ['topaz/video-upscale', 'takes a video (video_url), not a reference image'],
]);

test('the fixture covers the whole catalog', () => {
  assert.ok(CATALOG.length >= 135, `expected the full catalog, got ${CATALOG.length} models`);
  assert.equal(CATALOG.filter((m) => m.expect.refField).length, 76);
});

test('every model resolves to the reviewed reference field', () => {
  const wrong = [];
  for (const entry of CATALOG) {
    const got = refLimits(schemaOf(entry));
    if (got.refField !== entry.expect.refField || got.maxRefs !== entry.expect.maxRefs) {
      wrong.push(`${entry.id}: expected ${JSON.stringify(entry.expect)}, got ${JSON.stringify(got)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('a model that takes an image on the input always has somewhere to put it', () => {
  // The invariant behind the whole fix. A model listed as image-to-* with
  // refField null is precisely the state that used to make --ref vanish.
  const broken = [];
  for (const entry of CATALOG) {
    const takesImage = entry.modes.some((m) => m === 'image-to-image' || m === 'image-to-video');
    if (!takesImage) continue;
    if (refLimits(schemaOf(entry)).refField) continue;
    if (KNOWN_CONTRADICTIONS.has(entry.id)) continue;
    broken.push(entry.id);
  }
  assert.deepEqual(broken, []);
});

test('a schema field that declares an image type is never left unclassified', () => {
  // The other direction: no model may carry a field kie.ai marks as taking an
  // image while the catalog reports no reference field. A new model with a field
  // name nobody has seen yet lands here first.
  const missed = [];
  for (const entry of CATALOG) {
    const props = schemaOf(entry);
    const { refField } = refLimits(props);
    if (refField) continue;
    const images = detectInputFileFields(props).filter((f) => f.kind === 'image');
    // A mask or a closing frame is an image field on purpose excluded — those
    // are named by role, so they are allowed to be here.
    const notByRole = images.filter((f) => !/mask|last|end|tail/i.test(f.name));
    if (notByRole.length) missed.push(`${entry.id}: ${notByRole.map((f) => f.name).join(', ')}`);
  }
  assert.deepEqual(missed, []);
});

test('no reference field is ever a video or audio input', () => {
  const wrong = [];
  for (const entry of CATALOG) {
    const { refField } = refLimits(schemaOf(entry));
    if (!refField) continue;
    const kind = detectInputFileFields(schemaOf(entry)).find((f) => f.name === refField)?.kind;
    if (kind === 'video' || kind === 'audio') wrong.push(`${entry.id}: ${refField} takes ${kind}`);
  }
  assert.deepEqual(wrong, []);
});

// ── Video and audio on the input ─────────────────────────────────────────────

/**
 * The models kie.ai currently takes a video from, and the field each names.
 * Written out rather than counted: a count that drifts can be "fixed" by
 * changing the number, and the list is what the web wrapper's "Edit video" tab
 * is actually made of.
 */
const VIDEO_INPUTS = {
  'kling-3.0/motion-control': 'video_urls',
  'wan/2-2-animate-move': 'video_url',
  'wan/2-2-animate-replace': 'video_url',
  'wan/2-6-video-to-video': 'video_urls',
  'wan/2-6-flash-video-to-video': 'video_urls',
  'wan/2-7-videoedit': 'video_url',
  'topaz/video-upscale': 'video_url',
  'happyhorse/video-edit': 'video_url',
  'volcengine/video-to-video-lip-sync': 'video_url',
};

const AUDIO_INPUTS = {
  'kling/ai-avatar-standard': 'audio_url',
  'kling/ai-avatar-pro': 'audio_url',
  'wan/2-2-a14b-speech-to-video-turbo': 'audio_url',
  'wan/2-7-text-to-video': 'audio_url',
  'wan/2-7-image-to-video': 'driving_audio_url',
  'infinitalk/from-audio': 'audio_url',
  'elevenlabs/audio-isolation': 'audio_url',
  'omnihuman-1-5': 'audio_url',
  'volcengine/video-to-video-lip-sync': 'audio_url',
};

const fieldsOfKind = (entry, kind) =>
  mediaInputs(schemaOf(entry))
    .filter((f) => f.kind === kind)
    .map((f) => f.name);

test('exactly these models take a video, in exactly these fields', () => {
  const got = {};
  for (const entry of CATALOG) {
    const fields = fieldsOfKind(entry, 'video');
    if (fields.length) got[entry.id] = fields.join(',');
  }
  assert.deepEqual(got, VIDEO_INPUTS);
});

test('exactly these models take an audio track, in exactly these fields', () => {
  const got = {};
  for (const entry of CATALOG) {
    const fields = fieldsOfKind(entry, 'audio');
    if (fields.length) got[entry.id] = fields.join(',');
  }
  assert.deepEqual(got, AUDIO_INPUTS);
});

test('modes cannot answer the question inputFiles answers', () => {
  // The reason this field exists at all. Not one of the nine models that take a
  // video is filed under a mode that says so: five are text-to-video, two
  // image-to-video, two image-to-image. A wrapper splitting "create" from "edit"
  // by mode gets all nine wrong.
  const misfiled = Object.keys(VIDEO_INPUTS).filter((id) => {
    const modes = CATALOG.find((e) => e.id === id)?.modes ?? [];
    return !modes.some((m) => m.startsWith('video-to-'));
  });
  assert.equal(misfiled.length, 9, `modes now describe video input for: ${misfiled.join(', ')}`);
});

test('a model may take video and audio at once', () => {
  // Not alternatives: the lip-sync model needs both, and a shape that allowed
  // only one kind per model would have to drop one of them.
  const lipSync = CATALOG.find((e) => e.id === 'volcengine/video-to-video-lip-sync');
  assert.deepEqual(fieldsOfKind(lipSync, 'video'), ['video_url']);
  assert.deepEqual(fieldsOfKind(lipSync, 'audio'), ['audio_url']);
});

test('no reference image is repeated among the media inputs', () => {
  // refField is the single place that decides where images go. If an image field
  // also turned up in inputFiles, the two answers could start to differ — which
  // is the whole bug class 0.3.0 closed.
  const wrong = [];
  for (const entry of CATALOG) {
    const props = schemaOf(entry);
    const { refField } = refLimits(props);
    for (const f of mediaInputs(props)) {
      if (f.name === refField) wrong.push(`${entry.id}: ${f.name} is both the refField and a ${f.kind} input`);
      if (f.kind === 'image') wrong.push(`${entry.id}: ${f.name} is an image and does not belong here`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('every media input carries an honest ceiling', () => {
  for (const entry of CATALOG) {
    for (const f of mediaInputs(schemaOf(entry))) {
      assert.ok(
        f.maxItems === null || (Number.isInteger(f.maxItems) && f.maxItems > 0),
        `${entry.id}: ${f.name} maxItems ${f.maxItems}`,
      );
    }
  }
});

test('every declared maxRefs is a positive number or an honest null', () => {
  for (const entry of CATALOG) {
    const { refField, maxRefs } = refLimits(schemaOf(entry));
    if (!refField) {
      assert.equal(maxRefs, null, `${entry.id}: a limit without a field to apply it to`);
      continue;
    }
    assert.ok(maxRefs === null || (Number.isInteger(maxRefs) && maxRefs > 0), `${entry.id}: maxRefs ${maxRefs}`);
  }
});
