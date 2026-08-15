/**
 * Output per CLI-CONTRACT v1 §4 and §6.
 * stdout — exactly one JSON envelope (with --json). stderr — progress and diagnostics.
 */

import { CONTRACT, SERVICE, VERSION } from './config.mjs';
import { EXIT, GcvError } from './errors.mjs';

let state = { json: false, quiet: false, verbose: false, color: true, command: '?', started: Date.now() };

export function initOutput({ json, quiet, verbose, color, command }) {
  state = { json: !!json, quiet: !!quiet, verbose: !!verbose, color: color !== false, command, started: Date.now() };
}

const C = {
  dim: (s) => (state.color ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s) => (state.color ? `\x1b[1m${s}\x1b[0m` : s),
  red: (s) => (state.color ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s) => (state.color ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (state.color ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s) => (state.color ? `\x1b[36m${s}\x1b[0m` : s),
};
export { C as color };

/** Progress event: NDJSON on stderr with --json, a human line otherwise. */
export function event(name, payload = {}) {
  if (state.quiet) return;
  if (state.json) {
    process.stderr.write(JSON.stringify({ event: name, ...payload }) + '\n');
    return;
  }
  const t = payload.taskId ? C.dim(` ${payload.taskId}`) : '';
  switch (name) {
    case 'submitted':
      process.stderr.write(`${C.cyan('→')} task created${t} ${C.dim(payload.model || '')}\n`);
      break;
    case 'progress':
      process.stderr.write(`${C.dim('·')} ${payload.state || ''} ${payload.progress ?? ''}%${t}\n`);
      break;
    case 'succeeded':
      process.stderr.write(
        `${C.green('✓')} done${t} ${C.dim(`${payload.creditsConsumed ?? '?'} credits`)}\n`,
      );
      break;
    case 'failed':
      process.stderr.write(`${C.red('✗')} ${payload.message || 'failed'}${t}\n`);
      break;
    case 'downloaded':
      for (const f of payload.files || []) process.stderr.write(`${C.green('↓')} ${f}\n`);
      break;
    case 'retry':
      process.stderr.write(`${C.yellow('↻')} retry ${payload.attempt}/${payload.max}: ${payload.reason}\n`);
      break;
    default:
      process.stderr.write(`${C.dim('·')} ${name} ${JSON.stringify(payload)}\n`);
  }
}

export function debug(msg) {
  if (state.verbose) process.stderr.write(`${C.dim(`[debug] ${msg}`)}\n`);
}

function meta(extra = {}) {
  return {
    durationMs: Date.now() - state.started,
    cliVersion: VERSION,
    ...extra,
  };
}

/** Successful completion. Prints the envelope and returns the exit code. */
export function ok(data, extraMeta = {}, humanRenderer = null) {
  if (state.json) {
    process.stdout.write(
      JSON.stringify(
        { ok: true, contract: CONTRACT, provider: SERVICE, command: state.command, data, meta: meta(extraMeta) },
        null,
        2,
      ) + '\n',
    );
  } else if (humanRenderer) {
    process.stdout.write(humanRenderer(data) + '\n');
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }
  return EXIT.OK;
}

/** Failed completion. Prints the envelope and returns the exit code. */
export function fail(err, extraMeta = {}) {
  const e =
    err instanceof GcvError
      ? err
      : new GcvError('INTERNAL', err?.message || String(err), { details: { stack: err?.stack } });

  if (state.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: false,
          contract: CONTRACT,
          provider: SERVICE,
          command: state.command,
          error: e.toJSON(),
          meta: meta(extraMeta),
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    process.stderr.write(`${C.red('Error')} [${e.code}] ${e.message}\n`);
    if (state.verbose && e.details?.stack) process.stderr.write(C.dim(e.details.stack) + '\n');
  }
  return e.exitCode;
}

/** Plain table for human-readable output. */
export function table(rows, columns) {
  if (!rows.length) return C.dim('(empty)');
  const widths = columns.map((c) =>
    Math.max(c.title.length, ...rows.map((r) => String(c.get(r) ?? '').length)),
  );
  const line = (cells) => cells.map((v, i) => String(v ?? '').padEnd(widths[i])).join('  ');
  const head = C.bold(line(columns.map((c) => c.title)));
  const sep = C.dim(widths.map((w) => '─'.repeat(w)).join('  '));
  return [head, sep, ...rows.map((r) => line(columns.map((c) => c.get(r))))].join('\n');
}
