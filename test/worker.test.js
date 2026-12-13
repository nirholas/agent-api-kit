import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorker } from '../src/index.js';
import { encodeHeader, decodeHeader } from '../src/x402.js';
import { def } from './fixture.js';

const worker = createWorker(def);
const ORIGIN = 'https://kit-fixture.example.workers.dev';

class MemKV {
	constructor() {
		this.m = new Map();
	}
	async get(k, type) {
		const v = this.m.get(k);
		if (v === undefined) return null;
		return type === 'json' ? JSON.parse(v) : v;
	}
	async put(k, v) {
		this.m.set(k, v);
	}
	async list({ prefix }) {
		return { keys: [...this.m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
	}
}
const limiter = (n) => {
	const counts = new Map();
	return { limit: async ({ key }) => ({ success: (counts.set(key, (counts.get(key) || 0) + 1).get(key) || 0) <= n }) };
};

let env;
let facilitatorCalls;
const realFetch = globalThis.fetch;
beforeEach(() => {
	env = {
		API_KEYS: new MemKV(),
		ADMIN_TOKEN: 'admin-secret',
		FREE_LIMITER: limiter(100),
		TRIAL_LIMITER: limiter(1),
		KEY_LIMITER: limiter(100),
		PAYTO_BASE: '0x4020000000000000000000000000000000000001',
		PAYTO_SOLANA: 'Ki11111111111111111111111111111111111111111',
		FACILITATOR_URL: 'https://fac.test',
	};
	facilitatorCalls = [];
	globalThis.fetch = async (url, init = {}) => {
		const u = String(url);
		if (!u.startsWith('https://fac.test')) return realFetch(url, init);
		const body = init.body ? JSON.parse(init.body) : null;
		facilitatorCalls.push({ route: u.slice('https://fac.test'.length), body });
		if (u.endsWith('/supported'))
			return Response.json({
				kinds: [
					{ x402Version: 1, scheme: 'exact', network: 'base' },
					{ x402Version: 1, scheme: 'exact', network: 'solana', extra: { feePayer: 'FEEPAYER111', recentBlockhash: 'x' } },
				],
			});
		if (u.endsWith('/verify')) return Response.json(body.paymentPayload?.payload?.bad ? { isValid: false, invalidReason: 'insufficient_funds' } : { isValid: true, payer: '0xpayer' });
		if (u.endsWith('/settle')) return Response.json({ success: true, transaction: '0xtx', network: body.paymentRequirements.network, payer: '0xpayer' });
		return new Response('nope', { status: 404 });
	};
});

const req = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, { ...init, headers: { 'cf-connecting-ip': '1.2.3.4', ...(init.headers || {}) } }), env, { waitUntil() {} });
const post = (path, body, headers = {}) => req(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const rpc = (method, params, id = 1, headers = { 'mcp-protocol-version': '2025-11-25' }) => post('/mcp', { jsonrpc: '2.0', id, method, params }, headers).then((r) => r.json());

test('MCP initialize, list, call, resources, prompts', async () => {
	const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
	assert.equal(init.result.protocolVersion, '2025-06-18');
	assert.equal(init.result.serverInfo.name, 'kit-fixture');
	assert.ok(init.result.capabilities.tools && init.result.capabilities.resources && init.result.capabilities.prompts);
	const list = await rpc('tools/list', {});
	assert.deepEqual(list.result.tools.map((t) => t.name), ['add', 'premium']);
	assert.equal(list.result.tools[1]._meta['x402/price'].amount, '$0.01');
	const call = await rpc('tools/call', { name: 'add', arguments: { a: 2 } });
	assert.deepEqual(call.result.structuredContent, { sum: 3 });
	const bad = await rpc('tools/call', { name: 'add', arguments: { a: 'x' } });
	assert.equal(bad.result.isError, true);
	const unknown = await rpc('tools/call', { name: 'nope', arguments: {} });
	assert.equal(unknown.error.code, -32602);
	assert.equal((await rpc('resources/read', { uri: 'fixture://readme' })).result.contents[0].text, 'hello');
	assert.equal((await rpc('prompts/get', { name: 'greet', arguments: { who: 'Ann' } })).result.messages[0].content.text, 'Hi Ann');
	const n = await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
	assert.equal(n.status, 202);
	const parse = await req('/mcp', { method: 'POST', body: '{nope' });
	assert.equal(parse.status, 400);
	assert.equal((await req('/mcp')).status, 405);
	const batch = await post('/mcp', [
		{ jsonrpc: '2.0', id: 1, method: 'ping' },
		{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 1, b: 1 } } },
	]).then((r) => r.json());
	assert.equal(batch.length, 2);
});

test('REST free tool via POST and GET; validation; 404', async () => {
	let r = await post('/v1/tools/add', { a: 4, b: 5 });
	assert.equal(r.status, 200);
	assert.deepEqual(await r.json(), { sum: 9 });
	assert.equal(r.headers.get('x-auth-type'), 'free');
	r = await req('/v1/tools/add?a=1&b=2');
	assert.deepEqual(await r.json(), { sum: 3 });
	r = await post('/v1/tools/add', { a: 1, c: 2 });
	assert.equal(r.status, 400);
	r = await req('/v1/tools/premium');
	assert.equal(r.status, 405);
	assert.equal((await post('/v1/tools/missing', {})).status, 404);
});

test('free tool past the free tier: 402 with overage terms (default $0.01)', async () => {
	env.FREE_LIMITER = limiter(1);
	assert.equal((await post('/v1/tools/add', { a: 1 })).status, 200);
	const r = await post('/v1/tools/add', { a: 1 });
	assert.equal(r.status, 402);
	const body = await r.json();
	assert.match(body.error, /^Free tier used up: add costs \$0\.01 USDC per call/);
	assert.equal(body.accepts[0].maxAmountRequired, '10000');
	assert.ok(r.headers.get('payment-required'));
});

test('overage is paid like any priced call, and OVERAGE_PRICE tunes or disables it', async () => {
	env.FREE_LIMITER = limiter(0);
	const paid = await post('/v1/tools/add', { a: 1 }, { 'x-payment': encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: {} }) });
	assert.equal(paid.status, 200);
	assert.equal(paid.headers.get('x-auth-type'), 'x402');
	assert.ok(paid.headers.get('x-payment-response'));

	env.OVERAGE_PRICE = '$0.05';
	assert.equal((await (await post('/v1/tools/add', { a: 1 })).json()).accepts[0].maxAmountRequired, '50000');

	env.OVERAGE_PRICE = 'off';
	assert.equal((await post('/v1/tools/add', { a: 1 })).status, 429);
	const oa = await req('/openapi.json').then((x) => x.json());
	assert.ok(!oa.paths['/v1/tools/add'].post.responses['402']);
});

test('no receiving address: free tools fall back to 429, never 402', async () => {
	delete env.PAYTO_BASE;
	delete env.PAYTO_SOLANA;
	env.FREE_LIMITER = limiter(0);
	assert.equal((await post('/v1/tools/add', { a: 1 })).status, 429);
});

test('MCP tools/list marks overage prices as afterFreeTier', async () => {
	const list = await rpc('tools/list', {});
	const add = list.result.tools.find((t) => t.name === 'add');
	assert.deepEqual(add._meta['x402/price'], { amount: '$0.01', asset: 'USDC', networks: ['base', 'solana'], afterFreeTier: true });
	assert.equal(list.result.tools.find((t) => t.name === 'premium')._meta['x402/price'].afterFreeTier, undefined);
});

test('priced tool: trial, then 402 with v1 body and v2 header', async () => {
	let r = await post('/v1/tools/premium', {});
	assert.equal(r.status, 200);
	assert.equal(r.headers.get('x-auth-type'), 'trial');
	r = await post('/v1/tools/premium', {});
	assert.equal(r.status, 402);
	const v1 = await r.json();
	assert.equal(v1.x402Version, 1);
	assert.match(v1.error, /costs \$0\.01/);
	const base = v1.accepts.find((a) => a.network === 'base');
	assert.equal(base.maxAmountRequired, '10000');
	assert.equal(base.payTo, env.PAYTO_BASE);
	assert.equal(base.resource, `${ORIGIN}/v1/tools/premium`);
	const sol = v1.accepts.find((a) => a.network === 'solana');
	assert.equal(sol.extra.feePayer, 'FEEPAYER111');
	assert.equal(sol.extra.recentBlockhash, undefined);
	const v2 = decodeHeader(r.headers.get('payment-required'));
	assert.equal(v2.x402Version, 2);
	assert.deepEqual(v2.accepts.map((a) => a.network).sort(), ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp']);
	assert.equal(v2.accepts[0].amount, '10000');
});

test('FREE_TIER=off skips the trial', async () => {
	env.FREE_TIER = 'off';
	assert.equal((await post('/v1/tools/premium', {})).status, 402);
});

test('x402 v1 payment: verify, run, settle, receipt header', async () => {
	const payment = { x402Version: 1, scheme: 'exact', network: 'base', payload: { signature: '0xsig' } };
	env.TRIAL_LIMITER = limiter(0);
	const r = await post('/v1/tools/premium', {}, { 'x-payment': encodeHeader(payment) });
	assert.equal(r.status, 200);
	assert.equal((await r.json()).auth, 'x402');
	const receipt = decodeHeader(r.headers.get('x-payment-response'));
	assert.equal(receipt.transaction, '0xtx');
	const verify = facilitatorCalls.find((c) => c.route === '/verify');
	assert.equal(verify.body.x402Version, 1);
	assert.equal(verify.body.paymentRequirements.network, 'base');
	assert.ok(facilitatorCalls.some((c) => c.route === '/settle'));
});

test('x402 v2 payment via PAYMENT-SIGNATURE', async () => {
	env.TRIAL_LIMITER = limiter(0);
	const payment = { x402Version: 2, accepted: { scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, payload: { transaction: 'abc' } };
	const r = await post('/v1/tools/premium', {}, { 'payment-signature': encodeHeader(payment) });
	assert.equal(r.status, 200);
	assert.ok(r.headers.get('payment-response'));
	const verify = facilitatorCalls.find((c) => c.route === '/verify');
	assert.equal(verify.body.x402Version, 2);
	assert.equal(verify.body.paymentRequirements.network, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
	assert.equal(verify.body.paymentRequirements.extra.feePayer, 'FEEPAYER111');
});

test('invalid payment → 402 with reason; failed tool → no settlement', async () => {
	env.TRIAL_LIMITER = limiter(0);
	let r = await post('/v1/tools/premium', {}, { 'x-payment': encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: { bad: true } }) });
	assert.equal(r.status, 402);
	assert.equal((await r.json()).error, 'insufficient_funds');
	facilitatorCalls = [];
	r = await post('/v1/tools/premium', { fail: true }, { 'x-payment': encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: {} }) });
	assert.equal(r.status, 422);
	assert.ok(!facilitatorCalls.some((c) => c.route === '/settle'));
	r = await post('/v1/tools/premium', {}, { 'x-payment': encodeHeader({ x402Version: 1, scheme: 'exact', network: 'polygon', payload: {} }) });
	assert.equal(r.status, 402);
});

test('MCP priced call: unpaid terms in structuredContent, paid receipt in _meta', async () => {
	env.TRIAL_LIMITER = limiter(0);
	const unpaid = await rpc('tools/call', { name: 'premium', arguments: {} });
	assert.equal(unpaid.result.isError, true);
	assert.equal(unpaid.result.structuredContent.x402Version, 2);
	assert.ok(unpaid.result.structuredContent.accepts.length === 2);
	const payment = { x402Version: 2, accepted: unpaid.result.structuredContent.accepts[0], payload: { s: 1 } };
	const paid = await rpc('tools/call', { name: 'premium', arguments: {}, _meta: { 'x402/payment': payment } });
	assert.equal(paid.result.isError, undefined);
	assert.equal(paid.result.structuredContent.auth, 'x402');
	assert.equal(paid.result._meta['x402/payment-response'].transaction, '0xtx');
});

test('API keys: admin auth, create, use, scope, revoke', async () => {
	assert.equal((await post('/admin/keys', { label: 'x' })).status, 401);
	assert.equal((await post('/admin/keys', { label: 'x' }, { authorization: 'Bearer wrong' })).status, 401);
	const created = await post('/admin/keys', { label: 'ci' }, { authorization: 'Bearer admin-secret' });
	assert.equal(created.status, 201);
	const { key, id, services } = await created.json();
	assert.match(key, /^aak_[0-9A-Za-z]{40}$/);
	assert.deepEqual(services, ['kit-fixture']);
	assert.ok(![...env.API_KEYS.m.values()].some((v) => v.includes(key)), 'plaintext key must not be stored');
	env.TRIAL_LIMITER = limiter(0);
	let r = await post('/v1/tools/premium', {}, { authorization: `Bearer ${key}` });
	assert.equal(r.status, 200);
	assert.equal(r.headers.get('x-auth-type'), 'key');
	r = await post('/v1/tools/premium', {}, { 'x-api-key': key });
	assert.equal(r.status, 200);
	const list = await req('/admin/keys', { headers: { authorization: 'Bearer admin-secret' } }).then((x) => x.json());
	assert.equal(list.keys.length, 1);
	assert.equal((await req(`/admin/keys/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer admin-secret' } })).status, 200);
	// fresh worker module cache: revocation clears the cache entry for this key
	r = await post('/v1/tools/premium', {}, { authorization: `Bearer ${key}` });
	assert.equal(r.status, 401);
	assert.equal((await post('/v1/tools/add', { a: 1 }, { 'x-api-key': 'aak_unknown' })).status, 401);
	// key scoped to another service
	const other = await post('/admin/keys', { services: ['other'] }, { authorization: 'Bearer admin-secret' }).then((x) => x.json());
	assert.equal((await post('/v1/tools/add', { a: 1 }, { 'x-api-key': other.key })).status, 401);
	// admin token via Secrets Store binding shape
	env.ADMIN_TOKEN = { get: async () => 'store-secret' };
	assert.equal((await req('/admin/keys', { headers: { authorization: 'Bearer store-secret' } })).status, 200);
	delete env.ADMIN_TOKEN;
	assert.equal((await req('/admin/keys', { headers: { authorization: 'Bearer store-secret' } })).status, 404);
});

test('no payTo configured: priced tools fall back to the free limiter', async () => {
	delete env.PAYTO_BASE;
	delete env.PAYTO_SOLANA;
	env.TRIAL_LIMITER = limiter(0);
	assert.equal((await post('/v1/tools/premium', {})).status, 200);
});

test('discovery documents', async () => {
	const html = await req('/', { headers: { accept: 'text/html' } });
	assert.match(await html.text(), /Kit Fixture/);
	const j = await req('/?format=json').then((r) => r.json());
	assert.equal(j.mcp, `${ORIGIN}/mcp`);
	const md = await req('/', { headers: { accept: 'text/markdown' } });
	assert.match(md.headers.get('content-type'), /markdown/);
	const oa = await req('/openapi.json').then((r) => r.json());
	assert.equal(oa.openapi, '3.1.0');
	assert.ok(oa.paths['/v1/tools/premium'].post.responses['402']);
	assert.match(oa.paths['/v1/tools/add'].post.responses['402'].description, /once the free tier is used up/);
	const llms = await req('/llms.txt').then((r) => r.text());
	assert.match(llms, /`premium` \(\$0\.01\)/);
	assert.match(llms, /`add` \(free tier, then \$0\.01\)/);
	assert.match(llms, /npx -y @nirholas\/agent-api-kit/);
	const card = await req('/.well-known/mcp/server-card.json').then((r) => r.json());
	assert.equal(card.remotes[0].url, `${ORIGIN}/mcp`);
	const x = await req('/.well-known/x402').then((r) => r.json());
	assert.deepEqual(x.resources, [`${ORIGIN}/v1/tools/add`, `${ORIGIN}/v1/tools/premium`]);
	assert.equal(x.items.find((i) => i.tool === 'add').afterFreeTier, true);
	assert.equal(x.items.find((i) => i.tool === 'premium').afterFreeTier, undefined);
	assert.equal((await req('/health').then((r) => r.json())).ok, true);
	assert.equal((await req('/nope')).status, 404);
	const opt = await req('/mcp', { method: 'OPTIONS' });
	assert.equal(opt.status, 204);
	assert.equal(opt.headers.get('access-control-allow-origin'), '*');
});

test('MCP: clients on protocol < 2025-06-18 get no outputSchema or structuredContent', async () => {
	const old = { 'mcp-protocol-version': '2025-03-26' };
	const list = await rpc('tools/list', {}, 1, old);
	assert.ok(list.result.tools.every((t) => !t.outputSchema));
	const call = await rpc('tools/call', { name: 'add', arguments: { a: 1 } }, 2, old);
	assert.equal(call.result.structuredContent, undefined);
	assert.match(call.result.content[0].text, /"sum": 2/);
	// no header after initialize = 2025-03-26 per the Streamable HTTP spec
	const bare = await rpc('tools/list', {}, 3, {});
	assert.ok(bare.result.tools.every((t) => !t.outputSchema));
	const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'o', version: '0' } }, 4, {});
	assert.equal(init.result.protocolVersion, '2024-11-05');
});

test('site mode: the site keeps /, /llms.txt and /robots.txt; the API keeps its paths', async () => {
	const siteWorker = createWorker({
		...def,
		site: true,
		fetch: (request) => new Response(`site:${new URL(request.url).pathname}`, { headers: { 'content-type': 'text/plain' } }),
	});
	const get = (path, headers = {}) => siteWorker.fetch(new Request(ORIGIN + path, { headers: { 'cf-connecting-ip': '9.9.9.9', ...headers } }), env, {});
	for (const p of ['/', '/llms.txt', '/robots.txt', '/favicon.ico', '/guide']) assert.equal(await (await get(p)).text(), `site:${p}`);
	assert.match(await (await get('/api', { accept: 'text/html' })).text(), /Kit Fixture/);
	const llms = await (await get('/api/llms.txt')).text();
	assert.match(llms, /API page: https:\/\/kit-fixture\.example\.workers\.dev\/api/);
	assert.equal((await get('/api?format=json').then((r) => r.json())).llms, `${ORIGIN}/api/llms.txt`);
	assert.equal((await get('/health').then((r) => r.json())).ok, true);
	assert.ok((await get('/openapi.json').then((r) => r.json())).paths['/v1/tools/add']);
	const r = await siteWorker.fetch(new Request(`${ORIGIN}/v1/tools/add`, { method: 'POST', body: '{"a":1}', headers: { 'cf-connecting-ip': '9.9.9.9' } }), env, {});
	assert.deepEqual(await r.json(), { sum: 2 });
	// OPTIONS: API paths get CORS preflight, site paths go to the site
	assert.equal((await siteWorker.fetch(new Request(`${ORIGIN}/mcp`, { method: 'OPTIONS' }), env, {})).status, 204);
	assert.equal(await (await siteWorker.fetch(new Request(`${ORIGIN}/page`, { method: 'OPTIONS' }), env, {})).text(), 'site:/page');
});
