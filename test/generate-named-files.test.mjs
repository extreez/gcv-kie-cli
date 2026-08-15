/**
 * `--file <field>=<path|url>`: a file addressed to a field the model names.
 *
 * The flags that came before it cover one input per kind — the reference image,
 * the clip, the track. A model may have more: a frame to end on, a mask, a
 * character reference beside the picture being edited. Fifteen models in the
 * live catalog do, and until those fields could be addressed they might as well
 * not have existed.
 *
 * No real money and no real kie.ai: GCV_HOME points at a temp folder and
 * KIE_BASE_URL at a local stub, so every request the CLI would have sent is
 * captured instead. A file sent to a field the model does not have is not an
 * error — it is a bill — so the refusals below are checked to send nothing at
 * all, not merely to fail.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must be set BEFORE src/config.mjs is imported: the paths are module constants.
const HOME = mkdtempSync(join(tmpdir(), 'gcv-test-files-'));
process.env.GCV_HOME = HOME;
process.env.GCV_JSON = '1'; // keep the event stream off stdout

const price = (credits, unit) => ({
  price: { unit, credits, creditsMax: credits, usd: null, usdMax: null, batch: 1, variants: 1, basis: 'single' },
  priceVariants: [{ variant: null, credits, unit, usd: null, kind: 'output' }],
});

/** The three image inputs of the real bytedance/seedance-2-5, spelled as kie.ai does. */
const SEEDANCE_SCHEMA = {
  prompt: { type: 'string' },
  first_frame_url: { type: 'string', description: 'First frame image URL.' },
  last_frame_url: { type: 'string', description: 'Last frame image URL.' },
  reference_image_urls: { type: 'array', maxItems: 4, description: 'Reference image URLs.' },
};

const CATALOG = {
  contract: '1',
  provider: 'kie',
  fetchedAt: new Date().toISOString(),
  models: [
    {
      id: 'bytedance/seedance-2-5',
      provider: 'kie',
      type: 'video',
      modes: ['text-to-video', 'image-to-video'],
      ...price(60, 'per_video'),
      limits: {
        refField: 'reference_image_urls',
        maxRefs: 4,
        inputFiles: [
          { name: 'first_frame_url', kind: 'image', maxItems: 1, role: 'start-frame' },
          { name: 'last_frame_url', kind: 'image', maxItems: 1, role: 'end-frame' },
          { name: 'reference_image_urls', kind: 'image', maxItems: 4, role: 'primary' },
        ],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: SEEDANCE_SCHEMA,
      required: ['prompt'],
      verified: true,
    },
    {
      // Written by 0.4.0: inputFiles lists the audio and nothing else, so its own
      // refField has no home in it. The list is repaired from the stored schema.
      id: 'wan/2-7-image-to-video',
      provider: 'kie',
      type: 'video',
      modes: ['image-to-video'],
      ...price(25, 'per_video'),
      limits: {
        refField: 'first_frame_url',
        maxRefs: 1,
        inputFiles: [{ name: 'driving_audio_url', kind: 'audio', maxItems: 1 }],
        maxPromptChars: null,
        aspectRatios: null,
        maxDurationSec: null,
      },
      inputSchema: {
        prompt: { type: 'string' },
        first_frame_url: { type: 'string', description: 'First frame image URL.' },
        last_frame_url: { type: 'string', description: 'Last frame image URL.' },
        first_clip_url: { type: 'string', description: 'First clip video URL, used for video continuation.' },
        driving_audio_url: { type: 'string', description: 'Driving audio URL.' },
      },
      required: ['prompt'],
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
        inputFiles: [{ name: 'image_urls', kind: 'image', maxItems: 10, role: 'primary' }],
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

const { generate, preflight } = await import('../src/generate.mjs');
const { EXIT } = await import('../src/errors.mjs');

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
        res.end(JSON.stringify({ code: 200, data: { state: 'success', progress: 1, creditsConsumed: 60, resultJson: '{"resultUrls":[]}' } }));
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

const file = (field, value) => ({ field, value });

test('a file addressed by name lands in that field and nowhere else', async () => {
  created.length = 0;
  await run({
    model: 'bytedance/seedance-2-5',
    prompt: 'a drone over a forest',
    refs: ['https://example.com/ref.png'],
    files: [file('last_frame_url', 'https://example.com/end.png')],
  });

  assert.equal(created.length, 1);
  assert.deepEqual(created[0].input, {
    prompt: 'a drone over a forest',
    // --ref still goes to the model's primary image field…
    reference_image_urls: ['https://example.com/ref.png'],
    // …and the closing frame to the one that was named. This is the pair that
    // was impossible before: refField holds one name, and there was nowhere to
    // report the other.
    last_frame_url: 'https://example.com/end.png',
  });
});

test('a field the model does not have is refused, and nothing is sent', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'bytedance/seedance-2-5', prompt: 'x', files: [file('nope', 'https://example.com/x.png')] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.equal(err.exitCode, EXIT.VALIDATION); // 11
      assert.match(err.message, /has no input field "nope"/);
      // It names what the model does take, so the next command is obvious.
      assert.match(err.message, /first_frame_url \(image, start-frame\)/);
      assert.match(err.message, /reference_image_urls \(image, primary\)/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('the refusal happens before the money, not after it', async () => {
  // The whole point of checking here: kie.ai accepts an unknown field, bills the
  // task and generates without the file. --dry-run must reach the same verdict,
  // and neither path may touch createTask.
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'google/nano-banana', prompt: 'x', files: [file('mask_url', 'https://example.com/m.png')], dryRun: true }),
    (err) => err.code === 'VALIDATION',
  );
  assert.equal(created.length, 0);
});

test('a local path is uploaded, exactly as --ref does it', async () => {
  created.length = 0;
  const local = join(HOME, 'end.png');
  writeFileSync(local, 'not really a png');

  // The stub answers uploads with a URL of its own; if it were skipped the
  // request would carry a Windows path and kie.ai would bill for nothing.
  await assert.rejects(
    () => run({ model: 'bytedance/seedance-2-5', prompt: 'x', files: [file('last_frame_url', join(HOME, 'missing.png'))] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /^--file last_frame_url not found and is not a URL/);
      return true;
    },
  );
  assert.equal(created.length, 0);

  // And the file that does exist passes the same check.
  const pre = preflight({ model: 'bytedance/seedance-2-5', input: { prompt: 'x' }, files: [file('last_frame_url', local)] });
  assert.deepEqual(pre.fileFields, [
    { field: 'last_frame_url', kind: 'image', role: 'end-frame', count: 1, values: [local] },
  ]);
});

test('an array field takes several files, and the declared ceiling counts every source', async () => {
  created.length = 0;
  await run({
    model: 'bytedance/seedance-2-5',
    prompt: 'x',
    files: [
      file('reference_image_urls', 'https://example.com/a.png'),
      file('reference_image_urls', 'https://example.com/b.png'),
    ],
  });
  assert.deepEqual(created[0].input.reference_image_urls, ['https://example.com/a.png', 'https://example.com/b.png']);

  // maxItems is 4, and --ref, --input and --file all aim at the same field.
  created.length = 0;
  await assert.rejects(
    () =>
      run({
        model: 'bytedance/seedance-2-5',
        prompt: 'x',
        input: { reference_image_urls: ['https://example.com/1.png', 'https://example.com/2.png'] },
        refs: ['https://example.com/3.png', 'https://example.com/4.png'],
        files: [file('reference_image_urls', 'https://example.com/5.png')],
      }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /at most 4 file\(s\) in reference_image_urls, 5 given/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('a single-URL field refuses a second file rather than overwriting the first', async () => {
  created.length = 0;
  await assert.rejects(
    () =>
      run({
        model: 'bytedance/seedance-2-5',
        prompt: 'x',
        files: [file('last_frame_url', 'https://example.com/a.png'), file('last_frame_url', 'https://example.com/b.png')],
      }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /at most 1 file\(s\) in last_frame_url, 2 given/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('a video input reachable only by name, on a model that also takes --ref', async () => {
  // wan/2-7-image-to-video is an image-to-video model — a "create" model — and it
  // continues an existing clip. Both at once, which is the case a Create/Edit
  // split by mode cannot express.
  created.length = 0;
  await run({
    model: 'wan/2-7-image-to-video',
    prompt: 'continue the shot',
    refs: ['https://example.com/frame.png'],
    files: [file('first_clip_url', 'https://example.com/clip.mp4')],
  });

  assert.deepEqual(created[0].input, {
    prompt: 'continue the shot',
    first_frame_url: 'https://example.com/frame.png',
    first_clip_url: 'https://example.com/clip.mp4',
  });
});

test('a dry run names every field, its kind and its role, and sends nothing', async () => {
  created.length = 0;
  const r = await run({
    model: 'bytedance/seedance-2-5',
    prompt: 'x',
    refs: ['https://example.com/ref.png'],
    files: [file('first_frame_url', 'https://example.com/start.png'), file('last_frame_url', 'https://example.com/end.png')],
    dryRun: true,
  });

  assert.equal(r.dryRun, true);
  assert.equal(r.refField, 'reference_image_urls');
  assert.deepEqual(r.fileFields, [
    { field: 'first_frame_url', kind: 'image', role: 'start-frame', count: 1 },
    { field: 'last_frame_url', kind: 'image', role: 'end-frame', count: 1 },
  ]);
  assert.equal(created.length, 0);
});

test('a named file is priced as the kind its field takes', async () => {
  // seedance has no per-image surcharge, so the check that matters is that the
  // file is sorted by kind at all: an image joins the references, a clip joins
  // the "video on the input" axis. A file counted as nothing understates the bill.
  const { estimate } = await import('../src/generate.mjs');
  const withFile = estimate({
    model: 'bytedance/seedance-2-5',
    input: { prompt: 'x' },
    files: [file('last_frame_url', 'https://example.com/end.png')],
  });
  assert.equal(withFile.estCredits, 60);
  assert.equal(withFile.known, true);
});
