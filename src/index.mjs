/**
 * Public entry point for embedding (desktop wrapper, tests, other scripts).
 * The CLI and the MCP server import these very modules — there is no second
 * implementation.
 */

export * as config from './config.mjs';
export * as api from './api.mjs';
export * as catalog from './catalog.mjs';
export * as generate from './generate.mjs';
export * as ledger from './ledger.mjs';
export { GcvError, EXIT } from './errors.mjs';
export { PROVIDER_META };

const PROVIDER_META = {
  id: 'kie',
  name: 'kie.ai',
  contract: '1',
  currency: 'credits',
  docs: 'https://docs.kie.ai/',
  market: 'https://kie.ai/market',
  pricing: 'https://kie.ai/pricing',
  apiKeyUrl: 'https://kie.ai/api-key',
  billing: 'charged at createTask; actual cost in the creditsConsumed field',
  supports: { cancel: false, webhook: true, upload: true, seed: 'model-dependent' },
};
