/**
 * Error taxonomy per CLI-CONTRACT v1 §5.
 * Every error carries its own exit code — the orchestrator decides by that code.
 */

export const EXIT = {
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  AUTH: 3,
  INSUFFICIENT_FUNDS: 4,
  PROVIDER_ERROR: 5,
  TIMEOUT: 6,
  JOB_FAILED: 7,
  NETWORK: 8,
  NOT_SUPPORTED: 9,
  BUDGET_EXCEEDED: 10,
  VALIDATION: 11,
  INTERRUPTED: 130,
};

export class GcvError extends Error {
  /**
   * @param {keyof typeof EXIT} code
   * @param {string} message
   * @param {{providerCode?: string|number, retryable?: boolean, details?: object}} [opts]
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'GcvError';
    this.code = code;
    this.exitCode = EXIT[code] ?? EXIT.INTERNAL;
    this.providerCode = opts.providerCode != null ? String(opts.providerCode) : null;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details ?? null;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      providerCode: this.providerCode,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export const usage = (m) => new GcvError('USAGE', m);
export const auth = (m) => new GcvError('AUTH', m);
export const validation = (m, details) => new GcvError('VALIDATION', m, { details });
export const notSupported = (m) => new GcvError('NOT_SUPPORTED', m);
export const budget = (m, details) => new GcvError('BUDGET_EXCEEDED', m, { details });

/**
 * kie.ai has no endpoint that lists the models an account may use: the price
 * list is public and identical for everyone, so a per-key restriction is
 * invisible until the task is created. That makes 401/403/404 on createTask
 * genuinely ambiguous — a dead key and a live key without access to this one
 * model look the same from here.
 *
 * Guessing between the two would be wrong in half the cases, so the message
 * states both and names the one command that tells them apart: `auth test` hits
 * the balance endpoint, which needs no model at all. If it passes, the key is
 * fine and the model is the problem.
 */
const accessHint = (model) =>
  `\n  Either the key is invalid, or it has no access to "${model}" — kie.ai does not say which,` +
  `\n  and publishes no per-account model list. Check the key alone: gcv-kie auth test` +
  `\n  If that passes, the key works and the model is not available to it.`;

/**
 * Turns a kie.ai HTTP response into a contract error.
 * kie returns {code, msg} in the body even on HTTP 200 — both levels are checked.
 *
 * @param {{model?: string}} [opts] the model the call was about, when it was
 * about one. Only affects wording, never the exit code: orchestrators built on
 * CLI-CONTRACT v1 branch on those codes.
 */
export function fromHttp(status, body, context = '', { model } = {}) {
  const msg = body?.msg || body?.message || body?.error || `HTTP ${status}`;
  const providerCode = body?.code ?? status;
  const where = context ? ` (${context})` : '';

  if (status === 404 || providerCode === 404) {
    return new GcvError(
      'PROVIDER_ERROR',
      model
        ? `kie.ai does not serve "${model}" on this account: ${msg}${where}${accessHint(model)}`
        : `kie.ai has no such endpoint: ${msg}${where}`,
      { providerCode, details: model ? { model } : null },
    );
  }
  if (status === 401 || status === 403 || providerCode === 401 || providerCode === 403) {
    return new GcvError(
      'AUTH',
      model
        ? `kie.ai refused the request for "${model}": ${msg}${where}${accessHint(model)}`
        : `kie.ai rejected the API key: ${msg}${where}`,
      { providerCode, details: model ? { model } : null },
    );
  }
  if (status === 402 || providerCode === 402 || /insufficient|credit|balance/i.test(msg)) {
    return new GcvError('INSUFFICIENT_FUNDS', `Not enough credits: ${msg}${where}`, { providerCode });
  }
  if (status === 429 || providerCode === 429) {
    return new GcvError('PROVIDER_ERROR', `kie.ai rate limit: ${msg}${where}`, {
      providerCode,
      retryable: true,
    });
  }
  if (status === 422 || providerCode === 422 || status === 400 || providerCode === 400) {
    return new GcvError('VALIDATION', `kie.ai rejected the parameters: ${msg}${where}`, { providerCode });
  }
  if (status >= 500) {
    return new GcvError('PROVIDER_ERROR', `kie.ai server-side failure: ${msg}${where}`, {
      providerCode,
      retryable: true,
    });
  }
  return new GcvError('PROVIDER_ERROR', `${msg}${where}`, { providerCode });
}

/** Node network failures — kept distinct from API errors. */
export function fromNetwork(err) {
  const code = err?.cause?.code || err?.code || '';
  if (code === 'ETIMEDOUT' || err.name === 'TimeoutError' || err.name === 'AbortError') {
    return new GcvError('TIMEOUT', `Timed out connecting to kie.ai: ${err.message}`, { retryable: true });
  }
  return new GcvError('NETWORK', `Network unavailable: ${err.message}${code ? ` [${code}]` : ''}`, {
    retryable: true,
  });
}
