/**
 * Help text. One source of truth: both the command overview and the per-command
 * detail (`gcv-kie help generate`) are rendered from here.
 *
 * Rule for the copy: first what the command does, then what it can cost you.
 * Commands that spend money are marked explicitly — that is not decoration.
 */

export const GLOBAL_FLAGS = [
  ['--json', 'machine output: one envelope on stdout, events on stderr'],
  ['--quiet', 'no progress output'],
  ['--verbose', 'diagnostics on stderr'],
  ['--api-key K', 'key given explicitly, bypassing every other source'],
  ['--timeout S', 'request timeout, seconds'],
  ['--no-color', 'no ANSI colours'],
  ['--dry-run', 'compute everything, spend no money and touch no network'],
];

export const COMMANDS = {
  init: {
    group: 'Setup',
    summary: 'Setup wizard: key, credit rate, catalog — in one pass',
    usage: 'gcv-kie init [--api-key K] [--yes]',
    details:
      'Checks the key, asks for one if needed, refreshes the model catalog\n' +
      'and records the credit-to-USD rate derived from the price list.\n' +
      'In a non-interactive environment it asks nothing — it prints what is missing.',
    examples: [['gcv-kie init', 'full setup with questions'], ['gcv-kie init --api-key sk-... --yes', 'no questions asked']],
  },

  auth: {
    group: 'Setup',
    summary: 'Access key: set it, show its source, test it, remove it',
    usage: 'gcv-kie auth <set|show|test|clear> [key]',
    details:
      'set   — write the key into ~/.gcv/config.json (mode 600)\n' +
      'show  — where the key currently comes from, and its mask. The value is never printed\n' +
      'test  — a real balance request: is the key working or not\n' +
      'clear — remove the key from the config (environment variables are untouched)\n\n' +
      'Key lookup order:\n' +
      '  --api-key → project .env → environment variable → ~/.gcv/config.json → MCP argument',
    examples: [
      ['gcv-kie auth set sk-...', 'store the key globally'],
      ['gcv-kie auth show', 'find out which key will be picked up'],
      ['gcv-kie auth test', 'check that the key works'],
    ],
  },

  config: {
    group: 'Setup',
    summary: 'Other settings: base URL, credit rate, download location',
    usage: 'gcv-kie config <get|set|path> [path] [value]',
    details:
      'download.dir      your own permanent download path (instead of ~/.gcv/output)\n' +
      'download.enabled  false — do not download at all until you turn it back on',
    examples: [
      ['gcv-kie config get', 'the whole config, keys masked'],
      ['gcv-kie config set download.dir ~/Pictures/gcv', 'your own download path, permanently'],
      ['gcv-kie config set providers.kie.creditUsd 0.005', 'credit-to-USD rate'],
      ['gcv-kie config path', 'where the file lives'],
    ],
  },

  doctor: {
    group: 'Setup',
    summary: 'Readiness check: key, connectivity, catalog, rate',
    usage: 'gcv-kie doctor',
    details: 'The first thing to run on any confusing error. Spends no money.',
    examples: [['gcv-kie doctor', '']],
  },

  models: {
    group: 'Catalog',
    summary: 'List models with prices and limits',
    usage: 'gcv-kie models [--type image|video|audio|text] [--search TEXT] [--sort price|name] [--limit N]',
    details:
      'Data comes from the local cache. If the cache is empty or stale, run `gcv-kie sync` first.\n' +
      'A price shown as "7–14" means it depends on request parameters (usually resolution).',
    examples: [
      ['gcv-kie models --type image --sort price', 'images from cheapest to priciest'],
      ['gcv-kie models --search banana', 'search by name and description'],
    ],
  },

  prices: {
    group: 'Catalog',
    summary: 'Detailed model pricing: every variant and surcharge',
    usage: 'gcv-kie prices [MODEL] [--type image|video|audio] [--limit N]',
    details:
      'With no argument — a summary of every model that has a price.\n' +
      'With a model — all of its price variants: resolutions, modes, input image\n' +
      'surcharges. The source is the kie.ai price list, not guesswork.',
    examples: [
      ['gcv-kie prices qwen3/pro-text-to-image', 'every price variant of one model'],
      ['gcv-kie prices --type video --limit 20', 'the cheapest video models'],
    ],
  },

  schema: {
    group: 'Catalog',
    summary: 'Model parameter schema: fields, allowed values, limits',
    usage: 'gcv-kie schema MODEL [--raw]',
    details: 'What you may pass in --input. Read it before generating, not after an error.',
    examples: [
      ['gcv-kie schema google/nano-banana', ''],
      ['gcv-kie schema google/nano-banana --raw', 'raw schema JSON'],
    ],
  },

  pick: {
    group: 'Catalog',
    summary: 'Pick a model for a task and a budget',
    usage: 'gcv-kie pick <image|video|audio> [--quality draft|good|best] [--budget CREDITS] [--refs N]',
    details:
      'Returns several candidates with prices and reasoning, rather than one "best" answer.\n' +
      'The choice is made from catalog prices and limits — from facts, not taste.',
    examples: [
      ['gcv-kie pick image --quality draft', 'cheap and plenty'],
      ['gcv-kie pick video --budget 500', 'what fits into 500 credits'],
      ['gcv-kie pick image --refs 3', 'only models that accept 3 references'],
    ],
  },

  sync: {
    group: 'Catalog',
    summary: 'Refresh the catalog: prices from the price list, slugs and schemas from the docs',
    usage: 'gcv-kie sync [--timeout S] [--force]',
    details:
      'Prices are always refreshed in full — the kie.ai price list (408 rows) is cheap to fetch.\n' +
      'A model parameter schema (OpenAPI) is cached for 30 days: model pages change\n' +
      'rarely, and re-parsing every model on each sync is wasted network.\n' +
      '--force clears that cache and re-parses everything.\n' +
      'The credit rate is derived from the price data and written to the config unless\n' +
      'you set your own. Anything unmatched is shown separately, never invented.\n' +
      'Models added via `catalog set` are untouched: they live in their own file.',
    examples: [['gcv-kie sync', 'normal refresh, schemas younger than 30d are reused'], ['gcv-kie sync --force', 're-parse every schema']],
  },

  catalog: {
    group: 'Catalog',
    summary: 'Low-level operations on the catalog cache',
    usage: 'gcv-kie catalog <list|show|refresh|add|set|unset|disable|enable|import> [...]',
    details:
      'For everyday work, models / prices / schema / sync are more convenient.\n' +
      'This is manual cache editing: add a model, fix a price, import a batch.\n\n' +
      'PREFER `catalog add`. It takes a docs.kie.ai page (or a model slug, or a\n' +
      'kie.ai link carrying one) and reads the slug, the parameter schema and the\n' +
      'limits out of the page\'s own OpenAPI block, then takes the price from the\n' +
      'live price list. Nothing is typed in, so nothing can be mistyped or made up.\n' +
      '`catalog set` is the fallback for models kie.ai documents nowhere — there the\n' +
      'numbers come from a person, and a wrong one silently distorts every estimate.\n' +
      'A model with no price found is still added: estimate then refuses to guess.\n\n' +
      '`disable` switches a model off: it drops out of models/prices/pick, and\n' +
      'estimate and generate refuse it outright. Nothing is deleted — `show` still\n' +
      'displays it, `--all` lists it, `enable` brings it back. Use it to keep an\n' +
      'expensive or unwanted model from ever being picked, by you or by an agent.\n\n' +
      'set/import write to a SEPARATE file (~/.gcv/cache/kie/overrides.json), which\n' +
      'sync never overwrites — otherwise every refresh would delete models you added\n' +
      'because kie.ai does not publish them. Manual values win over fetched ones, so a\n' +
      'model kie.ai later starts publishing keeps your price until catalog unset drops\n' +
      'the entry. sync names those models when it finds them.',
    examples: [
      ['gcv-kie catalog add https://docs.kie.ai/market/qwen3-pro/text-to-image', 'add from its docs page'],
      ['gcv-kie catalog add qwen3/pro-text-to-image', 'same, by slug'],
      ['gcv-kie catalog set --model my/model --type image --credits 5', 'add a model by hand'],
      ['gcv-kie catalog set --model my/model --ref-field image_input --max-refs 8', 'name the field --ref goes into'],
      ['gcv-kie catalog disable kling/v2-1-master-text-to-video', 'never call this one'],
      ['gcv-kie catalog enable kling/v2-1-master-text-to-video', 'allow it again'],
      ['gcv-kie models --all', 'listing including switched-off models'],
      ['gcv-kie catalog unset my/model', 'drop the manual entry, go back to live data'],
      ['gcv-kie catalog import ./models.json', 'import a batch'],
      ['gcv-kie catalog import ./models.json --replace', 'replace all manual entries with the file'],
    ],
  },

  estimate: {
    group: 'Generation',
    summary: 'What this will cost. Spends no money',
    usage:
      'gcv-kie estimate --model MODEL [--count N] [--input JSON] [--ref FILE]...\n' +
      '                 [--video FILE] [--audio FILE] [--file FIELD=FILE]...',
    details:
      'When the price depends on parameters (resolution, video/audio on the input),\n' +
      'the CLI tries to resolve it to an exact number from --input/--ref/--video/--audio/--file\n' +
      '— exactly as they will be passed to generate. A --file is priced as whatever\n' +
      'kind its field takes: an image joins the reference count, a clip switches the\n' +
      'price to the "with video on the input" variant. On success you get an [exact]\n' +
      'marker and priceBasis: "exact". When it fails because a value is missing,\n' +
      'the hint names the specific parameter (missingFields). When it cannot be\n' +
      'resolved at all you get an honest range, and safety limits use the upper bound.',
    examples: [
      ['gcv-kie estimate --model google/nano-banana --count 5', ''],
      ['gcv-kie estimate --model qwen3/pro-text-to-image --input \'{"resolution":"2K"}\'', 'exact price instead of a range'],
      ['gcv-kie estimate --model bytedance/seedance-2-5 --input \'{"duration":5}\' --ref ./frame.png', 'accounts for the reference'],
    ],
  },

  generate: {
    group: 'Generation',
    summary: 'SPENDS MONEY. Create a generation and collect the result',
    usage:
      'gcv-kie generate --model MODEL --prompt TEXT [--ref FILE]... [--video FILE]... [--audio FILE]...\n' +
      '                 [--file FIELD=FILE]... [--count N] [--out DIR] [--no-download] [--wait]\n' +
      '                 [--max-cost CREDITS] [--input JSON]',
    details:
      'Money is charged when the task is created, not when the result arrives:\n' +
      'a failed generation is money already spent.\n\n' +
      'Therefore:\n' +
      '  --max-cost  always set it. A refusal (code 10) is cheaper than being off by 10x\n' +
      '  --dry-run   runs every check for free and without network access\n' +
      '  repeating the same command does not create a second task — idempotency holds\n\n' +
      'Downloading the result is ON by default: kie.ai keeps files for a limited\n' +
      'time (up to 14 days per their docs), so without a download the result is\n' +
      'lost silently. Path selection order:\n' +
      '  --out DIR                 explicit path, always wins\n' +
      '  gcv-kie config set download.dir <path>   your own path, permanently\n' +
      '  ~/.gcv/output             the default when nothing is set, created automatically\n' +
      '  --no-download             skip the download for this call\n' +
      '  gcv-kie config set download.enabled false   never download until you turn it back on\n\n' +
      'Local paths in --ref, --video, --audio and --file are uploaded automatically;\n' +
      'the link lives 3 days.\n\n' +
      'Every file goes into the input field the model itself documents:\n' +
      '  --ref     a reference image → limits.refField (image_urls for one model,\n' +
      '            image_input, reference_image_urls or first_frame_url for the next)\n' +
      '  --video   a source clip → the video entry of limits.inputFiles\n' +
      '            (video_url, video_urls, first_clip_url — the name varies)\n' +
      '  --audio   a track to lip-sync or drive an avatar → the audio entry\n' +
      '            (audio_url, driving_audio_url)\n' +
      '  --file    any other input the model declares, named outright:\n' +
      '            --file last_frame_url=./end.png\n\n' +
      'The first three cover the MAIN input of each kind. A model may have more, and\n' +
      '15 models in the catalog do: a frame to end on (last_frame_url, end_image_url,\n' +
      'tail_image_url), a mask to paint through (mask_url), a character reference\n' +
      'beside the picture being edited (reference_image_urls). Those have no flag of\n' +
      'their own — you name the field, because only the model knows what it calls it.\n' +
      'The full list is in limits.inputFiles: gcv-kie catalog show <model> --json.\n\n' +
      'A model with no such field is refused with code 11 before any money is spent,\n' +
      'instead of being sent a file it would silently ignore — kie.ai accepts an\n' +
      'unknown field, charges for the task and generates without it.\n' +
      '--dry-run prints every field the files would go into.\n\n' +
      '--ref/--video/--audio are separate flags on purpose: the kind is stated, not\n' +
      'guessed from the extension, so the refusal can say WHICH kind is not taken.',
    examples: [
      ['gcv-kie generate --model google/nano-banana --prompt "ginger cat in a spacesuit" --wait --max-cost 20', 'downloads into the default folder'],
      ['gcv-kie generate --model google/nano-banana --prompt "..." --out ./out --wait --max-cost 20', 'download into a specific folder'],
      ['gcv-kie generate --model google/nano-banana --prompt "..." --no-download --wait --max-cost 20', 'link only, no download'],
      ['gcv-kie generate --model google/nano-banana-edit --prompt "same cat, side view" --ref ./cat.png --wait', 'with a reference'],
      ['gcv-kie generate --model topaz/video-upscale --video ./clip.mp4 --wait', 'a clip on the input, uploaded automatically'],
      ['gcv-kie generate --model volcengine/video-to-video-lip-sync --video ./clip.mp4 --audio ./voice.mp3 --wait', 'video and audio at once'],
      ['gcv-kie generate --model kling/ai-avatar-pro --ref ./face.png --audio ./voice.mp3 --wait', 'an avatar: image plus a track'],
      ['gcv-kie generate --model bytedance/seedance-2-5 --prompt "..." --ref ./start.png --file last_frame_url=./end.png --wait', 'first frame → last frame'],
      ['gcv-kie generate --model ideogram/v3-edit --prompt "..." --ref ./photo.png --file mask_url=./mask.png --wait', 'edit through a mask'],
      ['gcv-kie generate --model wan/2-7-image-to-video --prompt "..." --file first_clip_url=./clip.mp4 --dry-run', 'continue a clip, checked for free'],
      ['gcv-kie generate --model bytedance/seedance-2-5 --prompt "drone over a forest" --input \'{"duration":5,"resolution":"720p"}\' --wait', 'video with parameters'],
      ['gcv-kie generate --model google/veo3-1 --prompt "..." --count 4 --dry-run', 'check the plan for free'],
    ],
  },

  status: {
    group: 'Generation',
    summary: 'Task state by its id',
    usage: 'gcv-kie status TASK_ID',
    examples: [['gcv-kie status task_abc123', '']],
  },

  wait: {
    group: 'Generation',
    summary: 'Wait for a task to finish',
    usage: 'gcv-kie wait TASK_ID [--poll S] [--wait-timeout S]',
    examples: [['gcv-kie wait task_abc123 --poll 15', '']],
  },

  download: {
    group: 'Generation',
    summary: 'Download the result of a finished task',
    usage: 'gcv-kie download TASK_ID [--out DIR]',
    examples: [['gcv-kie download task_abc123 --out ./out', '']],
  },

  upload: {
    group: 'Generation',
    summary: 'Upload a file and get a public URL to use as a reference',
    usage: 'gcv-kie upload FILE [FILE...]',
    details: 'The link lives 3 days. You rarely need this by hand — generate does it for you.',
    examples: [['gcv-kie upload ./character.png', '']],
  },

  cancel: {
    group: 'Generation',
    summary: 'Task cancellation — kie.ai does not support it',
    usage: 'gcv-kie cancel TASK_ID',
    details: 'Always returns code 9. The money was charged at task creation; there is nothing to cancel.',
    examples: [],
  },

  balance: {
    group: 'Money',
    summary: 'Remaining credits on the account',
    usage: 'gcv-kie balance',
    details: 'Alias: credits',
    examples: [['gcv-kie balance', '']],
  },

  jobs: {
    group: 'Money',
    summary: 'Recent tasks: what ran, how it ended, what it cost',
    usage: 'gcv-kie jobs [--limit N] [--run-id ID] [--failed]',
    examples: [
      ['gcv-kie jobs --limit 20', ''],
      ['gcv-kie jobs --failed', 'failures only — those were charged too'],
    ],
  },

  spend: {
    group: 'Money',
    summary: 'Spend report for a period',
    usage: 'gcv-kie spend [--since ISO-DATE] [--run-id ID] [--by-model]',
    details: 'Alias: ledger',
    examples: [
      ['gcv-kie spend --since 2026-08-01', ''],
      ['gcv-kie spend --by-model', 'where the money actually went'],
    ],
  },

  version: { group: 'Other', summary: 'CLI and contract version', usage: 'gcv-kie version', examples: [] },
  help: {
    group: 'Other',
    summary: 'Help. With an argument — details for one command',
    usage: 'gcv-kie help [COMMAND]',
    examples: [['gcv-kie help generate', 'details about generation']],
  },
};

export const ALIASES = {
  run: 'generate',
  credits: 'balance',
  ledger: 'spend',
  setup: 'init',
  key: 'auth',
  recommend: 'pick',
  refresh: 'sync',
};

const EXIT_TABLE = [
  ['0', 'success'],
  ['2', 'bad arguments'],
  ['3', 'key missing or rejected'],
  ['4', 'not enough credits'],
  ['5', 'kie.ai failure'],
  ['6', 'timeout'],
  ['7', 'generation failed — money spent'],
  ['8', 'network unavailable'],
  ['9', 'kie.ai cannot do this'],
  ['10', 'estimate above --max-cost'],
  ['11', 'parameter validation failed — no money spent'],
];

export function renderOverview(version, c) {
  const groups = new Map();
  for (const [name, cmd] of Object.entries(COMMANDS)) {
    if (!groups.has(cmd.group)) groups.set(cmd.group, []);
    groups.get(cmd.group).push([name, cmd.summary]);
  }

  const width = Math.max(...Object.keys(COMMANDS).map((n) => n.length)) + 2;
  const out = [
    `${c.bold(`gcv-kie ${version}`)} — image, video and music generation through kie.ai`,
    '',
    `${c.dim('Getting started:')}  gcv-kie init  →  gcv-kie pick image  →  gcv-kie generate ...`,
    '',
  ];

  for (const [group, items] of groups) {
    out.push(c.bold(group.toUpperCase()));
    for (const [name, summary] of items) {
      const paid = name === 'generate';
      out.push(`  ${c.cyan(name.padEnd(width))}${paid ? c.yellow(summary) : summary}`);
    }
    out.push('');
  }

  out.push(c.bold('GLOBAL FLAGS'));
  for (const [flag, desc] of GLOBAL_FLAGS) out.push(`  ${c.cyan(flag.padEnd(width + 4))}${desc}`);
  out.push('');
  out.push(c.bold('SAFETY LIMITS') + c.dim('  (generate)'));
  out.push(`  ${c.cyan('--max-cost N'.padEnd(width + 4))}refuse if the estimate exceeds N credits`);
  out.push(`  ${c.cyan('--idempotency-key K'.padEnd(width + 4))}a repeat with the same key creates no second task`);
  out.push(`  ${c.cyan('--force'.padEnd(width + 4))}ignore idempotency`);
  out.push('');
  out.push(c.bold('ALIASES'));
  out.push('  ' + Object.entries(ALIASES).map(([a, t]) => `${a} → ${t}`).join('  ·  '));
  out.push('');
  out.push(c.bold('EXIT CODES'));
  out.push('  ' + EXIT_TABLE.map(([code, desc]) => `${code} ${c.dim(desc)}`).join('  ·  '));
  out.push('');
  out.push(c.dim('Details for a command:  gcv-kie help <command>'));
  out.push(c.dim('API key:                https://kie.ai/api-key'));
  return out.join('\n');
}

export function renderCommand(name, c) {
  const cmd = COMMANDS[name];
  if (!cmd) return null;

  const out = [`${c.bold(name)} — ${cmd.summary}`, ''];
  out.push(c.bold('USAGE'));
  out.push(cmd.usage.split('\n').map((l) => '  ' + l).join('\n'));

  if (cmd.details) {
    out.push('');
    out.push(cmd.details.split('\n').map((l) => (l ? '  ' + l : '')).join('\n'));
  }
  if (cmd.examples?.length) {
    out.push('');
    out.push(c.bold('EXAMPLES'));
    for (const [ex, note] of cmd.examples) {
      out.push('  ' + c.cyan(ex));
      if (note) out.push('  ' + c.dim(note));
      out.push('');
    }
  }
  const aliases = Object.entries(ALIASES).filter(([, target]) => target === name).map(([a]) => a);
  if (aliases.length) out.push(c.dim(`Aliases: ${aliases.join(', ')}`));
  return out.join('\n').trimEnd();
}
