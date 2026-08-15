/**
 * Video and audio on the input: which field they live in, and which fields only
 * look like they take a file.
 *
 * The fixtures are copies of real inputSchema fragments from docs.kie.ai. The
 * awkward ones are here on purpose — kie.ai writes the "Accepted types:"
 * sentence four different ways and leaves it off eight media fields entirely,
 * so anything tested only against the tidy spelling proves nothing.
 *
 * `mediaInputs` is the video-and-audio view; `inputFiles` is the whole list with
 * the images in it. Both are tested here, because the two must never disagree
 * about a field they both see.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  mediaInputs,
  inputFiles,
  detectRefField,
  refLimits,
  modelInputFiles,
  modelMediaField,
  modelFileField,
  mediaFieldDef,
  countInputMedia,
  countInputField,
  parseModelPage,
} from '../src/registry.mjs';

const accepts = (types) => `(File URL after upload, not file content; Accepted types: ${types})`;

/** The kinds only, for the cases where the ceiling and the role are not the point. */
const kindsOf = (props) => inputFiles(props).map((f) => `${f.name}:${f.kind}`);

// ── The declared types, in every spelling kie.ai uses ────────────────────────

test('"Accepted types:" — the common spelling (wan/2-6-video-to-video)', () => {
  const props = {
    prompt: { type: 'string' },
    video_urls: { type: 'array', description: `The URL of the image used to generate video ${accepts('video/mp4')}` },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'video_urls', kind: 'video', maxItems: null, role: null }]);
  // The prose calls it an image and the declaration calls it video/mp4. The
  // declaration is right, and it is also a veto: this is not an image field.
  assert.equal(detectRefField(props), null);
});

test('"supported formats:" is the same declaration (kling/ai-avatar-pro)', () => {
  const props = {
    image_url: { type: 'string', description: accepts('image/jpeg, image/png') },
    audio_url: {
      type: 'string',
      description:
        'The URL of the audio file (must be the URL of the uploaded file, not the file content; ' +
        'supported formats: audio/mpeg, audio/wav, audio/x-wav, audio/aac, audio/mp4, audio/ogg)',
    },
  };
  // The image goes on being a reference; only the audio is a media input.
  assert.equal(detectRefField(props), 'image_url');
  assert.deepEqual(mediaInputs(props), [{ name: 'audio_url', kind: 'audio', maxItems: 1, role: null }]);
  // …and the full list holds both, with the reference marked as the one --ref
  // fills. That mark is what stops refField from being a second, drifting answer.
  assert.deepEqual(inputFiles(props), [
    { name: 'image_url', kind: 'image', maxItems: 1, role: 'primary' },
    { name: 'audio_url', kind: 'audio', maxItems: 1, role: null },
  ]);
});

test('"Accepted file types:" too (omnihuman-1-5)', () => {
  const props = {
    audio_url: {
      type: 'string',
      description: 'Audio URL. Duration must be less than 60 seconds. Accepted file types: audio/mpeg, audio/wav.',
    },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'audio_url', kind: 'audio', maxItems: 1, role: null }]);
});

test('"supported types:" too, and it is an image so it stays out (kling-2.6/image-to-video)', () => {
  const props = {
    image_urls: {
      type: 'array',
      description: 'Image URLs for video generation. (Uploaded file URLs, not file content; supported types: image/jpeg, image/png)',
    },
  };
  assert.deepEqual(mediaInputs(props), []);
  assert.equal(detectRefField(props), 'image_urls');
});

// ── The fields kie.ai leaves undeclared ──────────────────────────────────────

test('a bare extension list declares nothing, and the name answers instead (volcengine/video-to-video-lip-sync)', () => {
  const props = {
    video_url: {
      type: 'string',
      description: 'Video URL. Supported resolution: 360p–1080p. Supported formats: MOV, MP4, HDR. Recommended codec: H.264.',
    },
    audio_url: {
      type: 'string',
      description: 'Target pure vocal audio URL. Accepted file types: audio/mpeg, audio/wav. Max file size: 10MB.',
    },
  };
  // MOV/MP4 are extensions, not MIME types: that sentence decides nothing, and
  // the field is classified by its name and prose rather than dropped.
  assert.deepEqual(mediaInputs(props), [
    { name: 'video_url', kind: 'video', maxItems: 1, role: null },
    { name: 'audio_url', kind: 'audio', maxItems: 1, role: null },
  ]);
  // And a model may take BOTH — these are not alternatives.
  assert.equal(modelMediaField({ inputSchema: props }, 'video').name, 'video_url');
  assert.equal(modelMediaField({ inputSchema: props }, 'audio').name, 'audio_url');
});

test('a clip field with no declared types is still a video input (wan/2-7-image-to-video)', () => {
  const props = {
    first_frame_url: { type: 'string', description: 'First frame image URL.' },
    last_frame_url: { type: 'string', description: 'Last frame image URL.' },
    first_clip_url: { type: 'string', description: 'First clip video URL, used for video continuation.' },
    driving_audio_url: { type: 'string', description: 'Driving audio URL.' },
  };
  // Two signals have to agree, and here they do: `clip` in the name of a _url
  // field, "video" in the sentence. This is the model the whole 0.5.0 change is
  // about — an image-to-video model that also continues an existing clip, whose
  // video input was invisible while only the declared-types rung could see.
  assert.deepEqual(mediaInputs(props), [
    { name: 'first_clip_url', kind: 'video', maxItems: 1, role: 'start-frame' },
    { name: 'driving_audio_url', kind: 'audio', maxItems: 1, role: null },
  ]);
  assert.deepEqual(inputFiles(props), [
    { name: 'first_frame_url', kind: 'image', maxItems: 1, role: 'primary' },
    { name: 'last_frame_url', kind: 'image', maxItems: 1, role: 'end-frame' },
    { name: 'first_clip_url', kind: 'video', maxItems: 1, role: 'start-frame' },
    { name: 'driving_audio_url', kind: 'audio', maxItems: 1, role: null },
  ]);
});

test('the name alone does not make a video input, and neither does the prose alone', () => {
  // Name without agreement in the sentence — nothing confirms what the field
  // holds, and an offered slot kie.ai ignores is a paid generation.
  assert.deepEqual(kindsOf({ clip_url: { type: 'string', description: 'The source to work from.' } }), ['clip_url:null']);

  // Prose without a name to confirm — measured on the live catalog, this is
  // wrong twice over: both of these are reference images that mention video.
  const grok = { image_urls: { type: 'array', description: 'Provide an external image URL as a reference for video generation.' } };
  const seedance = { input_urls: { type: 'array', description: 'URLs of input images for image-to-video generation.' } };
  assert.deepEqual(mediaInputs(grok), []);
  assert.deepEqual(mediaInputs(seedance), []);
  assert.equal(detectRefField(grok), 'image_urls');
  assert.equal(detectRefField(seedance), 'input_urls');
});

test('a word about sound in a field that takes no file is not an audio input', () => {
  const props = {
    // wan/2-7-videoedit, happyhorse/video-edit: a strategy string, not a track.
    audio_setting: { type: 'string', description: 'Video audio setting. auto | origin' },
    // elevenlabs TTS: a preset name like "Rachel", or a voice id.
    voice: { type: 'string', description: 'The voice to use for speech generation.' },
    video_url: { type: 'string', description: 'URL of the source video to edit. Formats: `mp4`, `mov`' },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'video_url', kind: 'video', maxItems: 1, role: null }]);
  // Neither of the two makes it into the full list either: the _url/_urls suffix
  // is what says "a file goes here", and neither of them has it.
  assert.deepEqual(inputFiles(props), [{ name: 'video_url', kind: 'video', maxItems: 1, role: null }]);
});

test('an enum field is never a file field, whatever it is called', () => {
  const props = { audio_url: { type: 'string', enum: ['none', 'auto'] } };
  assert.deepEqual(mediaInputs(props), []);
});

test('declared types beat the name, in both directions', () => {
  // If kie ever ships a video_url that takes an image, the name must not win —
  // even with "video" in the sentence, which is where the name would get its
  // confirmation from.
  const asImage = { video_url: { type: 'string', description: `Video-shaped input. ${accepts('image/png')}` } };
  assert.deepEqual(mediaInputs(asImage), []);
  assert.equal(detectRefField(asImage), 'video_url');
  assert.deepEqual(inputFiles(asImage), [{ name: 'video_url', kind: 'image', maxItems: 1, role: 'primary' }]);

  // And an image-named field declaring audio is an audio input, not a reference.
  const asAudio = { image_url: { type: 'string', description: accepts('audio/mpeg') } };
  assert.deepEqual(mediaInputs(asAudio), [{ name: 'image_url', kind: 'audio', maxItems: 1, role: null }]);
  assert.equal(detectRefField(asAudio), null);
});

test('a reference image never turns up among the MEDIA inputs', () => {
  const props = {
    prompt: { type: 'string' },
    image_urls: { type: 'array', maxItems: 10 },
    mask_url: { type: 'string', description: accepts('image/png') },
  };
  // mediaInputs answers "can I attach a clip or a track", and an image is
  // neither. The mask is an image and belongs in the full list, not here.
  assert.deepEqual(mediaInputs(props), []);
  assert.equal(refLimits(props).refField, 'image_urls');
  assert.deepEqual(inputFiles(props), [
    { name: 'image_urls', kind: 'image', maxItems: 10, role: 'primary' },
    { name: 'mask_url', kind: 'image', maxItems: 1, role: 'mask' },
  ]);
});

test('a role is read off the name, and null when the name states none', () => {
  const props = {
    image_url: { type: 'string', description: accepts('image/png') },
    mask_url: { type: 'string', description: accepts('image/png') },
    last_frame_url: { type: 'string', description: accepts('image/png') },
    reference_image_urls: { type: 'array', description: accepts('image/png') },
    driving_audio_url: { type: 'string', description: 'Driving audio URL.' },
  };
  assert.deepEqual(
    inputFiles(props).map((f) => [f.name, f.role]),
    [
      ['image_url', 'primary'],
      ['mask_url', 'mask'],
      ['last_frame_url', 'end-frame'],
      ['reference_image_urls', 'reference'],
      // No role invented for a field whose name states none: the consumer shows
      // it under its own name, which is honest and enough.
      ['driving_audio_url', null],
    ],
  );
});

test('the ceiling is the same three-way answer maxRefs gives', () => {
  assert.equal(mediaInputs({ video_url: { type: 'string', description: accepts('video/mp4') } })[0].maxItems, 1);
  assert.equal(mediaInputs({ video_urls: { type: 'array', description: accepts('video/mp4') } })[0].maxItems, null);
  assert.equal(mediaInputs({ video_urls: { type: 'array', maxItems: 4, description: accepts('video/mp4') } })[0].maxItems, 4);
});

test('empty and malformed input do not throw', () => {
  for (const props of [{}, null, undefined, { video_url: null }]) {
    assert.deepEqual(mediaInputs(props), []);
    assert.deepEqual(inputFiles(props), []);
  }
});

// ── The catalog side ─────────────────────────────────────────────────────────

test('modelInputFiles prefers the catalog and falls back to the stored schema', () => {
  const stored = { limits: { inputFiles: [{ name: 'video_url', kind: 'video', maxItems: 1 }] } };
  assert.equal(modelInputFiles(stored)[0].name, 'video_url');

  // An entry written before 0.4.0 has no inputFiles and still answers correctly.
  const old = { limits: { refField: null }, inputSchema: { audio_url: { type: 'string', description: accepts('audio/mpeg') } } };
  assert.equal(modelMediaField(old, 'audio').name, 'audio_url');
  assert.equal(modelMediaField(old, 'video'), null);

  // An empty list is an answer ("takes none"), not a missing value to re-derive.
  const none = { limits: { inputFiles: [] }, inputSchema: { video_url: { type: 'string' } } };
  assert.deepEqual(modelInputFiles(none), []);
});

test('a list that cannot hold the refField is re-derived, not trusted', () => {
  // Exactly the shape 0.4.0 wrote: video and audio listed, images left out. Its
  // own refField names a field its own inputFiles does not contain — the one
  // state the pointer and the list must never be in, and the state every
  // catalog on disk is in until the next sync.
  const stale = {
    limits: { refField: 'image_url', maxRefs: 1, inputFiles: [{ name: 'audio_url', kind: 'audio', maxItems: 1 }] },
    inputSchema: {
      image_url: { type: 'string', description: accepts('image/png') },
      mask_url: { type: 'string', description: accepts('image/png') },
      audio_url: { type: 'string', description: accepts('audio/mpeg') },
    },
  };
  assert.deepEqual(modelInputFiles(stale), [
    { name: 'image_url', kind: 'image', maxItems: 1, role: 'primary' },
    { name: 'mask_url', kind: 'image', maxItems: 1, role: 'mask' },
    { name: 'audio_url', kind: 'audio', maxItems: 1, role: null },
  ]);
  // With no schema to re-derive from, the short list stands: it is still better
  // than an empty one, and inventing fields is not on the table.
  const noSchema = { limits: { refField: 'image_url', inputFiles: [{ name: 'audio_url', kind: 'audio', maxItems: 1 }] } };
  assert.deepEqual(modelInputFiles(noSchema), [{ name: 'audio_url', kind: 'audio', maxItems: 1 }]);
});

test('modelFileField answers for any field, not just the primary one', () => {
  const model = {
    limits: {
      refField: 'first_frame_url',
      inputFiles: [
        { name: 'first_frame_url', kind: 'image', maxItems: 1, role: 'primary' },
        { name: 'last_frame_url', kind: 'image', maxItems: 1, role: 'end-frame' },
      ],
    },
  };
  assert.equal(modelFileField(model, 'last_frame_url').role, 'end-frame');
  // Matched the same forgiving way everything else matches a docs key.
  assert.equal(modelFileField(model, ' Last_Frame_URL ').name, 'last_frame_url');
  assert.equal(modelFileField(model, 'nope'), null);
});

test('countInputField counts what --input already put in one named field', () => {
  assert.equal(countInputField({ last_frame_url: 'a' }, 'last_frame_url'), 1);
  assert.equal(countInputField({ image_urls: ['a', 'b'] }, 'image_urls'), 2);
  assert.equal(countInputField({ 'image_urls ': ['a'] }, 'image_urls'), 1);
  assert.equal(countInputField({}, 'image_urls'), 0);
  assert.equal(countInputField(null, 'image_urls'), 0);
  assert.equal(countInputField({ a: 1 }, null), 0);
});

test('mediaFieldDef finds the definition even when the docs key carries a space', () => {
  const model = {
    limits: { inputFiles: [{ name: 'video_url', kind: 'video', maxItems: 1 }] },
    inputSchema: { 'video_url ': { type: 'string' } },
  };
  assert.equal(mediaFieldDef(model, 'video').type, 'string');
  assert.equal(mediaFieldDef(model, 'audio'), null);
});

test('countInputMedia counts files in the model own field, per kind', () => {
  const model = {
    limits: {
      inputFiles: [
        { name: 'video_urls', kind: 'video', maxItems: null },
        { name: 'driving_audio_url', kind: 'audio', maxItems: 1 },
      ],
    },
  };
  assert.equal(countInputMedia(model, { video_urls: ['a', 'b'] }, 'video'), 2);
  assert.equal(countInputMedia(model, { video_urls: ['a', 'b'] }, 'audio'), 0);
  assert.equal(countInputMedia(model, { driving_audio_url: 'a' }, 'audio'), 1);
  assert.equal(countInputMedia(model, { audio_url: 'a' }, 'audio'), 0); // not this model's field
  assert.equal(countInputMedia(model, {}, 'video'), 0);
  assert.equal(countInputMedia({ limits: { inputFiles: [] } }, { video_urls: ['a'] }, 'video'), 0);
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
\`\`\`
`;

test('a page with a video field yields limits.inputFiles, whatever the mode says', () => {
  const md = docsPage(
    'topaz/video-upscale',
    [
      '                    video_url:',
      '                      type: string',
      '                      description: The video to upscale',
      '                    upscale_factor:',
      '                      type: string',
    ].join('\n'),
  );

  const spec = parseModelPage(md, page('topaz/video-upscale', 'Topaz Video Upscale', 'Video Models'));
  assert.deepEqual(spec.limits.inputFiles, [{ name: 'video_url', kind: 'video', maxItems: 1, role: null }]);
  // The mode says text-to-video and it is wrong; inputFiles is the answer.
  assert.deepEqual(spec.modes, ['text-to-video']);
  assert.equal(spec.limits.refField, null);
});

test('a docs key with a trailing space is stored once, under its trimmed name', () => {
  // happyhorse/image-to-video, as published: `image_urls ` with the stray space,
  // and the page has been seen carrying the unspaced spelling beside it. The
  // model has one field, so the schema and the list must show one.
  const md = docsPage(
    'happyhorse/image-to-video',
    [
      '                    "image_urls ":',
      '                      type: array',
      '                      maxItems: 1',
      '                      description: First-frame image URL list.',
      '                    image_urls:',
      '                      type: array',
      '                      maxItems: 1',
      '                      description: First-frame image URL list.',
    ].join('\n'),
  );

  const spec = parseModelPage(md, page('happyhorse/image-to-video', 'Happyhorse', 'Video Models'));
  assert.deepEqual(Object.keys(spec.inputSchema), ['image_urls']);
  assert.deepEqual(spec.limits.inputFiles, [{ name: 'image_urls', kind: 'image', maxItems: 1, role: 'primary' }]);
  assert.equal(spec.limits.refField, 'image_urls');
});

test('a model with no files at all reports an empty list, not null', () => {
  const md = docsPage('google/text-only', ['                    prompt:', '                      type: string'].join('\n'));
  const spec = parseModelPage(md, page('google/text-only', 'Text Only', 'Image Models'));
  assert.deepEqual(spec.limits.inputFiles, []);
});
