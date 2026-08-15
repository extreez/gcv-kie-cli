/**
 * Where a model's input images live, and how many it takes.
 *
 * The fixtures are copies of real inputSchema fragments from docs.kie.ai, not
 * invented shapes: the bug these tests pin down was caused by a hand-written
 * list of field names that did not match what kie.ai actually publishes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  refLimits,
  detectRefField,
  detectInputFileFields,
  countInputRefs,
  modelRefField,
  refFieldDef,
  parseModelPage,
} from '../src/registry.mjs';

/** The sentence kie.ai appends to every file-URL field. */
const accepts = (types) => `(File URL after upload, not file content; Accepted types: ${types})`;

// ── refLimits: field + ceiling ───────────────────────────────────────────────

test('image_urls with maxItems — field and exact ceiling (google/nano-banana-edit)', () => {
  const props = {
    prompt: { type: 'string' },
    image_urls: { type: 'array', maxItems: 10 },
  };
  assert.deepEqual(refLimits(props), { refField: 'image_urls', maxRefs: 10 });
});

test('image_urls without maxItems — supported, ceiling undeclared (kling/v3-turbo-image-to-video)', () => {
  const props = {
    prompt: { type: 'string' },
    image_urls: { type: 'array', description: 'URL of the image to be used for the video' },
  };
  // maxRefs null next to a refField means "no limit declared", NOT "no refs".
  assert.deepEqual(refLimits(props), { refField: 'image_urls', maxRefs: null });
});

test('a number in the description is not a limit (pixverse-v6/image-to-video)', () => {
  const props = {
    image_urls: { type: 'array', description: 'Image URLs, supports up to 2 images, single image size not exceeding 20 MB' },
  };
  // "up to 2 images" is prose. Reading a limit out of it would be a guess.
  assert.equal(refLimits(props).maxRefs, null);
});

test('image_input — the field nano-banana-pro actually uses', () => {
  const props = {
    prompt: { type: 'string' },
    image_input: { type: 'array', maxItems: 8, description: 'Input images to transform or use as reference' },
  };
  assert.deepEqual(refLimits(props), { refField: 'image_input', maxRefs: 8 });
});

test('image — a single URL, so exactly one reference (recraft/remove-background)', () => {
  const props = { image: { type: 'string', description: 'Image to remove background from' } };
  assert.deepEqual(refLimits(props), { refField: 'image', maxRefs: 1 });
});

test('reference_image_urls is recognised (ideogram/character)', () => {
  const props = { prompt: { type: 'string' }, reference_image_urls: { type: 'array' } };
  assert.equal(detectRefField(props), 'reference_image_urls');
});

test('first_frame_url is recognised, and a reference field outranks it (bytedance/seedance-2)', () => {
  assert.equal(detectRefField({ first_frame_url: { type: 'string' } }), 'first_frame_url');
  assert.equal(refLimits({ first_frame_url: { type: 'string' } }).maxRefs, 1);

  const seedance = {
    prompt: { type: 'string' },
    first_frame_url: { type: 'string' },
    last_frame_url: { type: 'string' },
    reference_image_urls: { type: 'array', maxItems: 9 },
  };
  // A reference is what the user handed us; the opening frame is a different role.
  assert.deepEqual(refLimits(seedance), { refField: 'reference_image_urls', maxRefs: 9 });
});

test('a model with no image field takes no references', () => {
  const props = {
    prompt: { type: 'string', maxLength: 5000 },
    aspect_ratio: { type: 'string', enum: ['1:1', '16:9'] },
    image_size: { type: 'string', enum: ['1K', '2K'] },
    num_images: { type: 'integer', maximum: 4 },
  };
  assert.deepEqual(refLimits(props), { refField: null, maxRefs: null });
});

test('a mask is not a reference', () => {
  assert.equal(detectRefField({ prompt: { type: 'string' }, mask_url: { type: 'string' } }), null);
});

test('closing frames are not references either', () => {
  assert.equal(detectRefField({ last_frame_url: { type: 'string' }, end_image_url: { type: 'string' } }), null);
});

test('an unlisted but reference-shaped field still counts (wan/2-7-r2v)', () => {
  assert.equal(detectRefField({ reference_image: { type: 'array', maxItems: 5 } }), 'reference_image');
  assert.equal(detectRefField({ image_references: { type: 'array', maxItems: 7 } }), 'image_references');
});

test('a trailing space in a docs property name does not hide the field (happyhorse/image-to-video)', () => {
  const props = { prompt: { type: 'string' }, 'image_urls ': { type: 'array', maxItems: 1 } };
  assert.deepEqual(refLimits(props), { refField: 'image_urls', maxRefs: 1 });
});

test('a field named after nothing at all is found by its declared types (flux-2, gpt-image)', () => {
  // input_urls names neither an image nor a reference. Nine models use it, every
  // one of them image-to-image, and a name-only rule missed all nine.
  const props = {
    prompt: { type: 'string' },
    input_urls: { type: 'array', maxItems: 8, description: `Input reference images (1-8 images). ${accepts('image/jpeg, image/png')}` },
  };
  assert.deepEqual(refLimits(props), { refField: 'input_urls', maxRefs: 8 });
});

test('declared types outrank the prose (wan/2-6-video-to-video)', () => {
  // kie.ai describes this one as "The URL of the image used to generate video"
  // while declaring video/mp4. The types are right and the sentence is not.
  const props = {
    prompt: { type: 'string' },
    video_urls: { type: 'array', description: `The URL of the image used to generate video ${accepts('video/mp4')}` },
  };
  assert.equal(detectRefField(props), null);
});

test('an audio field is not a reference either (kling/ai-avatar)', () => {
  const props = {
    image_url: { type: 'string', description: accepts('image/jpeg, image/png') },
    audio_url: { type: 'string', description: accepts('audio/mpeg, audio/wav') },
  };
  assert.equal(detectRefField(props), 'image_url');
  assert.equal(detectRefField({ audio_url: props.audio_url }), null);
});

test('declared types veto even a known field name', () => {
  // If kie ever ships an image_url that takes a video, the name must not win.
  const props = { image_url: { type: 'string', description: accepts('video/mp4') } };
  assert.equal(detectRefField(props), null);
});

test('a model that upscales a previous task takes no file at all (grok-imagine/upscale)', () => {
  const props = { task_id: { type: 'string' }, resolution: { type: 'string', enum: ['2K', '4K'] } };
  assert.equal(detectRefField(props), null);
  assert.deepEqual(detectInputFileFields(props), []);
});

test('detectInputFileFields names what the model does take, for the refusal message', () => {
  const props = {
    prompt: { type: 'string' },
    video_url: { type: 'string', description: `Source video ${accepts('video/mp4')}` },
    upscale_factor: { type: 'string', enum: ['2x', '4x'] },
  };
  // maxItems is part of the answer since 0.4.0: a single-URL field takes exactly
  // one file, and the catalog has to say so.
  assert.deepEqual(detectInputFileFields(props), [{ name: 'video_url', kind: 'video', maxItems: 1 }]);
});

test('empty and malformed input do not throw', () => {
  assert.deepEqual(refLimits({}), { refField: null, maxRefs: null });
  assert.deepEqual(refLimits(null), { refField: null, maxRefs: null });
  assert.equal(detectRefField(undefined), null);
  assert.equal(detectRefField({ image_urls: null }), null);
});

// ── The catalog side ─────────────────────────────────────────────────────────

test('modelRefField prefers the catalog value and falls back to the stored schema', () => {
  assert.equal(modelRefField({ limits: { refField: 'image_input' } }), 'image_input');
  // An entry written before the catalog carried refField still answers correctly.
  assert.equal(modelRefField({ limits: { maxRefs: null }, inputSchema: { image_input: { type: 'array' } } }), 'image_input');
  assert.equal(modelRefField({ limits: {}, inputSchema: { prompt: { type: 'string' } } }), null);
});

test('refFieldDef finds the definition even when the docs key carries a space', () => {
  const model = { limits: { refField: 'image_urls' }, inputSchema: { 'image_urls ': { type: 'array', maxItems: 1 } } };
  assert.equal(refFieldDef(model).type, 'array');
});

test('countInputRefs counts images in the model own field, not in image_urls', () => {
  const model = { limits: { refField: 'image_input' } };
  assert.equal(countInputRefs(model, { image_input: ['a', 'b'] }), 2);
  assert.equal(countInputRefs(model, { image_urls: ['a', 'b'] }), 0);
  assert.equal(countInputRefs({ limits: { refField: 'first_frame_url' } }, { first_frame_url: 'a' }), 1);
  assert.equal(countInputRefs({ limits: { refField: null } }, { image_urls: ['a'] }), 0);
  assert.equal(countInputRefs(model, {}), 0);
});

// ── Through the docs page, the way sync sees it ──────────────────────────────

const page = (slug, title, group) => ({
  url: `https://docs.kie.ai/market/${slug}.md`,
  title,
  group,
  description: null,
  isMarket: true,
});

const docsPage = (slug, fields) => `
# Model

\`\`\`yaml
openapi: 3.0.0
paths:
  /api/v1/jobs/createTask:
    post:
      requestBody:
        content:
          application/json:
            schema:
              properties:
                model:
                  type: string
                  default: ${slug}
                input:
                  type: object
                  properties:
${fields}
                  required:
                    - prompt
\`\`\`
`;

test('a page with image_input yields refField and an image-to-image mode', () => {
  const md = docsPage(
    'google/nano-banana-pro',
    [
      '                    prompt:',
      '                      type: string',
      '                      maxLength: 5000',
      '                    image_input:',
      '                      type: array',
      '                      maxItems: 8',
    ].join('\n'),
  );

  const spec = parseModelPage(md, page('google/nano-banana-pro', 'Nano Banana Pro', 'Image Models'));
  assert.equal(spec.slug, 'google/nano-banana-pro');
  assert.equal(spec.limits.refField, 'image_input');
  assert.equal(spec.limits.maxRefs, 8);
  // The model takes images, so it is not text-to-image only.
  assert.ok(spec.modes.includes('image-to-image'), `modes were ${JSON.stringify(spec.modes)}`);
});

test('a text-only page yields refField null and stays text-to-image', () => {
  const md = docsPage(
    'google/text-only',
    ['                    prompt:', '                      type: string'].join('\n'),
  );

  const spec = parseModelPage(md, page('google/text-only', 'Text Only', 'Image Models'));
  assert.equal(spec.limits.refField, null);
  assert.equal(spec.limits.maxRefs, null);
  assert.deepEqual(spec.modes, ['text-to-image']);
});
