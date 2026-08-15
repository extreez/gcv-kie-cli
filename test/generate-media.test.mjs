/**
 * Where `--video` and `--audio` end up on the wire.
 *
 * No real money and no real kie.ai: GCV_HOME points at a temp folder and
 * KIE_BASE_URL at a local stub, so every request the CLI would have sent is
 * captured instead. That is the only way to test this class of bug — a file
 * sent to a field the model does not have is not an error, it is a bill.
 *
 * The catalog below carries the real ids and the real field names, so a reader
 * can check any entry against docs.kie.ai rather than against my imagination.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must be set BEFORE src/config.mjs is imported: the paths are module constants.
const HOME = mkdtempSync(join(tmpdir(), 'gcv-test-media-'));
process.env.GCV_HOME = HOME;
process.env.GCV_JSON = '1'; // keep the event stream off stdout

const price = (credits, unit) => ({
  price: { unit, credits, creditsMax: credits, usd: null, usdMax: null, batch: 1, variants: 1, basis: 'single' },
  priceVariants: [{ variant: null, credits, unit, usd: null, kind: 'output' }],
});

const CATALOG = {
  contract: '1',
  provider: 'kie',
  fetchedAt: new Date().toISOString(),
  models: [
    {
      id: 'topaz/video-upscale',
      provider: 'kie',
      type: 'video',
      // The mode says text-to-video and the model takes a video. That is kie's
      // data, not a typo — see the catalog invariants.
      modes: ['text-to-video'],
      ...price(30, 'per_video'),
      limits: {
        refField: null,
        maxRefs: null,
        inputFiles: [{ name: 'video_url', kind: 'video', maxItems: 1 }],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: { video_url: { type: 'string' }, upscale_factor: { type: 'string', enum: ['2x', '4x'] } },
      required: ['video_url'],
      verified: true,
    },
    {
      id: 'volcengine/video-to-video-lip-sync',
      provider: 'kie',
      type: 'video',
      modes: ['text-to-video'],
      ...price(40, 'per_video'),
      limits: {
        refField: null,
        maxRefs: null,
        inputFiles: [
          { name: 'video_url', kind: 'video', maxItems: 1 },
          { name: 'audio_url', kind: 'audio', maxItems: 1 },
        ],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: { video_url: { type: 'string' }, audio_url: { type: 'string' } },
      required: ['video_url', 'audio_url'],
      verified: true,
    },
    {
      // An array field with a declared ceiling: --video appends to --input.
      id: 'wan/2-6-video-to-video',
      provider: 'kie',
      type: 'video',
      modes: ['text-to-video'],
      ...price(20, 'per_video'),
      limits: {
        refField: null,
        maxRefs: null,
        inputFiles: [{ name: 'video_urls', kind: 'video', maxItems: 2 }],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: { prompt: { type: 'string' }, video_urls: { type: 'array', maxItems: 2 } },
      required: ['prompt'],
      verified: true,
    },
    {
      // Written by 0.3.0: limits carry no inputFiles at all. The field is
      // re-derived from the stored schema on read, without a re-sync.
      id: 'wan/2-7-image-to-video',
      provider: 'kie',
      type: 'video',
      modes: ['image-to-video'],
      ...price(25, 'per_video'),
      limits: { refField: 'first_frame_url', maxRefs: 1, maxPromptChars: null, aspectRatios: null, maxDurationSec: null },
      inputSchema: {
        prompt: { type: 'string' },
        first_frame_url: { type: 'string', description: 'First frame image URL.' },
        driving_audio_url: { type: 'string', description: 'Driving audio URL.' },
      },
      required: ['prompt'],
      verified: true,
    },
    {
      // Takes an image and an audio track, and no video at all.
      id: 'kling/ai-avatar-pro',
      provider: 'kie',
      type: 'video',
      modes: ['image-to-video'],
      ...price(50, 'per_video'),
      limits: {
        refField: 'image_url',
        maxRefs: 1,
        inputFiles: [{ name: 'audio_url', kind: 'audio', maxItems: 1 }],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: { image_url: { type: 'string' }, audio_url: { type: 'string' } },
      required: [],
      verified: true,
    },
    {
      id: 'google/nano-banana',
      provider: 'kie',
      type: 'image',
      modes: ['text-to-image'],
      ...price(4, 'per_image'),
      limits: {
        refField: 'image_urls',
        maxRefs: 10,
        inputFiles: [],
        maxPromptChars: 5000,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: { prompt: { type: 'string', maxLength: 5000 }, image_urls: { type: 'array', maxItems: 10 } },
      required: ['prompt'],
      verified: true,
    },
  ],
};

mkdirSync(join(HOME, 'cache', 'kie'), { recursive: true });
writeFileSync(join(HOME, 'cache', 'kie', 'catalog.json'), JSON.stringify(CATALOG), 'utf8');

/** Every createTask body the CLI sent during a test. */
const created = [];
let server;

const { generate } = await import('../src/generate.mjs');

before(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/v1/chat/credit')) {
        res.end(JSON.stringify({ code: 200, data: 100_000 }));
      } else if (req.url.startsWith('/api/v1/jobs/createTask')) {
        created.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.end(JSON.stringify({ code: 200, data: { taskId: `task_${created.length}` } }));
      } else if (req.url.startsWith('/api/v1/jobs/recordInfo')) {
        res.end(JSON.stringify({ code: 200, data: { state: 'success', progress: 1, creditsConsumed: 30, resultJson: '{"resultUrls":[]}' } }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 404, msg: 'unexpected request' }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.KIE_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

const run = (opts) =>
  generate('test-key', { count: 1, out: null, wait: false, timeoutMs: 5000, force: true, ...opts });

test('a video goes into the field the model declares, and nowhere else', async () => {
  created.length = 0;
  await run({ model: 'topaz/video-upscale', videos: ['https://example.com/clip.mp4'] });

  assert.equal(created.length, 1);
  const { input } = created[0];
  assert.equal(input.video_url, 'https://example.com/clip.mp4');
  // Not smuggled into image_urls, and not turned into a list of one.
  assert.equal('image_urls' in input, false);
  assert.equal('video_urls' in input, false);
});

test('a model with no video field is refused before any request is sent', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'google/nano-banana', prompt: 'a cat', videos: ['https://example.com/clip.mp4'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION'); // exit 11
      assert.match(err.message, /does not accept video on the input/);
      // And it names what the model DOES take, instead of leaving a dead end.
      assert.match(err.message, /reference image, in image_urls/);
      return true;
    },
  );
  // Nothing was created, so nothing was charged.
  assert.equal(created.length, 0);
});

test('a refusal names the other kind of file the model takes', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'kling/ai-avatar-pro', videos: ['https://example.com/clip.mp4'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /It does take audio_url \(audio\) — that one goes in with --audio/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('video and audio at once, each in its own field', async () => {
  created.length = 0;
  await run({
    model: 'volcengine/video-to-video-lip-sync',
    videos: ['https://example.com/clip.mp4'],
    audios: ['https://example.com/voice.mp3'],
  });

  assert.deepEqual(created[0].input, {
    video_url: 'https://example.com/clip.mp4',
    audio_url: 'https://example.com/voice.mp3',
  });
});

test('required fields are satisfied by the flags that fill them', async () => {
  // video_url and audio_url are both required AND both filled by a flag.
  // Checking "required" before the files are placed refused every such call.
  created.length = 0;
  await run({
    model: 'volcengine/video-to-video-lip-sync',
    videos: ['https://example.com/clip.mp4'],
    audios: ['https://example.com/voice.mp3'],
  });
  assert.equal(created.length, 1);
});

test('a generation with no prompt at all is allowed when a file carries it', async () => {
  // topaz/video-upscale has no prompt field. "Need --prompt" would make the
  // model uncallable.
  created.length = 0;
  await run({ model: 'topaz/video-upscale', videos: ['https://example.com/clip.mp4'] });
  assert.equal(created.length, 1);
});

test('--video appends to videos already passed through --input', async () => {
  created.length = 0;
  await run({
    model: 'wan/2-6-video-to-video',
    prompt: 'restyle',
    input: { video_urls: ['https://example.com/first.mp4'] },
    videos: ['https://example.com/second.mp4'],
  });

  assert.deepEqual(created[0].input.video_urls, ['https://example.com/first.mp4', 'https://example.com/second.mp4']);
});

test('too many videos for the declared ceiling, counting --input', async () => {
  created.length = 0;
  await assert.rejects(
    () =>
      run({
        model: 'wan/2-6-video-to-video',
        prompt: 'restyle',
        input: { video_urls: ['https://example.com/a.mp4', 'https://example.com/b.mp4'] },
        videos: ['https://example.com/c.mp4'],
      }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /at most 2 video file\(s\) in video_urls, 3 given/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('an audio field is found in a catalog written before inputFiles existed', async () => {
  // wan/2-7-image-to-video carries no limits.inputFiles: the field is re-derived
  // from the stored schema, so --audio works without a re-sync.
  created.length = 0;
  await run({
    model: 'wan/2-7-image-to-video',
    prompt: 'a drone shot',
    audios: ['https://example.com/voice.mp3'],
  });
  assert.equal(created[0].input.driving_audio_url, 'https://example.com/voice.mp3');
});

test('a dry run names every field the files would go into, and sends nothing', async () => {
  created.length = 0;
  const r = await run({
    model: 'volcengine/video-to-video-lip-sync',
    videos: ['https://example.com/clip.mp4'],
    audios: ['https://example.com/voice.mp3'],
    dryRun: true,
  });

  assert.equal(r.dryRun, true);
  assert.deepEqual(r.mediaFields, [
    { kind: 'video', field: 'video_url', count: 1 },
    { kind: 'audio', field: 'audio_url', count: 1 },
  ]);
  assert.equal(created.length, 0);
});

test('a local file that does not exist is refused as an audio track, not as a reference', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'kling/ai-avatar-pro', audios: ['./no-such-file.mp3'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /^Audio not found and is not a URL/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});
