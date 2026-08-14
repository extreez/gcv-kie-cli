/**
 * The reference field, checked against the WHOLE published catalog — all 135
 * kie.ai models as of 2026-08-13, not a handful of examples.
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

import { refLimits, detectInputFileFields } from '../src/registry.mjs';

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
