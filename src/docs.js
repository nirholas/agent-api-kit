// Discovery documents generated from a server definition: OpenAPI 3.1,
// llms.txt, an MCP server card, x402 discovery and a landing page.

import { chargeFor, payToFromEnv, toolUrl } from './payments.js';
import { toAtomicAmount, toDollars } from './x402.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dollars = (p) => (p ? `$${toDollars(toAtomicAmount(p))}` : 'free');
const firstLine = (s) => String(s || '').split('\n')[0];
/** What a tool costs here: null when free, { price, overage } otherwise. Nothing is charged without a receiving address. */
const chargeHere = (t, def, env) => (Object.keys(payToFromEnv(env)).length ? chargeFor(t, def, env) : null);
const priceLabel = (c) => (!c ? 'free' : c.overage ? `free tier, then ${dollars(c.price)}` : dollars(c.price));

function exampleArgs(schema) {
	const out = {};
	for (const [k, s] of Object.entries(schema?.properties || {})) {
		if (!(schema.required || []).includes(k)) continue;
		if ('default' in s) out[k] = s.default;
		else if (s.examples?.length) out[k] = s.examples[0];
		else if (s.enum) out[k] = s.enum[0];
		else if (s.type === 'integer' || s.type === 'number') out[k] = s.minimum ?? 1;
		else if (s.type === 'boolean') out[k] = true;
		else if (s.type === 'array') out[k] = [];
		else out[k] = '...';
	}
	return out;
}

export function openapi(def, env, origin) {
	const paths = {};
	for (const t of def.tools || []) {
		const c = chargeHere(t, def, env);
		const responses = {
			200: {
				description: 'Tool result',
				content: { 'application/json': { schema: t.outputSchema || { type: 'object' } } },
			},
			400: { description: 'Invalid arguments' },
			401: { description: 'Invalid or revoked API key' },
			422: { description: 'The tool ran and reported an error' },
			429: { description: 'Rate limit exceeded' },
		};
		if (c) {
			responses[402] = {
				description: `Payment required (${dollars(c.price)} USDC via x402${c.overage ? ', once the free tier is used up' : ''}). Body is x402 v1 PaymentRequired; the PAYMENT-REQUIRED header carries v2.`,
				headers: { 'PAYMENT-REQUIRED': { schema: { type: 'string' }, description: 'base64 x402 v2 PaymentRequired' } },
			};
		}
		paths[`/v1/tools/${t.name}`] = {
			post: {
				operationId: t.name,
				summary: t.title || t.name,
				description: t.description,
				tags: ['tools'],
				requestBody: { required: false, content: { 'application/json': { schema: t.inputSchema || { type: 'object' }, example: exampleArgs(t.inputSchema) } } },
				responses,
				security: [{}, { bearer: [] }, { apiKey: [] }],
				...(c
					? {
							'x-x402': { price: dollars(c.price), asset: 'USDC', networks: Object.keys(payToFromEnv(env)), ...(c.overage ? { afterFreeTier: true } : {}) },
							'x-payment-info': { price: dollars(c.price), protocol: 'x402' },
						}
					: {}),
				...(t.annotations?.readOnlyHint ? { 'x-read-only': true } : {}),
			},
		};
	}
	return {
		openapi: '3.1.0',
		info: {
			title: def.title || def.name,
			version: def.version,
			description: `${def.description || ''}\n\nEvery operation is also an MCP tool at ${origin}/mcp (Streamable HTTP). Auth: free rate-limited tier, API key (Authorization: Bearer aak_...), or x402 pay-per-call for priced tools.`.trim(),
			...(def.license ? { license: { name: def.license } } : {}),
			contact: { url: def.repository || def.homepage || origin },
		},
		servers: [{ url: origin }],
		paths,
		components: {
			securitySchemes: {
				bearer: { type: 'http', scheme: 'bearer', description: 'API key (aak_...)' },
				apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
			},
		},
		externalDocs: def.repository ? { url: def.repository } : undefined,
	};
}

export function serverCard(def, origin) {
	return {
		version: '1.0',
		protocolVersion: '2025-11-25',
		serverInfo: { name: def.name, title: def.title || def.name, version: def.version },
		description: def.description,
		...(def.homepage ? { websiteUrl: def.homepage } : {}),
		...(def.repository ? { repository: { url: def.repository, source: 'github' } } : {}),
		transport: { type: 'streamable-http', url: `${origin}/mcp` },
		remotes: [{ type: 'streamable-http', url: `${origin}/mcp` }],
		capabilities: { tools: { listChanged: false }, ...(def.resources?.length ? { resources: {} } : {}), ...(def.prompts?.length ? { prompts: {} } : {}) },
		authentication: { required: false, schemes: ['bearer', 'x402'] },
		tools: (def.tools || []).map((t) => ({ name: t.name, title: t.title, description: firstLine(t.description) })),
		...(def.npm ? { packages: [{ registryType: 'npm', identifier: def.npm, transport: { type: 'stdio' } }] } : {}),
	};
}

export function x402Discovery(def, env, origin) {
	const priced = (def.tools || []).map((t) => ({ t, c: chargeHere(t, def, env) })).filter((x) => x.c);
	return {
		version: 1,
		x402Version: [1, 2],
		facilitator: env.FACILITATOR_URL || 'https://facilitator.payai.network',
		payTo: payToFromEnv(env),
		resources: priced.map(({ t }) => toolUrl(origin, t)),
		items: priced.map(({ t, c }) => ({
			resource: toolUrl(origin, t),
			method: 'POST',
			tool: t.name,
			price: dollars(c.price),
			asset: 'USDC',
			...(c.overage ? { afterFreeTier: true } : {}),
			description: firstLine(t.description),
		})),
		mcp: `${origin}/mcp`,
	};
}

export function llmsTxt(def, env, origin) {
	const lines = [
		`# ${def.title || def.name}`,
		'',
		`> ${firstLine(def.description)}`,
		'',
		def.instructions ? `${def.instructions}\n` : '',
		'## Use it',
		'',
		`- MCP (Streamable HTTP): ${origin}/mcp`,
		def.npm ? `- MCP (stdio, local): \`npx -y ${def.npm}\`` : '',
		`- REST: \`POST ${origin}/v1/tools/<tool>\` with JSON arguments`,
		`- OpenAPI: ${origin}/openapi.json`,
		def.site ? `- API page: ${origin}/api` : '',
		`- MCP server card: ${origin}/.well-known/mcp/server-card.json`,
		def.repository ? `- Source: ${def.repository}` : '',
		'',
		'## Auth and payment',
		'',
		'- Free tier: rate-limited per IP, no signup.',
		'- API key: `Authorization: Bearer aak_...` (or `X-API-Key`) for higher limits.',
		'- x402: priced tools, and free tools once the free tier is used up, answer HTTP 402 with terms (USDC on Base or Solana). Pay and retry with `X-PAYMENT` (v1) or `PAYMENT-SIGNATURE` (v2). Over MCP, send the payload in `params._meta["x402/payment"]`.',
		'',
		'## Tools',
		'',
		...(def.tools || []).map((t) => `- \`${t.name}\` (${priceLabel(chargeHere(t, def, env))}): ${firstLine(t.description)}`),
		'',
	];
	return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}

/** Where the API's own llms.txt lives: /llms.txt, or /api/llms.txt when a site owns the root. */
export const llmsPath = (def) => (def.site ? '/api/llms.txt' : '/llms.txt');

export function landingJson(def, env, origin) {
	return {
		name: def.name,
		title: def.title,
		version: def.version,
		description: def.description,
		mcp: `${origin}/mcp`,
		openapi: `${origin}/openapi.json`,
		llms: `${origin}${llmsPath(def)}`,
		repository: def.repository,
		npm: def.npm,
		tools: (def.tools || []).map((t) => ({ name: t.name, price: priceLabel(chargeHere(t, def, env)), url: toolUrl(origin, t), description: firstLine(t.description) })),
	};
}

export function landingHtml(def, env, origin) {
	const tools = (def.tools || [])
		.map((t) => `<tr><td><code>${esc(t.name)}</code></td><td>${esc(priceLabel(chargeHere(t, def, env)))}</td><td>${esc(firstLine(t.description))}</td></tr>`)
		.join('');
	const first = (def.tools || [])[0];
	const curl = first ? `curl -s ${origin}/v1/tools/${first.name} \\\n  -H 'content-type: application/json' \\\n  -d '${JSON.stringify(exampleArgs(first.inputSchema))}'` : '';
	const mcpJson = JSON.stringify({ mcpServers: { [def.name]: { type: 'http', url: `${origin}/mcp` } } }, null, 2);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(def.title || def.name)} API and MCP server</title><meta name="description" content="${esc(firstLine(def.description))}">
<link rel="alternate" type="text/plain" href="${llmsPath(def)}" title="llms.txt"><link rel="service-desc" type="application/json" href="/openapi.json">
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:52rem;margin:2rem auto;padding:0 1rem;line-height:1.5}code,pre{font-family:ui-monospace,monospace;font-size:.9em}pre{background:#8881;padding:1rem;overflow:auto;border-radius:6px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #8884;padding:.4rem;text-align:left;vertical-align:top}</style></head>
<body><h1>${esc(def.title || def.name)}</h1><p>${esc(def.description)}</p>
<p><a href="/openapi.json">OpenAPI</a> · <a href="${llmsPath(def)}">llms.txt</a> · <a href="/.well-known/mcp/server-card.json">MCP server card</a> · <a href="/.well-known/x402">x402</a>${def.repository ? ` · <a href="${esc(def.repository)}">Source</a>` : ''}</p>
<h2>Connect an agent (MCP)</h2><pre>${esc(mcpJson)}</pre>${def.npm ? `<p>Or run it locally: <code>npx -y ${esc(def.npm)}</code></p>` : ''}
<h2>Call it over HTTP</h2><pre>${esc(curl)}</pre>
<h2>Tools</h2><table><thead><tr><th>Tool</th><th>Price</th><th>What it does</th></tr></thead><tbody>${tools}</tbody></table>
<h2>Auth and payment</h2><p>No signup: a free tier is rate-limited per IP. API keys (<code>Authorization: Bearer aak_…</code>) raise limits. Priced tools, and free tools once the free tier is used up, take x402 pay-per-call in USDC on Base or Solana: an unpaid call returns HTTP 402 with the terms.</p>
</body></html>`;
}
