#!/usr/bin/env node
/**
 * gcv-kie — CLI for kie.ai. Implements CLI-CONTRACT v1.
 * There is no logic here: parse arguments, call src/, print the envelope.
 */

import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import * as cfg from '../src/config.mjs';
import * as api from '../src/api.mjs';
import * as catalog from '../src/catalog.mjs';
import * as gen from '../src/generate.mjs';
import * as ledger from '../src/ledger.mjs';
import { EXIT, GcvError, usage, notSupported } from '../src/errors.mjs';
import { initOutput, ok, fail, table, color, event } from '../src/output.mjs';
import { COMMANDS, ALIASES, renderOverview, renderCommand } from '../src/help.mjs';

const VERSION = cfg.VERSION;

// ── argument parsing ─────────────────────────────────────────────────────────

const REPEATABLE = new Set(['ref', 'file', 'video', 'audio']);
const BOOLEAN = new Set([
  'json', 'quiet', 'verbose', 'no-color', 'yes', 'dry-run', 'wait',
  'force', 'replace', 'help', 'version', 'refresh',
  'raw', 'failed', 'by-model', 'no-download', 'all',
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = (eq === -1 ? a.slice(2) : a.slice(2, eq)).trim();
    let value;
    if (eq !== -1) value = a.slice(eq + 1);
    else if (BOOLEAN.has(name)) value = true;
    else {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw usage(`Flag --${name} requires a value`);
      }
      i++;
    }
    if (REPEATABLE.has(name)) (flags[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { flags, positional };
}

/**
 * `--file <field>=<path|url>`, repeatable — a file addressed to a named input
 * field of the model. The split is on the FIRST `=`, because a URL carries its
 * own: `--file last_frame_url=https://x/y?sig=a=b` names one field and one URL.
 *
 * A bare `--file ./x.png` is rejected rather than guessed at: which field it was
 * meant for is exactly the question this flag exists to answer, and the wrong
 * answer is a paid generation that ignored the file.
 *
 * @returns {{field: string, value: string}[]}
 */
function parseFileFlags(raw) {
  return (raw ?? []).map((entry) => {
    const s = String(entry);
    const eq = s.indexOf('=');
    if (eq < 1) {
      throw usage(
        `--file needs a field name: --file <field>=<path|url> (got "${s}"). ` +
          `The fields a model takes are in limits.inputFiles: gcv-kie catalog show <model> --json.`,
      );
    }
    return { field: s.slice(0, eq).trim(), value: s.slice(eq + 1) };
  });
}

/** --input accepts a JSON string or @path-to-file. */
function parseInput(raw) {
  if (!raw) return {};
  try {
    const text = raw.startsWith('@') ? readFileSync(resolve(raw.slice(1)), 'utf8') : raw;
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw usage('--input must be a JSON object');
    }
    return parsed;
  } catch (e) {
    if (e instanceof GcvError) throw e;
    throw usage(`--input could not be parsed as JSON: ${e.message}`);
  }
}

const num = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw usage(`--${name} must be a number, got "${v}"`);
  return n;
};

// ── commands ─────────────────────────────────────────────────────────────────

const commands = {
  async doctor(flags) {
    const key = cfg.resolveApiKey(flags['api-key']);
    const checks = [];
    checks.push({ name: 'Node', ok: true, detail: process.version });
    checks.push({
      name: 'API key',
      ok: !!key.key,
      detail: key.key ? `${key.source} (${cfg.maskKey(key.key)})` : 'not found',
    });

    let balance = null;
    let apiOk = false;
    if (key.key) {
      try {
        balance = await api.getCredits(key.key, num(flags.timeout) * 1000 || 20_000);
        apiOk = true;
      } catch (e) {
        checks.push({ name: 'kie.ai connectivity', ok: false, detail: e.message });
      }
    }
    if (apiOk) checks.push({ name: 'kie.ai connectivity', ok: true, detail: `balance ${balance} credits` });

    const cat = catalog.load();
    checks.push({
      name: 'Model catalog',
      ok: !cat.isStale,
      detail: cat.seeded
        ? 'seed only, no prices — run `catalog refresh`'
        : `${cat.models.length} models, refreshed ${cat.fetchedAt}${cat.isStale ? ' (stale)' : ''}` +
          (cat.manual ? `, ${cat.manual} entered by hand` : ''),
    });

    const rate = cfg.creditUsdRate();
    checks.push({
      name: 'Credit→USD rate',
      ok: rate != null,
      detail: rate != null ? `1 credit = ${rate}` : 'unset — estimates will be in credits only',
    });

    const healthy = checks.every((c) => c.ok);
    return ok(
      { healthy, checks, balance, apiKeySource: key.source, baseUrl: cfg.BASE_URL(), version: VERSION },
      { apiKeySource: key.source },
      (d) =>
        d.checks
          .map((c) => `${c.ok ? color.green('✓') : color.red('✗')} ${c.name.padEnd(18)} ${color.dim(c.detail)}`)
          .join('\n') +
        `\n\n${d.healthy ? color.green('Ready to go.') : color.yellow('Some checks are open — see above.')}`,
    );
  },

  async balance(flags) {
    const { key, source } = cfg.requireApiKey(flags['api-key']);
    const credits = await api.getCredits(key, num(flags.timeout) * 1000 || 20_000);
    const usd = cfg.creditsToUsd(credits);
    return ok({ credits, usd, currency: 'credits' }, { apiKeySource: source }, (d) =>
      `${color.bold(String(d.credits))} credits${d.usd != null ? color.dim(`  ≈ ${d.usd}`) : color.dim('  (USD rate not set)')}`,
    );
  },

  async catalog(flags, positional) {
    const sub = positional[0];

    if (sub === 'refresh') {
      const r = await catalog.refresh({ timeoutMs: num(flags.timeout) * 1000 || 30_000 });
      return ok(r, {}, (d) =>
        d.updated
          ? `${color.green('✓')} catalog refreshed: ${d.count} models from ${d.source}`
          : `${color.yellow('!')} ${d.hint}`,
      );
    }

    if (sub === 'show') {
      const id = positional[1] || flags.model;
      if (!id) throw usage('Name a model: gcv-kie catalog show <model>');
      const r = catalog.show(id);
      return ok(r, {}, (d) => JSON.stringify(d.model, null, 2));
    }

    if (sub === 'set') {
      if (!flags.model) throw usage('gcv-kie catalog set --model <id> [--type image] [--credits N] ...');
      // A hand-entered model is stored separately from the fetched catalog and
      // wins over it — see the comment at the top of src/catalog.mjs.
      const entry = {
        id: flags.model,
        type: flags.type ?? null,
        modes: flags.modes ? String(flags.modes).split(',').map((s) => s.trim()) : [],
        price: { unit: flags['price-unit'] ?? null, credits: num(flags.credits, 'credits') ?? null },
        limits: {
          // Which input field takes reference images. Without it --ref has
          // nowhere to go and generate refuses rather than guessing image_urls.
          refField: flags['ref-field'] ?? null,
          maxRefs: num(flags['max-refs'], 'max-refs') ?? null,
          maxPromptChars: num(flags['max-prompt-chars'], 'max-prompt-chars') ?? null,
          aspectRatios: flags['aspect-ratios'] ? String(flags['aspect-ratios']).split(',') : null,
          maxDurationSec: num(flags['max-duration'], 'max-duration') ?? null,
        },
        inputSchema: flags['input-schema'] ? parseInput(flags['input-schema']) : null,
        notes: flags.notes ?? null,
        source: flags.source ?? 'manual',
        verified: flags.verified !== 'false',
      };
      const saved = catalog.upsert(entry);
      return ok({ model: saved }, {}, (d) =>
        `${color.green('✓')} stored by hand: ${d.model.id}\n` +
        color.dim(`  Kept apart from the fetched catalog — gcv-kie sync will not remove it.\n`) +
        color.dim(`  Undo: gcv-kie catalog unset ${d.model.id}`),
      );
    }

    if (sub === 'add') {
      const ref = positional[1] || flags.url || flags.model;
      if (!ref) throw usage('gcv-kie catalog add <docs-url | model-slug>');
      const r = await catalog.addFromDocs(ref, { timeoutMs: num(flags.timeout) * 1000 || 30_000 });
      return ok(r, {}, (d) => {
        const m = d.model;
        const price = d.priced
          ? `${m.price.credits}${m.price.creditsMax !== m.price.credits ? `–${m.price.creditsMax}` : ''} credits ${m.price.unit ?? ''}`
          : color.yellow('unknown — estimate will refuse to guess');
        return (
          `${color.green('✓')} added from the docs: ${color.bold(m.id)}\n` +
          `  type     ${m.type ?? '—'}${m.modes?.length ? color.dim(`  (${m.modes.join(', ')})`) : ''}\n` +
          `  price    ${price} ${color.dim(`from ${d.priceRows} price row(s)`)}\n` +
          `  schema   ${m.inputSchema ? `${Object.keys(m.inputSchema).length} fields` : '—'}\n` +
          `  source   ${color.dim(d.url)}\n\n` +
          color.dim('Every value was read from the page, none typed in. Kept across sync.')
        );
      });
    }

    if (sub === 'disable' || sub === 'enable') {
      const id = positional[1] || flags.model;
      if (!id) throw usage(`gcv-kie catalog ${sub} <model>`);
      const r = catalog.setEnabled(id, sub === 'enable');
      return ok(r, {}, (d) =>
        d.disabled
          ? `${color.yellow('○')} switched off: ${d.model}${d.changed ? '' : color.dim(' (already was)')}\n` +
            color.dim('  Hidden from models/pick, and generate will refuse it. Survives sync.')
          : `${color.green('●')} switched on: ${d.model}${d.changed ? '' : color.dim(' (already was)')}`,
      );
    }

    if (sub === 'unset') {
      const id = positional[1] || flags.model;
      if (!id) throw usage('gcv-kie catalog unset <model>');
      const removed = catalog.unset(id);
      return ok({ model: id, removed }, {}, (d) =>
        d.removed
          ? `${color.green('✓')} manual entry removed: ${d.model}\n` +
            color.dim('  From now on the model is whatever kie.ai says — or absent, if kie.ai says nothing.')
          : `${color.yellow('!')} ${d.model} was not entered by hand — nothing to remove.\n` +
            color.dim('  Fetched models are not deleted one by one: they come back on the next sync.'),
      );
    }

    if (sub === 'import') {
      const path = positional[1] || flags.file;
      if (!path) throw usage('gcv-kie catalog import <file.json>');
      const raw = JSON.parse(readFileSync(resolve(String(path)), 'utf8'));
      const entries = Array.isArray(raw) ? raw : raw.models || [];
      if (!entries.length) throw usage('No models in the file (expected an array or {models: []})');
      const r = catalog.importModels(entries, { replace: !!flags.replace });
      return ok(r, {}, (d) =>
        `${color.green('✓')} imported ${d.added}, ${d.manual} manual models total\n` +
        color.dim(`  Catalog now holds ${d.count} models counting the fetched ones.`),
      );
    }

    // list by default
    const r = catalog.list({ type: flags.type, mode: flags.mode, query: flags.query, includeDisabled: !!flags.all });
    return ok(r, {}, (d) => {
      const head = d.staleness.seeded
        ? color.yellow('Catalog is empty — this is a seed without prices. Run: gcv-kie catalog refresh\n\n')
        : d.staleness.isStale
          ? color.yellow(`Catalog is stale (${d.staleness.fetchedAt ?? 'never'})\n\n`)
          : '';
      return (
        head +
        table(d.models, [
          { title: 'MODEL', get: (m) => m.id },
          { title: 'TYPE', get: (m) => m.type ?? '—' },
          { title: 'CREDITS', get: (m) => m.price.credits ?? '?' },
          { title: 'USD', get: (m) => (m.price.usd != null ? `${m.price.usd}` : '?') },
          { title: 'MAX REFS', get: (m) => refsCell(m.limits) },
          { title: '✓', get: (m) => (m.verified ? 'yes' : 'no') },
        ])
      );
    });
  },

  async upload(flags, positional) {
    const { key, source } = cfg.requireApiKey(flags['api-key']);
    const files = [...positional, ...(flags.file || [])];
    if (!files.length) throw usage('gcv-kie upload <file> [file...]');
    const uploaded = [];
    for (const f of files) {
      const r = await api.uploadFile(key, resolve(f), { timeoutMs: num(flags.timeout) * 1000 });
      event('uploaded', { file: f, url: r.url });
      uploaded.push({ source: f, ...r });
    }
    return ok({ files: uploaded }, { apiKeySource: source }, (d) =>
      d.files.map((f) => `${f.source}\n  → ${f.url}  ${color.dim('(lives 3 days)')}`).join('\n'),
    );
  },

  async estimate(flags) {
    if (!flags.model) {
      throw usage(
        'gcv-kie estimate --model <id> [--count N] [--input JSON] [--ref FILE]... ' +
          '[--video FILE] [--audio FILE] [--file FIELD=FILE]...',
      );
    }
    const r = gen.estimate({
      model: flags.model,
      count: num(flags.count, 'count') ?? 1,
      input: parseInput(flags.input),
      refs: flags.ref || [],
      // Some price lists charge differently "with video" / "with audio" on the
      // input, and those files are not in --input — they go into the model's
      // own field later. Without them the estimate quotes the wrong variant.
      videos: flags.video || [],
      audios: flags.audio || [],
      files: parseFileFlags(flags.file),
    });
    return ok(r, {}, (d) => {
      if (!d.known) return color.yellow(d.hint);
      const credits = d.isRange ? `${d.estCredits}–${d.estCreditsMax}` : String(d.estCredits);
      const usd = d.estUsd == null ? color.dim('  (rate not set)')
        : d.isRange ? color.dim(`  ≈ $${d.estUsd}–$${d.estUsdMax}`) : color.dim(`  ≈ $${d.estUsd}`);
      const exactBadge = d.priceBasis === 'exact' ? color.green(' [exact]') : '';
      const head = `${d.model} × ${d.count} = ${color.bold(credits)} credits${usd}${exactBadge}`;
      const surcharge = d.inputSurchargeCredits ? `\n${color.dim(`including ${d.inputSurchargeCredits} cr. surcharge for input images`)}` : '';
      const note = d.note ? `\n${d.priceBasis === 'exact' ? color.dim(d.note) : color.yellow(d.note)}` : '';
      return head + surcharge + note;
    });
  },

  async generate(flags) {
    if (!flags.model) {
      throw usage(
        'gcv-kie generate --model <id> --prompt <text> [--ref FILE]... [--video FILE] [--audio FILE] ' +
          '[--file FIELD=FILE]... [--wait] [--out DIR] [--no-download]',
      );
    }
    // Before the key: a model switched off here is not going to be called
    // whatever the key says, and "set up an API key first" would be a
    // misleading answer to "why did nothing happen".
    catalog.assertEnabled(flags.model);
    const { key, source } = cfg.requireApiKey(flags['api-key']);

    // Fetch the balance up front — the safety check needs it before createTask.
    // With --dry-run we touch no network at all: a check must cost nothing and never hang.
    let balance = null;
    if (!flags['dry-run']) {
      try {
        balance = await api.getCredits(key, 20_000);
      } catch {
        /* A missing balance must not block generation — the safety check just gets weaker. */
      }
    }

    // Downloading is ON by default (results live on kie.ai for a limited time).
    // --out is an explicit path. --no-download is an explicit opt-out for this call.
    // With neither set we take the path from the config, or the default inside
    // ~/.gcv/output, creating it if needed.
    let out = null;
    let outInfo = null;
    if (flags['no-download']) {
      outInfo = { dir: null, source: 'flag:--no-download', enabled: false };
    } else if (flags.out) {
      out = resolve(flags.out);
      outInfo = { dir: out, source: 'flag:--out', enabled: true };
    } else {
      const r = cfg.resolveOutputDir();
      outInfo = r;
      if (r.enabled && r.dir) {
        out = r.dir;
        mkdirSync(out, { recursive: true });
      }
    }

    const r = await gen.generate(key, {
      model: flags.model,
      prompt: flags.prompt,
      input: parseInput(flags.input),
      refs: flags.ref || [],
      // Video and audio have their own flags rather than being sorted out of
      // --ref by file extension: the model is refused before the money moves
      // when it has no field for that kind, and a refusal must say which kind
      // it is refusing.
      videos: flags.video || [],
      audios: flags.audio || [],
      // --ref/--video/--audio cover the main input of each kind. Everything else
      // the model declares — a closing frame, a mask, a second reference — is
      // addressed by name, because only the model knows what it calls them.
      files: parseFileFlags(flags.file),
      count: num(flags.count, 'count') ?? 1,
      out,
      wait: !!flags.wait,
      pollSec: num(flags.poll, 'poll') ?? 10,
      waitTimeoutSec: num(flags['wait-timeout'], 'wait-timeout') ?? 900,
      timeoutMs: (num(flags.timeout, 'timeout') ?? 60) * 1000,
      maxCostCredits: num(flags['max-cost'], 'max-cost') ?? null,
      idempotencyKey: flags['idempotency-key'] ?? null,
      force: !!flags.force,
      dryRun: !!flags['dry-run'],
      runId: flags['run-id'] ?? null,
      balance,
    });

    return ok(r, { apiKeySource: source, balanceBefore: balance, output: outInfo }, (d) => {
      if (d.dryRun) {
        return (
          color.yellow('dry-run: ') +
          JSON.stringify(d.estimate, null, 2) +
          // The one thing a dry run must not keep to itself: which field each
          // file lands in. Wrong field = paid generation without it.
          (d.refField ? color.dim(`\nreferences → input.${d.refField}`) : '') +
          (d.mediaFields ?? []).map((m) => color.dim(`\n${m.kind} → input.${m.field}`)).join('') +
          (d.fileFields ?? [])
            .map((f) => color.dim(`\n--file → input.${f.field}${f.role ? ` (${f.role})` : ''}`))
            .join('')
        );
      }
      const warn = d.warnings?.length ? d.warnings.map((w) => color.yellow(`! ${w}`)).join('\n') + '\n\n' : '';
      const reusedNote = d.reused
        ? color.yellow(
            'Reused the result of an identical call (same model, same --input, same --count) ' +
              'made under 24h ago — no money was charged again. Need a different result? Change a ' +
              'parameter or pass --force.\n\n',
          )
        : '';
      const downloadNote = !outInfo.enabled
        ? color.yellow(
            `Downloading is off (${outInfo.source}). The result only lives on kie.ai servers ` +
              `for a limited time (up to 14 days per their docs). Links are in the FILES column.\n\n`,
          )
        : outInfo.source === 'default'
          ? color.dim(
              `No download path was set — saved to ${outInfo.dir} (default). ` +
                `Your own permanent path: gcv-kie config set download.dir <path>\n\n`,
            )
          : '';
      const rows = table(d.tasks, [
        { title: 'TASK', get: (t) => t.taskId },
        { title: 'STATE', get: (t) => t.state },
        { title: 'CREDITS', get: (t) => t.creditsConsumed ?? '—' },
        { title: 'FILES', get: (t) => t.files.join(', ') || t.resultUrls[0] || '—' },
      ]);
      const t = d.totals;
      return `${warn}${reusedNote}${downloadNote}${rows}\n\n${color.bold('Total:')} ${t.succeeded}/${t.count} succeeded, ${t.creditsConsumed} credits${t.actualUsd != null ? ` ≈ ${t.actualUsd}` : ''}`;
    });
  },

  async status(flags, positional) {
    const { key, source } = cfg.requireApiKey(flags['api-key']);
    const taskId = positional[0] || flags.task;
    if (!taskId) throw usage('gcv-kie status <taskId>');
    const t = await api.getTask(key, taskId, (num(flags.timeout) ?? 60) * 1000);
    return ok({ task: t }, { apiKeySource: source }, (d) =>
      `${d.task.taskId}  ${color.bold(d.task.state)}  ${d.task.progress ?? '—'}%  ${color.dim(`${d.task.creditsConsumed ?? '?'} credits`)}` +
      (d.task.failMsg ? `\n${color.red(d.task.failMsg)}` : '') +
      (d.task.resultUrls.length ? `\n${d.task.resultUrls.join('\n')}` : ''),
    );
  },

  async wait(flags, positional) {
    const { key, source } = cfg.requireApiKey(flags['api-key']);
    const taskId = positional[0] || flags.task;
    if (!taskId) throw usage('gcv-kie wait <taskId>');
    const t = await gen.pollUntilDone(key, taskId, {
      pollSec: num(flags.poll, 'poll') ?? 10,
      waitTimeoutSec: num(flags['wait-timeout'], 'wait-timeout') ?? 900,
    });
    if (t.state === 'fail') {
      throw new GcvError('JOB_FAILED', t.failMsg || 'Generation failed', { providerCode: t.failCode });
    }
    return ok({ task: t }, { apiKeySource: source }, (d) => d.task.resultUrls.join('\n') || d.task.state);
  },

  async download(flags, positional) {
    const { key, source } = cfg.requireApiKey(flags['api-key']);
    const taskId = positional[0] || flags.task;
    if (!taskId) throw usage('gcv-kie download <taskId> [--out DIR]');
    const out = resolve(flags.out || '.');
    const t = await api.getTask(key, taskId, 60_000);
    if (t.state !== 'success') {
      throw new GcvError('JOB_FAILED', `Task ${taskId} is in state "${t.state}" — nothing to download`);
    }
    const { downloadTo } = await import('../src/http.mjs');
    const files = [];
    for (const [i, url] of t.resultUrls.entries()) {
      const ext = (url.split('?')[0].match(/\.([a-z0-9]{2,4})$/i) || [, 'bin'])[1];
      const dest = resolve(out, `${taskId}_${i + 1}.${ext}`);
      files.push((await downloadTo(url, dest)).path);
    }
    event('downloaded', { taskId, files });
    return ok({ taskId, files }, { apiKeySource: source }, (d) => d.files.join('\n'));
  },

  async cancel() {
    throw notSupported('kie.ai provides no task cancellation — money is charged at createTask');
  },

  async ledger(flags) {
    const r = ledger.read({ since: flags.since, runId: flags['run-id'], limit: num(flags.limit, 'limit') ?? 200 });
    return ok(r, {}, (d) =>
      table(d.entries, [
        { title: 'TIME', get: (e) => e.ts.slice(0, 19).replace('T', ' ') },
        { title: 'MODEL', get: (e) => e.model ?? '—' },
        { title: 'STATE', get: (e) => e.state ?? '—' },
        { title: 'CREDITS', get: (e) => e.creditsConsumed ?? '—' },
      ]) + `\n\n${color.bold('Total:')} ${d.totals.tasks} tasks, ${d.totals.credits} credits, ${d.totals.failed} failed`,
    );
  },

  async config(flags, positional) {
    const sub = positional[0];
    if (sub === 'path') return ok({ path: cfg.CONFIG_PATH, home: cfg.GCV_HOME }, {}, (d) => d.path);
    if (sub === 'set') {
      const [, path, ...rest] = positional;
      const value = rest.join(' ');
      if (!path || value === '') throw usage('gcv-kie config set <path> <value>');
      const parsed = /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value === 'true' ? true : value === 'false' ? false : value;
      cfg.setConfigValue(path, parsed);
      const shown = /apikey/i.test(path) ? cfg.maskKey(String(value)) : parsed;
      return ok({ path, value: shown }, {}, (d) => `${color.green('✓')} ${d.path} = ${d.value}`);
    }
    if (sub === 'get') {
      const path = positional[1];
      if (!path) return ok({ config: redact(cfg.readConfig()) }, {}, (d) => JSON.stringify(d.config, null, 2));
      const v = cfg.getConfigValue(path);
      return ok({ path, value: /apikey/i.test(path) ? cfg.maskKey(String(v ?? '')) : v }, {}, (d) => String(d.value ?? ''));
    }
    throw usage('gcv-kie config <get|set|path>');
  },

  // ── Setup ──────────────────────────────────────────────────────────────────

  async init(flags) {
    const steps = [];
    const interactive = process.stdin.isTTY && !flags.yes;

    let { key, source } = cfg.resolveApiKey(flags['api-key']);
    if (!key && interactive) {
      key = (await prompt(`kie.ai API key (get one at https://kie.ai/api-key): `)).trim();
      if (key) {
        cfg.setConfigValue(`providers.${cfg.SERVICE}.apiKey`, key);
        source = `config:${cfg.CONFIG_PATH}`;
      }
    }
    steps.push({ step: 'key', ok: !!key, detail: key ? source : 'not set' });

    if (!key) {
      return ok({ done: false, steps, next: `gcv-kie auth set <key>` }, {}, () =>
        `${color.red('✗')} no key.\n  Get one at https://kie.ai/api-key and run:\n  ${color.cyan('gcv-kie auth set sk-...')}`,
      );
    }

    let balance = null;
    try {
      balance = await api.getCredits(key, 20_000);
      steps.push({ step: 'connection', ok: true, detail: `balance ${balance} credits` });
    } catch (e) {
      steps.push({ step: 'connection', ok: false, detail: e.message });
      return ok({ done: false, steps }, {}, () => `${color.red('✗')} key rejected: ${steps.at(-1).detail}`);
    }

    const cat = catalog.load();
    let sync = null;
    if (cat.seeded || cat.isStale || flags.force) {
      event('syncing', { reason: cat.seeded ? 'catalog is empty' : 'catalog is stale' });
      sync = await catalog.refresh({ timeoutMs: (num(flags.timeout) ?? 120) * 1000 });
      if (sync.degraded) {
        steps.push({ step: 'catalog', ok: false, detail: `source failure, previous catalog kept (${sync.previousCount} models) — retry gcv-kie sync later` });
      } else {
        steps.push({ step: 'catalog', ok: true, detail: `${sync.stats.withPrice} models with a price out of ${sync.stats.models}` });
        if (sync.rateApplied) steps.push({ step: 'rate', ok: true, detail: `1 credit = ${sync.rateApplied} (derived from the price list)` });
      }
    } else {
      steps.push({ step: 'catalog', ok: true, detail: `${cat.models.length} models, fresh` });
    }

    return ok({ done: true, steps, balance, sync: sync?.stats ?? null }, {}, (d) =>
      d.steps.map((s) => `${s.ok ? color.green('✓') : color.red('✗')} ${s.step.padEnd(10)} ${color.dim(s.detail)}`).join('\n') +
      `\n\n${color.green('Done.')} Next: ${color.cyan('gcv-kie pick image')} or ${color.cyan('gcv-kie models --type image --sort price')}`,
    );
  },

  async auth(flags, positional) {
    const sub = positional[0] || 'show';

    if (sub === 'set') {
      const value = positional[1] || flags['api-key'];
      if (!value) throw usage('gcv-kie auth set <key>');
      cfg.setConfigValue(`providers.${cfg.SERVICE}.apiKey`, value);
      return ok({ stored: cfg.CONFIG_PATH, masked: cfg.maskKey(value) }, {}, (d) =>
        `${color.green('✓')} key written to ${d.stored} ${color.dim(`(${d.masked})`)}\n  Verify: ${color.cyan('gcv-kie auth test')}`,
      );
    }

    if (sub === 'clear') {
      cfg.setConfigValue(`providers.${cfg.SERVICE}.apiKey`, undefined);
      return ok({ cleared: true }, {}, () =>
        `${color.green('✓')} key removed from the config.\n  ${color.dim('Environment variables and .env are untouched — check: gcv-kie auth show')}`,
      );
    }

    if (sub === 'test') {
      const { key, source } = cfg.requireApiKey(flags['api-key']);
      const credits = await api.getCredits(key, 20_000);
      return ok({ valid: true, source, credits, usd: cfg.creditsToUsd(credits) }, {}, (d) =>
        `${color.green('✓')} key works ${color.dim(`(${d.source})`)}\n  balance ${color.bold(String(d.credits))} credits${d.usd != null ? color.dim(` ≈ ${d.usd}`) : ''}`,
      );
    }

    const r = cfg.resolveApiKey(flags['api-key']);
    return ok({ found: !!r.key, source: r.source, masked: cfg.maskKey(r.key) }, {}, (d) =>
      d.found
        ? `${color.green('✓')} key found\n  source: ${color.bold(d.source)}\n  value:  ${color.dim(d.masked)}\n\n${color.dim('Lookup order: --api-key → project .env → environment → ~/.gcv/config.json → MCP')}`
        : `${color.red('✗')} key not found.\n  ${color.cyan('gcv-kie auth set sk-...')}  or  ${color.cyan('KIE_API_KEY=sk-... in .env')}`,
    );
  },

  // ── Catalog ────────────────────────────────────────────────────────────────

  async sync(flags) {
    const r = await catalog.refresh({
      timeoutMs: (num(flags.timeout) ?? 120) * 1000,
      force: !!flags.force,
      onProgress: (p) => {
        if (p.stage === 'pricing') event('sync', { stage: 'price list', page: p.page, of: p.pages, rows: p.rows });
        if (p.stage === 'specs' && p.done % 20 === 0) event('sync', { stage: 'model schemas', done: p.done, of: p.total, reused: p.reused });
      },
    });
    return ok(r, {}, (d) => {
      if (d.degraded) {
        return (
          `${color.yellow('!')} ${d.hint}\n\n` +
          color.dim(`There were ${d.previousCount} models, this run yielded ${d.count} — that looks like an outage, not a real change in the kie.ai catalog.`)
        );
      }
      const s = d.stats;
      return (
        `${color.green('✓')} catalog refreshed\n` +
        `  ${String(s.models).padStart(4)} models parsed from the docs\n` +
        `  ${String(s.withPrice).padStart(4)} with a price from the price list ${color.dim('(prices are always refreshed in full)')}\n` +
        `  ${String(s.specsFetched).padStart(4)} schemas fetched anew, ${s.specsReused} reused from cache ${color.dim('(TTL 30d)')}\n` +
        `  ${String(s.withoutPrice).padStart(4)} ${color.yellow('without a price')} — no estimate can be built for those\n` +
        `  ${String(s.withRefField ?? 0).padStart(4)} accept reference images ${color.dim('(--ref goes into the field each model names)')}\n` +
        `  ${String(s.withVideoInput ?? 0).padStart(4)} accept a video on the input ${color.dim('(--video; limits.inputFiles names the field)')}\n` +
        `  ${String(s.withAudioInput ?? 0).padStart(4)} accept an audio track ${color.dim('(--audio; lip-sync and avatar models)')}\n` +
        `  ${String(s.withExtraImageInput ?? 0).padStart(4)} take a second image ${color.dim('(closing frame, mask, character reference — --file <field>=<path>)')}\n` +
        `  ${String(s.pricedBySlug).padStart(4)} price rows carried an exact slug ${color.dim('(matched without guessing)')}\n` +
        `  ${String(s.unmatchedPrices).padStart(4)} price rows not matched to any model\n` +
        (s.unmatchedNamed
          ? `  ${String(s.unmatchedNamed).padStart(4)} of those name a model kie.ai publishes no docs page for\n`
          : '') +
        (d.manual ? `  ${String(d.manual).padStart(4)} entered by hand, kept as they were ${color.dim('(catalog unset removes one)')}\n` : '') +
        (d.retired?.length
          ? `  ${String(d.retired.length).padStart(4)} added earlier by catalog add, now covered by sync ${color.dim('— dropped')}\n`
          : '') +
        (d.rateApplied ? `\n  rate: 1 credit = ${d.rateApplied} ${color.dim(`(derived from ${d.rate.samples} rows, ${Math.round(d.rate.confidence * 100)}% agreement)`)}\n` : '') +
        (d.imageInputMissing?.length
          ? `\n${color.yellow('!')} ${d.imageInputMissing.length} model(s) are listed as taking an image on the input, ` +
            `but their published schema has no field for one:\n` +
            d.imageInputMissing.map((id) => `    ${id}`).join('\n') +
            `\n  ${color.dim('--ref will be refused for those (code 11) instead of being sent nowhere. ' +
              'If kie.ai documents them on another page: gcv-kie catalog add ' + d.imageInputMissing[0])}\n`
          : '') +
        (d.shadowed?.length
          ? `\n${color.yellow('!')} kie.ai now publishes ${d.shadowed.length} of your hand-entered models, ` +
            `and your values still win:\n` +
            d.shadowed.map((id) => `    ${id}`).join('\n') +
            `\n  ${color.dim('Drop the manual entry to use the live price: gcv-kie catalog unset ' + d.shadowed[0])}\n`
          : '') +
        (d.unmatchedNamed?.length
          ? `\n${color.dim('Named but undocumented — add one deliberately with catalog add:')}\n` +
            d.unmatchedNamed.slice(0, 10).map((s) => `    ${s}`).join('\n') +
            (d.unmatchedNamed.length > 10 ? `\n    ${color.dim(`… and ${d.unmatchedNamed.length - 10} more, full list in --json`)}` : '') +
            '\n'
          : '') +
        `\n${color.dim('Nothing unmatched is invented — see the unmatched/failed fields in --json')}`
      );
    });
  },

  async models(flags) {
    const r = catalog.list({ type: flags.type, mode: flags.mode, query: flags.search ?? flags.query, includeDisabled: !!flags.all });
    const limit = num(flags.limit, 'limit') ?? 40;
    let models = r.models;
    if (flags.sort === 'price') {
      models = [...models].sort((a, b) => (a.price.credits ?? Infinity) - (b.price.credits ?? Infinity));
    } else if (flags.sort === 'name') {
      models = [...models].sort((a, b) => a.id.localeCompare(b.id));
    }
    const shown = models.slice(0, limit);

    return ok({ models: shown, total: models.length, hiddenDisabled: r.hiddenDisabled, staleness: r.staleness }, {}, (d) => {
      const head = staleHeader(d.staleness);
      const body = table(shown, [
        { title: 'MODEL', get: (m) => (m.disabled ? color.dim(`${m.id} (off)`) : m.id) },
        { title: 'TYPE', get: (m) => m.type ?? '—' },
        { title: 'PRICE', get: (m) => priceCell(m.price) },
        { title: 'USD', get: (m) => usdCell(m.price) },
        { title: 'REFS', get: (m) => refsCell(m.limits) },
      ]);
      const tail = d.total > shown.length ? color.dim(`\n\nShowing ${shown.length} of ${d.total}. More: --limit ${d.total}`) : '';
      // A switched-off model must never read as "gone from kie.ai".
      const off = d.hiddenDisabled
        ? color.dim(`\n${tail ? '' : '\n'}${d.hiddenDisabled} model(s) switched off and hidden. Show them: --all`)
        : '';
      return head + body + tail + off;
    });
  },

  async prices(flags, positional) {
    const id = positional[0] || flags.model;

    if (id) {
      const { model, staleness } = catalog.show(id);
      return ok({ model, staleness }, {}, (d) => {
        const p = d.model.price;
        const vars = d.model.priceVariants ?? [];
        const lines = [
          `${color.bold(d.model.id)}  ${color.dim(d.model.type ?? '')}`,
          '',
          `Generation price: ${color.bold(priceCell(p))} ${p.unit ?? ''}  ${usdCell(p)}`,
        ];
        if (p.inputSurcharge) {
          lines.push(color.yellow(`Input image surcharge: ${p.inputSurcharge.credits} ${p.inputSurcharge.unit ?? ''}`));
        }
        if (vars.length > 1) {
          lines.push('', color.bold('VARIANTS'));
          lines.push(table(vars, [
            { title: 'VARIANT', get: (v) => v.variant ?? '(main)' },
            { title: 'KIND', get: (v) => (v.kind === 'input' ? 'input' : v.kind === 'auxiliary' ? 'aux operation' : 'generation') },
            { title: 'CREDITS', get: (v) => v.credits },
            { title: 'UNIT', get: (v) => v.unit ?? v.unitRaw ?? '—' },
            { title: 'USD', get: (v) => (v.usd != null ? `$${v.usd}` : '—') },
          ]));
        }
        return lines.join('\n');
      });
    }

    const r = catalog.list({ type: flags.type, includeDisabled: !!flags.all });
    const priced = r.models.filter((m) => m.price.credits != null).sort((a, b) => a.price.credits - b.price.credits);
    const shown = priced.slice(0, num(flags.limit, 'limit') ?? 30);
    return ok({ models: shown, total: priced.length, staleness: r.staleness }, {}, (d) =>
      staleHeader(d.staleness) +
      table(shown, [
        { title: 'MODEL', get: (m) => m.id },
        { title: 'TYPE', get: (m) => m.type ?? '—' },
        { title: 'PRICE', get: (m) => priceCell(m.price) },
        { title: 'UNIT', get: (m) => m.price.unit ?? '—' },
        { title: 'USD', get: (m) => usdCell(m.price) },
      ]),
    );
  },

  async schema(flags, positional) {
    const id = positional[0] || flags.model;
    if (!id) throw usage('gcv-kie schema <model>');
    const { model } = catalog.show(id);
    if (flags.raw) return ok({ inputSchema: model.inputSchema }, {}, (d) => JSON.stringify(d.inputSchema, null, 2));

    const props = Object.entries(model.inputSchema ?? {});
    return ok({ model: model.id, required: model.required, inputSchema: model.inputSchema, limits: model.limits }, {}, () => {
      if (!props.length) return color.yellow(`The schema for ${model.id} was not parsed. Open ${model.source ?? 'the documentation'}`);
      const req = new Set(model.required ?? []);
      return (
        `${color.bold(model.id)}\n${color.dim(model.source ?? '')}\n\n` +
        table(props.map(([name, def]) => ({ name, def })), [
          { title: 'FIELD', get: (x) => (req.has(x.name) ? `${x.name}*` : x.name) },
          { title: 'TYPE', get: (x) => x.def.type ?? '—' },
          { title: 'DEFAULT', get: (x) => (x.def.default !== undefined ? JSON.stringify(x.def.default) : '—') },
          { title: 'ALLOWED', get: (x) => (x.def.enum ? x.def.enum.slice(0, 6).join(', ') + (x.def.enum.length > 6 ? '…' : '') : x.def.maxLength ? `up to ${x.def.maxLength} chars` : '—') },
        ]) +
        `\n\n${color.dim('* — required. Passed via --input \'{"field":"value"}\'')}`
      );
    });
  },

  async pick(flags, positional) {
    const type = positional[0] || flags.type;
    if (!type) throw usage('gcv-kie pick <image|video|audio> [--quality draft|good|best] [--budget N]');

    const quality = flags.quality ?? 'good';
    const budget = num(flags.budget, 'budget') ?? null;
    const refs = num(flags.refs, 'refs') ?? 0;

    const { isUtility } = await import('../src/registry.mjs');
    const GEN_MODES = {
      image: ['text-to-image', 'image-to-image'],
      video: ['text-to-video', 'image-to-video'],
      audio: ['text-to-music'],
    }[type] ?? [];

    let pool = catalog.list({ type }).models.filter((m) => m.price.credits != null);
    // Upscale and background removal are not generation: they stay out of picks.
    pool = pool.filter((m) => !isUtility(m.id));
    if (GEN_MODES.length) pool = pool.filter((m) => !m.modes?.length || m.modes.some((x) => GEN_MODES.includes(x)));
    // A model qualifies when it HAS a reference field and its declared ceiling
    // is not lower than asked. An undeclared ceiling (maxRefs null with a field)
    // is not a zero: dropping those models is how 15 of them went missing.
    if (refs > 0) pool = pool.filter((m) => m.limits.refField && (m.limits.maxRefs == null || m.limits.maxRefs >= refs));
    if (budget != null) pool = pool.filter((m) => (m.price.creditsMax ?? m.price.credits) <= budget);

    if (!pool.length) {
      return ok({ candidates: [], reason: 'no models match the criteria' }, {}, () =>
        color.yellow(`Nothing matched (${type}, quality ${quality}${budget ? `, budget ${budget}` : ''}${refs ? `, ${refs} references` : ''}).\n`) +
        color.dim('Relax the criteria or refresh the catalog: gcv-kie sync'),
      );
    }

    const sorted = [...pool].sort((a, b) => a.price.credits - b.price.credits);
    const pickBy = { draft: () => sorted.slice(0, 3), best: () => sorted.slice(-3).reverse(),
      good: () => sorted.slice(Math.max(0, Math.floor(sorted.length / 2) - 1), Math.floor(sorted.length / 2) + 2) }[quality];
    if (!pickBy) throw usage(`--quality must be draft, good or best, got "${quality}"`);

    const candidates = pickBy().map((m) => ({
      id: m.id, type: m.type, price: m.price, limits: m.limits,
      why: quality === 'draft' ? 'lowest price in the category'
        : quality === 'best' ? 'top price segment of the category'
        : 'mid-range by price',
    }));

    return ok({ quality, budget, refs, candidates, poolSize: pool.length }, {}, (d) =>
      `${color.dim(`category ${type}, quality ${d.quality}, ${d.poolSize} candidates in the pool`)}\n\n` +
      table(d.candidates, [
        { title: 'MODEL', get: (m) => m.id },
        { title: 'PRICE', get: (m) => priceCell(m.price) },
        { title: 'USD', get: (m) => usdCell(m.price) },
        { title: 'REFS', get: (m) => refsCell(m.limits) },
        { title: 'WHY', get: (m) => m.why },
      ]) +
      `\n\n${color.dim('Chosen by price and limits from the catalog. Estimate: gcv-kie estimate --model <id> --count N')}`,
    );
  },

  // ── Money ──────────────────────────────────────────────────────────────────

  async jobs(flags) {
    const r = ledger.read({ runId: flags['run-id'], limit: num(flags.limit, 'limit') ?? 20 });
    let entries = r.entries.filter((e) => e.state && e.state !== 'submitted');
    if (flags.failed) entries = entries.filter((e) => e.state === 'fail');
    return ok({ jobs: entries, totals: r.totals }, {}, (d) =>
      table(d.jobs, [
        { title: 'TIME', get: (e) => e.ts.slice(5, 16).replace('T', ' ') },
        { title: 'MODEL', get: (e) => e.model ?? '—' },
        { title: 'TASK', get: (e) => (e.taskId ?? '—').slice(0, 18) },
        { title: 'RESULT', get: (e) => (e.state === 'fail' ? color.red('failed') : 'done') },
        { title: 'CREDITS', get: (e) => e.creditsConsumed ?? '—' },
      ]) + `\n\n${color.dim(`${d.totals.tasks} tasks, ${d.totals.credits} credits, ${d.totals.failed} failed`)}`,
    );
  },

  async spend(flags) {
    const r = ledger.read({ since: flags.since, runId: flags['run-id'], limit: num(flags.limit, 'limit') ?? 1000 });

    if (flags['by-model']) {
      const byModel = new Map();
      for (const e of r.entries) {
        if (e.creditsConsumed == null) continue;
        const cur = byModel.get(e.model) ?? { model: e.model, tasks: 0, credits: 0, failed: 0 };
        cur.tasks += 1;
        cur.credits += e.creditsConsumed;
        if (e.state === 'fail') cur.failed += 1;
        byModel.set(e.model, cur);
      }
      const rows = [...byModel.values()].sort((a, b) => b.credits - a.credits);
      return ok({ byModel: rows, totals: r.totals }, {}, (d) =>
        table(d.byModel, [
          { title: 'MODEL', get: (m) => m.model ?? '—' },
          { title: 'TASKS', get: (m) => m.tasks },
          { title: 'CREDITS', get: (m) => m.credits },
          { title: 'USD', get: (m) => { const u = cfg.creditsToUsd(m.credits); return u != null ? `${u}` : '—'; } },
          { title: 'FAILED', get: (m) => (m.failed ? color.red(String(m.failed)) : '0') },
        ]) + `\n\n${color.bold('Grand total:')} ${d.totals.credits} credits${d.totals.usd ? ` ≈ ${d.totals.usd}` : ''}`,
      );
    }

    return ok(r, {}, (d) =>
      table(d.entries.slice(-30), [
        { title: 'TIME', get: (e) => e.ts.slice(0, 16).replace('T', ' ') },
        { title: 'MODEL', get: (e) => e.model ?? '—' },
        { title: 'STATE', get: (e) => e.state ?? '—' },
        { title: 'CREDITS', get: (e) => e.creditsConsumed ?? '—' },
      ]) + `\n\n${color.bold('Total:')} ${d.totals.tasks} tasks, ${d.totals.credits} credits${d.totals.usd ? ` ≈ ${d.totals.usd}` : ''}, ${d.totals.failed} failed`,
    );
  },

  async version() {
    return ok({ version: VERSION, contract: cfg.CONTRACT, provider: cfg.SERVICE }, {}, (d) => d.version);
  },

  async help(flags, positional) {
    const topic = positional[0];
    if (topic) {
      const name = ALIASES[topic] ?? topic;
      const text = renderCommand(name, color);
      if (!text) {
        process.stderr.write(`No help for "${topic}". Command list: gcv-kie help\n`);
        return EXIT.USAGE;
      }
      process.stdout.write(text + '\n');
      return EXIT.OK;
    }
    process.stdout.write(renderOverview(VERSION, color) + '\n');
    return EXIT.OK;
  },
};

// ── rendering helpers ────────────────────────────────────────────────────────

/** "7–14" for a range, "4" for an exact price, "?" when there is none. */
function priceCell(p) {
  if (!p || p.credits == null) return '?';
  return p.basis === 'range' && p.creditsMax !== p.credits ? `${p.credits}–${p.creditsMax}` : String(p.credits);
}

function usdCell(p) {
  if (!p || p.usd == null) return '?';
  return p.basis === 'range' && p.usdMax !== p.usd ? `$${p.usd}–$${p.usdMax}` : `$${p.usd}`;
}

/**
 * References column. Three different answers, and the table used to print the
 * same "—" for two of them: "takes none", "takes them, limit undeclared" (1+)
 * and an exact ceiling.
 */
function refsCell(limits) {
  if (!limits?.refField) return '—';
  return limits.maxRefs == null ? '1+' : String(limits.maxRefs);
}

function staleHeader(s) {
  if (s.seeded) return color.yellow('Catalog is empty. Run: gcv-kie sync\n\n');
  if (s.isStale) return color.yellow(`Catalog is stale (${s.fetchedAt ?? 'never'}). Refresh: gcv-kie sync\n\n`);
  return '';
}

/** Single-line input. Used only by init, and only when a TTY is present. */
function prompt(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (d) => resolve(String(d)));
  });
}

function redact(obj) {
  const clone = structuredClone(obj);
  for (const p of Object.values(clone.providers || {})) if (p?.apiKey) p.apiKey = cfg.maskKey(p.apiKey);
  return clone;
}



// ── entry point ──────────────────────────────────────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    initOutput({ command: 'parse', json: argv.includes('--json') });
    return fail(e);
  }
  const { flags, positional } = parsed;

  let name = positional.shift() || (flags.version ? 'version' : 'help');
  if (flags.help) name = 'help';

  initOutput({
    json: !!flags.json,
    quiet: !!flags.quiet,
    verbose: !!flags.verbose,
    color: !flags['no-color'] && process.stdout.isTTY !== false,
    command: name,
  });

  name = ALIASES[name] ?? name;

  const cmd = commands[name];
  if (!cmd) {
    return fail(usage(`Unknown command "${name}". Available: ${Object.keys(commands).join(', ')}`));
  }

  try {
    return await cmd(flags, positional);
  } catch (e) {
    return fail(e);
  }
}

process.on('SIGINT', () => process.exit(EXIT.INTERRUPTED));

main()
  .then((code) => process.exit(code ?? EXIT.OK))
  .catch((e) => {
    process.stderr.write(`Uncaught error: ${e?.stack || e}\n`);
    process.exit(EXIT.INTERNAL);
  });
