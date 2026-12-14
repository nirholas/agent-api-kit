// @nirholas/agent-api-kit: define tools once; get an MCP server (stdio and
// Streamable HTTP), a REST API with OpenAPI, API keys, rate limits and x402
// pay-per-call, deployable as one Cloudflare Worker.

export { createMcp, McpError, ToolError, toCallResult, errorResult, SUPPORTED_VERSIONS, LATEST_VERSION } from './protocol.js';
export { createWorker, API_PATHS } from './worker.js';
export { validate, withDefaults } from './validate.js';
export { createKey, listKeys, revokeKey, rotateKey, revokeOwnKey, lookupKey, sha256hex, randomKey } from './auth.js';
export { signV4, resolveCustomer, handleAwsEvent, handleAwsMarketplace, awsMarketplaceEnabled } from './aws-marketplace.js';
export { termsFor, priceOf, payToFromEnv } from './payments.js';
export { openapi, serverCard, llmsTxt, x402Discovery } from './docs.js';

/** Identity helper that documents the shape of a server definition. */
export function defineServer(def) {
	for (const k of ['name', 'version']) if (!def[k]) throw new Error(`defineServer: ${k} is required`);
	const seen = new Set();
	for (const t of def.tools || []) {
		if (!/^[A-Za-z0-9_.-]{1,64}$/.test(t.name)) throw new Error(`defineServer: bad tool name ${t.name}`);
		if (seen.has(t.name)) throw new Error(`defineServer: duplicate tool ${t.name}`);
		if (typeof t.handler !== 'function') throw new Error(`defineServer: tool ${t.name} has no handler`);
		seen.add(t.name);
	}
	return def;
}

/** Shorthand for a tool definition. */
export const tool = (t) => t;
