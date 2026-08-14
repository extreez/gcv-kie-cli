/**
 * Where `--ref` ends up on the wire.
 *
 * No real money and no real kie.ai: GCV_HOME points at a temp folder and
 * KIE_BASE_URL at a local stub, so every request the CLI would have sent is
 * captured instead. That is the only way to test the bug this file exists for —
 * a reference sent to the wrong field does not fail, it gets billed.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must be set BEFORE src/config.mjs is imported: the paths are module constants.
const HOME = mkdtempSync(join(tmpdir(), 'gcv-test-'));
process.env.GCV_HOME = HOME;
process.env.GCV_JSON = '1'; // keep the event stream off stdout

const CATALOG = {
  contract: '1',
  provider: 'kie',
  fetchedAt: new Date().toISOString(),
  models: [
    {
      id: 'test/image-input',
      provider: 'kie',
      type: 'image',
      modes: ['image-to-image'],
      price: { unit: 'per_image', credits: 4, creditsMax: 4, usd: 0.02, usdMax: 0.02, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 4, unit: 'per_image', usd: 0.02, kind: 'output' }],
      limits: { refField: 'image_input', maxRefs: 8, maxPromptChars: 5000, aspectRatios: null, maxDurationSec: null },
      inputSchema: { prompt: { type: 'string', maxLength: 5000 }, image_input: { type: 'array', maxItems: 8 } },
      required: ['prompt'],
      verified: true,
    },
    {
      id: 'test/single-frame',
      provider: 'kie',
      type: 'video',
      modes: ['image-to-video'],
      price: { unit: 'per_video', credits: 20, creditsMax: 20, usd: 0.1, usdMax: 0.1, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 20, unit: 'per_video', usd: 0.1, kind: 'output' }],
      limits: { refField: 'first_frame_url', maxRefs: 1, maxPromptChars: null, aspectRatios: null, maxDurationSec: null },
      inputSchema: { prompt: { type: 'string' }, first_frame_url: { type: 'string' } },
      required: ['prompt'],
      verified: true,
    },
    {
      // recraft/remove-background: the reference field is also a REQUIRED field.
      id: 'test/required-ref',
      provider: 'kie',
      type: 'image',
      modes: ['image-to-image'],
      price: { unit: 'per_image', credits: 4, creditsMax: 4, usd: 0.02, usdMax: 0.02, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 4, unit: 'per_image', usd: 0.02, kind: 'output' }],
      limits: { refField: 'image', maxRefs: 1, maxPromptChars: null, aspectRatios: null, maxDurationSec: null },
      inputSchema: { image: { type: 'string' } },
      required: ['image'],
      verified: true,
    },
    {
      // A hand-entered model pointing at a field its schema does not have.
      id: 'test/wrong-field',
      provider: 'kie',
      type: 'image',
      modes: ['image-to-image'],
      price: { unit: 'per_image', credits: 4, creditsMax: 4, usd: 0.02, usdMax: 0.02, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 4, unit: 'per_image', usd: 0.02, kind: 'output' }],
      limits: { refField: 'image_urls', maxRefs: 4, maxPromptChars: null, aspectRatios: null, maxDurationSec: null },
      inputSchema: { prompt: { type: 'string' }, image_input: { type: 'array' } },
      required: [],
      verified: true,
    },
    {
      id: 'test/video-input',
      provider: 'kie',
      type: 'video',
      modes: ['text-to-video'],
      price: { unit: 'per_video', credits: 30, creditsMax: 30, usd: 0.15, usdMax: 0.15, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 30, unit: 'per_video', usd: 0.15, kind: 'output' }],
      limits: { refField: null, maxRefs: null, maxPromptChars: null, aspectRatios: null, maxDurationSec: null },
      inputSchema: {
        prompt: { type: 'string' },
        video_urls: { type: 'array', description: 'Source clip (File URL after upload, not file content; Accepted types: video/mp4)' },
      },
      required: ['prompt'],
      verified: true,
    },
    {
      id: 'test/no-refs',
      provider: 'kie',
      type: 'image',
      modes: ['text-to-image'],
      price: { unit: 'per_image', credits: 4, creditsMax: 4, usd: 0.02, usdMax: 0.02, batch: 1, variants: 1, basis: 'single' },
      priceVariants: [{ variant: null, credits: 4, unit: 'per_image', usd: 0.02, kind: 'output' }],
      limits: { refField: null, maxRefs: null, maxPromptChars: 5000, aspectRatios: null, maxDurationSec: null },
      inputSchema: { prompt: { type: 'string', maxLength: 5000 } },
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
        res.end(JSON.stringify({ code: 200, data: { state: 'success', progress: 1, creditsConsumed: 4, resultJson: '{"resultUrls":[]}' } }));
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

test('references go into the field the model declares, and nowhere else', async () => {
  created.length = 0;
  await run({
    model: 'test/image-input',
    prompt: 'a cat',
    refs: ['https://example.com/cat.png'],
  });

  assert.equal(created.length, 1);
  const { input } = created[0];
  assert.deepEqual(input.image_input, ['https://example.com/cat.png']);
  // The whole point: no reference is smuggled into image_urls "just in case".
  assert.equal('image_urls' in input, false);
});

test('a single-URL field gets a URL, not a list of one', async () => {
  created.length = 0;
  await run({
    model: 'test/single-frame',
    prompt: 'a drone shot',
    refs: ['https://example.com/frame.png'],
  });

  assert.equal(created[0].input.first_frame_url, 'https://example.com/frame.png');
});

test('--ref appends to images already passed through --input', async () => {
  created.length = 0;
  await run({
    model: 'test/image-input',
    prompt: 'a cat',
    input: { image_input: ['https://example.com/first.png'] },
    refs: ['https://example.com/second.png'],
  });

  assert.deepEqual(created[0].input.image_input, ['https://example.com/first.png', 'https://example.com/second.png']);
});

test('a model that takes no references is refused before any request is sent', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'test/no-refs', prompt: 'a cat', refs: ['https://example.com/cat.png'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION'); // exit 11
      assert.match(err.message, /does not accept reference images/);
      return true;
    },
  );
  // Nothing was created, so nothing was charged.
  assert.equal(created.length, 0);
});

test('too many references for the declared ceiling, counting --input', async () => {
  created.length = 0;
  await assert.rejects(
    () =>
      run({
        model: 'test/single-frame',
        prompt: 'a drone shot',
        input: { first_frame_url: 'https://example.com/a.png' },
        refs: ['https://example.com/b.png'],
      }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /at most 1 references, 2 given/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('a required reference field is satisfied by --ref, not reported as missing', async () => {
  created.length = 0;
  // The field is required AND is where --ref goes. Demanding it in --input as
  // well made every --ref call for such a model fail before it started.
  await run({ model: 'test/required-ref', prompt: 'cut it out', refs: ['https://example.com/cat.png'] });
  assert.equal(created[0].input.image, 'https://example.com/cat.png');
});

test('a refField the schema does not have is refused, not sent', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'test/wrong-field', prompt: 'a cat', refs: ['https://example.com/cat.png'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /has no such field/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('a model that takes a video says so instead of just refusing', async () => {
  created.length = 0;
  await assert.rejects(
    () => run({ model: 'test/video-input', prompt: 'restyle it', refs: ['https://example.com/clip.mp4'] }),
    (err) => {
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /video_urls \(video\)/);
      return true;
    },
  );
  assert.equal(created.length, 0);
});

test('a dry run names the field the references would go into, and sends nothing', async () => {
  created.length = 0;
  const r = await run({
    model: 'test/image-input',
    prompt: 'a cat',
    refs: ['https://example.com/cat.png'],
    dryRun: true,
  });

  assert.equal(r.dryRun, true);
  assert.equal(r.refField, 'image_input');
  assert.equal(created.length, 0);
});
