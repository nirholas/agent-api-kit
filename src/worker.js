// Cloudflare Worker for a server definition: MCP over Streamable HTTP at /mcp,
// one REST endpoint per tool at /v1/tools/<name>, discovery documents, and
// key administration. Access to each tool call is decided by `decide()`:
//
//   API key   → allowed (KEY_LIMITER per key)
//   payment   → priced tools: verify, run, settle (only if the tool succeeded)
//   neither   → free tools: FREE_LIMITER per IP
//               priced tools: TRIAL_LIMITER per IP, then HTTP 402 with terms
//
// Bindings (all optional; missing ones switch the feature off):
//   API_KEYS (KV), FREE_LIMITER / TRIAL_LIMITER / KEY_LIMITER (ratelimit),
//   ADMIN_TOKEN (secret or Secrets Store), PAYTO_BASE, PAYTO_SOLANA,
//   FACILITATOR_URL, PRICES (JSON), FREE_TIER ("off" disables trial calls on priced tools),
//   X402_TESTNET ("true" → Base Sepolia / Solana devnet),
//   AWS_MP_* (AWS Marketplace fulfillment at /aws/register and /aws/events; see aws-marketplace.js).
//
// Key holders can rotate (POST /v1/keys/rotate) or revoke (POST /v1/keys/revoke) their own key.

import { createMcp, errorResult, toCallResult, PARSE_ERROR } from './protocol.js';
import { validate, withDefaults } from './validate.js';
import { presentedKey, lookupKey, underLimit, clientIp, adminToken, safeEqual, createKey, listKeys, revokeKey, rotateKey, revokeOwnKey, sha256hex, KEY_PREFIX } from './auth.js';
import { handleAwsMarketplace, rebindLicense } from './aws-marketplace.js';
import { termsFor, readPayment, verifyPayment, settlePayment, chargeFor, payToFromEnv } from './payments.js';
import { encodeHeader } from './x402.js';
import { openapi, serverCard, x402Discovery, llmsTxt, landingHtml, landingJson } from './docs.js';

function landing(def, env, origin, request, url) {
	const accept = request.headers.get('accept') || '';
	if (url.searchParams.get('format') === 'json' || (accept.includes('application/json') && !accept.includes('text/html'))) return json(landingJson(def, env, origin));
	if (accept.includes('text/markdown')) return text(llmsTxt(def, env, origin), 'text/markdown');
	return text(landingHtml(def, env, origin), 'text/html');
}

const CORS = {
	'access-control-allow-origin': '*',
	'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
	'access-control-allow-headers': 'authorization, content-type, x-api-key, x-payment, payment-signature, mcp-protocol-version, mcp-session-id, accept',
	'access-control-expose-headers': 'payment-required, payment-response, x-payment-response, x-auth-type, mcp-protocol-version',
	'access-control-max-age': '86400',
};

const json = (body, status = 200, headers = {}) =>
	new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...headers } });
const text = (body, type, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': `${type}; charset=utf-8`, ...CORS, ...headers } });

/** Coerce query-string values to the types an inputSchema expects. */
function argsFromQuery(url, schema) {
	const out = {};
	for (const [k, raw] of url.searchParams) {
		const s = schema?.properties?.[k];
		const t = s ? [].concat(s.type)[0] : undefined;
		if (t === 'integer' || t === 'number') out[k] = raw === '' ? raw : Number(raw);
		else if (t === 'boolean') out[k] = raw === 'true' || raw === '1' ? true : raw === 'false' || raw === '0' ? false : raw;
		else if (t === 'array') out[k] = raw.split(',').map((x) => (s.items?.type === 'number' || s.items?.type === 'integer' ? Number(x) : x));
		else if (t === 'object') {
			try {
				out[k] = JSON.parse(raw);
			} catch {
				out[k] = raw;
			}
		} else out[k] = raw;
	}
	return out;
}

/** Paths the API answers in site mode; a site's Worker config should run the Worker first for these. */
export const API_PATHS = ['/mcp', '/v1/*', '/api', '/api/*', '/openapi.json', '/health', '/.well-known/mcp/*', '/.well-known/mcp.json', '/.well-known/x402', '/admin/*', '/aws/*'];
const isApiPath = (path) => /^\/(mcp|v1\/|api(\/|$)|openapi\.json$|health$|\.well-known\/(mcp|x402)|admin\/|aws\/)/.test(path);

/**
 * @param {object} def  server definition: { name, title, version, description, instructions,
 *   homepage, repository, npm, license, tools, resources, resourceTemplates, prompts,
 *   fetch?, site? }  site: true when def.fetch serves a website that owns / and its llms.txt/robots.txt
 */
export function createWorker(def) {
	const service = def.name;
	// Site mode: an existing website owns /, /llms.txt, /robots.txt and /favicon.ico (served by def.fetch);
	// the API keeps /mcp, /v1/*, /api, /api/llms.txt, /openapi.json, /health, /.well-known/{mcp*,x402} and /admin/*.
	const site = Boolean(def.site);

	async function decide(tool, request, env, payload) {
		const key = presentedKey(request);
		if (key) {
			const rec = await lookupKey(env, key, service);
			if (!rec) return { deny: { status: 401, message: 'Invalid, revoked or out-of-scope API key' } };
			if (!(await underLimit(env.KEY_LIMITER, rec.id))) return { deny: { status: 429, message: 'API key rate limit exceeded; slow down' } };
			return { auth: { type: 'key', keyId: rec.id } };
		}
		const origin = new URL(request.url).origin;
		const charge = chargeFor(tool, def, env);
		// Terms are null when nothing can receive payment (no PAYTO_* address or no network the facilitator settles).
		const terms = charge ? await termsFor(tool, env, origin, charge) : null;
		if (terms && payload) {
			const v = await verifyPayment(env, terms, payload);
			if (!v.ok) return { deny: { status: 402, message: v.reason, terms } };
			return { auth: { type: 'x402', payer: v.payer, network: v.requirement.network }, verified: v };
		}
		const ip = clientIp(request);
		if (!terms || charge.overage) {
			// Free tool: free per IP, then pay per call (overage) or wait.
			if (await underLimit(env.FREE_LIMITER, ip)) return { auth: { type: 'free' } };
			if (terms) return { deny: { status: 402, message: terms.v1.error, terms } };
			return { deny: { status: 429, message: 'Free tier rate limit exceeded. Use an API key for higher limits.' } };
		}
		if (env.FREE_TIER !== 'off' && (await underLimit(env.TRIAL_LIMITER, ip))) return { auth: { type: 'trial' } };
		return { deny: { status: 402, message: terms.v1.error, terms } };
	}

	const settleHeaders = (verified, settlement) => {
		const h = encodeHeader(settlement);
		return verified.version === 2 ? { 'payment-response': h } : { 'x-payment-response': h };
	};

	const mcpFor = (env, request) =>
		createMcp(def, {
			toolMeta: (t) => {
				const c = chargeFor(t, def, env);
				const networks = Object.keys(payToFromEnv(env));
				return c && networks.length ? { 'x402/price': { amount: c.price, asset: 'USDC', networks, ...(c.overage ? { afterFreeTier: true } : {}) } } : undefined;
			},
			async authorize(tool, args, ctx, msg) {
				const d = await decide(tool, request, env, readPayment(request, msg));
				if (d.deny) {
					if (d.deny.status === 402 && d.deny.terms) {
						const pr = { ...d.deny.terms.v2, error: d.deny.message };
						return { deny: errorResult(JSON.stringify(pr), { structuredContent: pr }) };
					}
					return { deny: errorResult(d.deny.message) };
				}
				if (!d.verified) return { auth: d.auth };
				return {
					auth: d.auth,
					async finalize(result) {
						if (result.isError) return result; // failed work is not billed
						const s = await settlePayment(env, d.verified);
						if (!s?.success) return errorResult(`Settlement failed: ${s?.errorReason || 'facilitator could not settle'}`);
						return { ...result, _meta: { ...(result._meta || {}), 'x402/payment-response': s } };
					},
				};
			},
		});

	async function handleMcp(request, env, ctx) {
		if (request.method === 'GET') {
			if ((request.headers.get('accept') || '').includes('text/html')) return Response.redirect(new URL('/', request.url).toString(), 302);
			return json({ error: 'This MCP endpoint is stateless and has no SSE stream; POST JSON-RPC messages here.' }, 405, { allow: 'POST, OPTIONS' });
		}
		if (request.method === 'DELETE') return new Response(null, { status: 405, headers: { allow: 'POST, OPTIONS', ...CORS } });
		if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { allow: 'POST, OPTIONS' });
		let body;
		try {
			body = await request.json();
		} catch {
			return json({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'Parse error' } }, 400);
		}
		// Streamable HTTP: clients send MCP-Protocol-Version after initialize; without it the spec says assume 2025-03-26.
		const header = request.headers.get('mcp-protocol-version');
		const isInit = !Array.isArray(body) && body?.method === 'initialize';
		const protocolVersion = header || (isInit ? undefined : '2025-03-26');
		const out = await mcpFor(env, request).handleBody(body, { env, request, waitUntil: ctx?.waitUntil?.bind(ctx), service, protocolVersion });
		if (out === null) return new Response(null, { status: 202, headers: CORS });
		return json(out);
	}

	async function handleTool(request, env, ctx, name) {
		const tool = (def.tools || []).find((t) => t.name === name);
		if (!tool) return json({ error: `Unknown tool: ${name}`, tools: (def.tools || []).map((t) => t.name) }, 404);
		let args;
		const url = new URL(request.url);
		if (request.method === 'GET') {
			if (!tool.annotations?.readOnlyHint) return json({ error: `${name} changes state or is not marked read-only; use POST` }, 405, { allow: 'POST' });
			args = argsFromQuery(url, tool.inputSchema);
		} else if (request.method === 'POST') {
			const raw = await request.text();
			if (raw.trim()) {
				try {
					args = JSON.parse(raw);
				} catch {
					return json({ error: 'Body must be JSON' }, 400);
				}
			} else args = {};
		} else return json({ error: 'Method not allowed' }, 405, { allow: 'GET, POST' });

		args = withDefaults(tool.inputSchema, args);
		const err = validate(tool.inputSchema || { type: 'object' }, args);
		if (err) return json({ error: `Invalid arguments: ${err}`, inputSchema: tool.inputSchema }, 400);

		const d = await decide(tool, request, env, readPayment(request, null));
		if (d.deny) {
			if (d.deny.status === 402) {
				return json({ ...d.deny.terms.v1, error: d.deny.message }, 402, { 'payment-required': encodeHeader({ ...d.deny.terms.v2, error: d.deny.message }) });
			}
			return json({ error: d.deny.message }, d.deny.status);
		}
		let result;
		try {
			result = toCallResult(await tool.handler(args, { env, request, waitUntil: ctx?.waitUntil?.bind(ctx), service, auth: d.auth }));
		} catch (e) {
			result = errorResult(e?.expose ? e.message : `Error: ${e?.message || e}`);
		}
		const headers = { 'x-auth-type': d.auth.type };
		if (result.isError) return json({ error: result.content?.[0]?.text || 'Tool failed' }, 422, headers);
		if (d.verified) {
			const s = await settlePayment(env, d.verified);
			if (!s?.success) return json({ error: `Settlement failed: ${s?.errorReason || 'facilitator could not settle'}` }, 402);
			Object.assign(headers, settleHeaders(d.verified, s));
		}
		const payload = result.structuredContent ?? { text: result.content?.map((c) => c.text).join('\n') };
		return json(payload, 200, headers);
	}

	async function handleAdmin(request, env, path) {
		const token = await adminToken(env);
		if (!token || !env.API_KEYS) return json({ error: 'Not found' }, 404);
		const presented = (request.headers.get('authorization') || '').replace(/^bearer\s+/i, '').trim();
		if (!presented || presented.startsWith(KEY_PREFIX) || !safeEqual(presented, token)) return json({ error: 'Unauthorized' }, 401, { 'www-authenticate': 'Bearer' });
		if (path === '/admin/keys' && request.method === 'POST') {
			const body = await request.json().catch(() => ({}));
			const services = Array.isArray(body.services) && body.services.length ? body.services.map(String) : [service];
			return json(await createKey(env, { label: body.label, services }), 201);
		}
		if (path === '/admin/keys' && request.method === 'GET') return json({ keys: await listKeys(env) });
		const m = path.match(/^\/admin\/keys\/([0-9a-f]{16})$/);
		if (m && request.method === 'DELETE') return (await revokeKey(env, m[1])) ? json({ revoked: m[1] }) : json({ error: 'Unknown key id' }, 404);
		return json({ error: 'Not found' }, 404);
	}

	async function handleOwnKey(request, env, path) {
		if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { allow: 'POST' });
		if (!env.API_KEYS) return json({ error: 'Not found' }, 404);
		const key = presentedKey(request);
		if (!key) return json({ error: 'Send the key to rotate or revoke as Authorization: Bearer aak_...' }, 401, { 'www-authenticate': 'Bearer' });
		if (!(await underLimit(env.KEY_LIMITER, `self:${(await sha256hex(key)).slice(0, 16)}`))) return json({ error: 'Rate limit exceeded' }, 429);
		if (path === '/v1/keys/rotate') {
			const r = await rotateKey(env, key);
			if (!r) return json({ error: 'Invalid or revoked API key' }, 401);
			await rebindLicense(env, r.previous, r.issued);
			const { aws, ...issued } = r.issued;
			return json({ ...issued, revoked: r.previous.id, note: 'The old key is revoked. This key is shown once.' }, 201);
		}
		const r = await revokeOwnKey(env, key);
		if (!r) return json({ error: 'Invalid or revoked API key' }, 401);
		await rebindLicense(env, r, null);
		return json({ revoked: r.id });
	}

	return {
		async fetch(request, env = {}, ctx) {
			const url = new URL(request.url);
			const path = url.pathname.replace(/\/+$/, '') || '/';
			const origin = url.origin;
			try {
				if (request.method === 'OPTIONS' && (!site || isApiPath(path))) return new Response(null, { status: 204, headers: CORS });
				if (path === '/mcp' || path === '/mcp/') return await handleMcp(request, env, ctx);
				const tm = path.match(/^\/v1\/tools\/([A-Za-z0-9_.-]+)$/);
				if (tm) return await handleTool(request, env, ctx, decodeURIComponent(tm[1]));
				if (path.startsWith('/admin/')) return await handleAdmin(request, env, path);
				if (path === '/v1/keys/rotate' || path === '/v1/keys/revoke') return await handleOwnKey(request, env, path);
				if (path.startsWith('/aws/')) {
					const r = await handleAwsMarketplace(request, env, def, path);
					if (r) return r;
				}
				if (request.method === 'GET' || request.method === 'HEAD') {
					switch (path) {
						case '/':
							if (!site) return landing(def, env, origin, request, url);
							break;
						case '/api':
							return landing(def, env, origin, request, url);
						case '/api/llms.txt':
							return text(llmsTxt(def, env, origin), 'text/plain');
						case '/health':
							return json({ ok: true, name: def.name, version: def.version });
						case '/v1/tools':
							return json({ tools: (await mcpFor(env, request).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools });
						case '/openapi.json':
							return json(openapi(def, env, origin));
						case '/llms.txt':
							if (!site) return text(llmsTxt(def, env, origin), 'text/plain');
							break;
						case '/.well-known/mcp/server-card.json':
						case '/.well-known/mcp.json':
							return json(serverCard(def, origin));
						case '/.well-known/x402':
							return json(x402Discovery(def, env, origin));
						case '/robots.txt':
							if (!site) return text('User-agent: *\nAllow: /\n', 'text/plain');
							break;
						case '/favicon.ico':
							if (!site) return new Response(null, { status: 204 });
							break;
					}
				}
				if (def.fetch) {
					const r = await def.fetch(request, env, ctx);
					if (r) return r;
				}
				return json({ error: 'Not found', see: `${origin}/` }, 404);
			} catch (e) {
				console.error(e?.stack || e);
				return json({ error: 'Internal error' }, 500);
			}
		},
	};
}
