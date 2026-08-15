/**
 * Video and audio on the input: which field they live in, and which fields only
 * look like they take a file.
 *
 * The fixtures are copies of real inputSchema fragments from docs.kie.ai. The
 * awkward ones are here on purpose — kie.ai writes the "Accepted types:"
 * sentence four different ways and leaves it off eight media fields entirely,
 * so anything tested only against the tidy spelling proves nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  mediaInputs,
  detectRefField,
  refLimits,
  modelInputFiles,
  modelMediaField,
  mediaFieldDef,
  countInputMedia,
  parseModelPage,
} from '../src/registry.mjs';

const accepts = (types) => `(File URL after upload, not file content; Accepted types: ${types})`;

// ── The declared types, in every spelling kie.ai uses ────────────────────────

test('"Accepted types:" — the common spelling (wan/2-6-video-to-video)', () => {
  const props = {
    prompt: { type: 'string' },
    video_urls: { type: 'array', description: `The URL of the image used to generate video ${accepts('video/mp4')}` },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'video_urls', kind: 'video', maxItems: null }]);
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
  assert.deepEqual(mediaInputs(props), [{ name: 'audio_url', kind: 'audio', maxItems: 1 }]);
});

test('"Accepted file types:" too (omnihuman-1-5)', () => {
  const props = {
    audio_url: {
      type: 'string',
      description: 'Audio URL. Duration must be less than 60 seconds. Accepted file types: audio/mpeg, audio/wav.',
    },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'audio_url', kind: 'audio', maxItems: 1 }]);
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
  // the field is classified by its name rather than dropped.
  assert.deepEqual(mediaInputs(props), [
    { name: 'video_url', kind: 'video', maxItems: 1 },
    { name: 'audio_url', kind: 'audio', maxItems: 1 },
  ]);
  // And a model may take BOTH — these are not alternatives.
  assert.equal(modelMediaField({ inputSchema: props }, 'video').name, 'video_url');
  assert.equal(modelMediaField({ inputSchema: props }, 'audio').name, 'audio_url');
});

test('a field named nothing but "driving audio" still counts (wan/2-7-image-to-video)', () => {
  const props = {
    first_frame_url: { type: 'string', description: 'First frame image URL.' },
    first_clip_url: { type: 'string', description: 'First clip video URL, used for video continuation.' },
    driving_audio_url: { type: 'string', description: 'Driving audio URL.' },
  };
  // driving_audio_url — audio, by the word in the name on a _url field.
  // first_clip_url — NOT a video input: its prose says "video URL", but the
  // field is a continuation source, and prose is not a signal here. Guessing it
  // in would offer to upload a clip into a field that wants a still.
  assert.deepEqual(mediaInputs(props), [{ name: 'driving_audio_url', kind: 'audio', maxItems: 1 }]);
});

test('a word about sound in a field that takes no file is not an audio input', () => {
  const props = {
    // wan/2-7-videoedit, happyhorse/video-edit: a strategy string, not a track.
    audio_setting: { type: 'string', description: 'Video audio setting. auto | origin' },
    // elevenlabs TTS: a preset name like "Rachel", or a voice id.
    voice: { type: 'string', description: 'The voice to use for speech generation.' },
    video_url: { type: 'string', description: 'URL of the source video to edit. Formats: `mp4`, `mov`' },
  };
  assert.deepEqual(mediaInputs(props), [{ name: 'video_url', kind: 'video', maxItems: 1 }]);
});

test('an enum field is never a file field, whatever it is called', () => {
  const props = { audio_url: { type: 'string', enum: ['none', 'auto'] } };
  assert.deepEqual(mediaInputs(props), []);
});

test('declared types beat the name, in both directions', () => {
  // If kie ever ships a video_url that takes an image, the name must not win.
  const asImage = { video_url: { type: 'string', description: accepts('image/png') } };
  assert.deepEqual(mediaInputs(asImage), []);
  assert.equal(detectRefField(asImage), 'video_url');

  // And an image-named field declaring audio is an audio input, not a reference.
  const asAudio = { image_url: { type: 'string', description: accepts('audio/mpeg') } };
  assert.deepEqual(mediaInputs(asAudio), [{ name: 'image_url', kind: 'audio', maxItems: 1 }]);
  assert.equal(detectRefField(asAudio), null);
});

test('a reference image never turns up among the media inputs', () => {
  const props = {
    prompt: { type: 'string' },
    image_urls: { type: 'array', maxItems: 10 },
    mask_url: { type: 'string', description: accepts('image/png') },
  };
  // Where images go is decided in one place (refField); repeating the answer
  // here is how the two come to disagree.
  assert.deepEqual(mediaInputs(props), []);
  assert.equal(refLimits(props).refField, 'image_urls');
});

test('the ceiling is the same three-way answer maxRefs gives', () => {
  assert.equal(mediaInputs({ video_url: { type: 'string', description: accepts('video/mp4') } })[0].maxItems, 1);
  assert.equal(mediaInputs({ video_urls: { type: 'array', description: accepts('video/mp4') } })[0].maxItems, null);
  assert.equal(mediaInputs({ video_urls: { type: 'array', maxItems: 4, description: accepts('video/mp4') } })[0].maxItems, 4);
});

test('empty and malformed input do not throw', () => {
  assert.deepEqual(mediaInputs({}), []);
  assert.deepEqual(mediaInputs(null), []);
  assert.deepEqual(mediaInputs(undefined), []);
  assert.deepEqual(mediaInputs({ video_url: null }), []);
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
  assert.deepEqual(spec.limits.inputFiles, [{ name: 'video_url', kind: 'video', maxItems: 1 }]);
  // The mode says text-to-video and it is wrong; inputFiles is the answer.
  assert.deepEqual(spec.modes, ['text-to-video']);
  assert.equal(spec.limits.refField, null);
});

test('a model with no files at all reports an empty list, not null', () => {
  const md = docsPage('google/text-only', ['                    prompt:', '                      type: string'].join('\n'));
  const spec = parseModelPage(md, page('google/text-only', 'Text Only', 'Image Models'));
  assert.deepEqual(spec.limits.inputFiles, []);
});
