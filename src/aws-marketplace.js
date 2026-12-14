// AWS Marketplace fulfillment for API-based AI agent and MCP server listings
// that use the "Registration with seller" access model and
// "Redirect to your website" fulfillment.
//
//   POST /aws/register  AWS sends the buyer's browser here after they subscribe,
//                       with the form field x-amzn-marketplace-token. We resolve it
//                       with ResolveCustomer (AWS Marketplace Metering Service),
//                       issue an API key bound to the buyer's license and show it once.
//   GET  /aws/register  Explains how to subscribe (buyers who arrive without a token).
//   POST /aws/events    Amazon EventBridge API destination for
//                       "aws.agreement-marketplace" events: License Updated records the
//                       license, License Deprovisioned and Purchase Agreement Ended
//                       revoke its key.
//
// Environment (all secrets; the feature is off unless the first two are set):
//   AWS_MP_ACCESS_KEY_ID, AWS_MP_SECRET_ACCESS_KEY  an IAM user in the SELLER account
//       whose only permission is aws-marketplace:ResolveCustomer
//   AWS_MP_SESSION_TOKEN   optional, for temporary credentials
//   AWS_MP_REGION          optional, default us-east-1
//   AWS_MP_PRODUCT_CODE    optional; when set, tokens and events for other products are refused
//   AWS_MP_EVENTS_TOKEN    shared secret EventBridge sends in the x-aws-mp-events-token header
//                          (set it as the API key of the API destination's connection)
//   AWS_MP_LISTING_URL     optional link to the listing, shown to buyers without a token
//
// KV (API_KEYS, shared with the key store):
//   awsmp:lic:<sha256(licenseArn)> → { account, licenseArn, agreementId, productCode, keyId, state, updated }
//   awsmp:agmt:<agreementId>       → sha256(licenseArn)

import { createKey, revokeKey, sha256hex, safeEqual } from './auth.js';

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(key, data) {
	const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

const uriEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * AWS Signature Version 4. Returns the headers to send (the given ones plus
 * x-amz-date, x-amz-security-token when present, and authorization).
 * @param {{method:string, url:string, headers?:Record<string,string>, body?:string,
 *   region:string, service:string, accessKeyId:string, secretAccessKey:string,
 *   sessionToken?:string, date?:Date}} o
 */
export async function signV4(o) {
	const url = new URL(o.url);
	const amzDate = (o.date || new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
	const day = amzDate.slice(0, 8);
	const headers = {};
	for (const [k, v] of Object.entries(o.headers || {})) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
	headers.host = url.host;
	headers['x-amz-date'] = amzDate;
	if (o.sessionToken) headers['x-amz-security-token'] = o.sessionToken;
	const names = Object.keys(headers).sort();
	const signedHeaders = names.join(';');
	const query = [...url.searchParams]
		.map(([k, v]) => [uriEncode(k), uriEncode(v)])
		.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
		.map(([k, v]) => `${k}=${v}`)
		.join('&');
	const path = url.pathname.split('/').map((seg) => uriEncode(decodeURIComponent(seg))).join('/') || '/';
	const payloadHash = hex(await crypto.subtle.digest('SHA-256', enc.encode(o.body || '')));
	const canonical = [o.method.toUpperCase(), path, query, names.map((n) => `${n}:${headers[n]}\n`).join(''), signedHeaders, payloadHash].join('\n');
	const scope = `${day}/${o.region}/${o.service}/aws4_request`;
	const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(await crypto.subtle.digest('SHA-256', enc.encode(canonical)))].join('\n');
	let k = await hmac(`AWS4${o.secretAccessKey}`, day);
	k = await hmac(k, o.region);
	k = await hmac(k, o.service);
	k = await hmac(k, 'aws4_request');
	const signature = hex(await hmac(k, toSign));
	const out = {};
	for (const n of names) if (n !== 'host') out[n] = headers[n];
	out.authorization = `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
	return out;
}

export const awsMarketplaceEnabled = (env) => Boolean(env?.AWS_MP_ACCESS_KEY_ID && env?.AWS_MP_SECRET_ACCESS_KEY && env?.API_KEYS);

const secret = async (v) => (v && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v);

/** Redeem a registration token. Throws an Error with .awsType on AWS errors. */
export async function resolveCustomer(env, token) {
	const region = env.AWS_MP_REGION || 'us-east-1';
	const url = `https://metering.marketplace.${region}.amazonaws.com/`;
	const body = JSON.stringify({ RegistrationToken: token });
	const headers = await signV4({
		method: 'POST',
		url,
		body,
		region,
		service: 'aws-marketplace',
		headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSMPMeteringService.ResolveCustomer' },
		accessKeyId: await secret(env.AWS_MP_ACCESS_KEY_ID),
		secretAccessKey: await secret(env.AWS_MP_SECRET_ACCESS_KEY),
		sessionToken: await secret(env.AWS_MP_SESSION_TOKEN),
	});
	const res = await fetch(url, { method: 'POST', headers, body });
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		const type = String(data.__type || res.status).split('#').pop();
		const e = new Error(data.message || data.Message || type);
		e.awsType = type;
		throw e;
	}
	return data;
}

const licKey = async (arn) => `awsmp:lic:${await sha256hex(arn)}`;

async function revokeLicense(env, kvKey, rec, reason) {
	if (rec.keyId) await revokeKey(env, rec.keyId);
	await env.API_KEYS.put(kvKey, JSON.stringify({ ...rec, state: 'deprovisioned', reason, keyId: null, updated: new Date().toISOString() }));
}

/**
 * Handle one EventBridge event. Returns a short description of what happened.
 * Events for other products (when AWS_MP_PRODUCT_CODE is set) are ignored.
 */
export async function handleAwsEvent(env, event) {
	const type = event?.['detail-type'] || '';
	const d = event?.detail || {};
	if (event?.source !== 'aws.agreement-marketplace') return 'ignored: source';
	if (env.AWS_MP_PRODUCT_CODE && d.product?.code && d.product.code !== env.AWS_MP_PRODUCT_CODE) return 'ignored: other product';
	const now = new Date().toISOString();
	if (type.startsWith('License Updated') && d.license?.arn) {
		const k = await licKey(d.license.arn);
		const rec = (await env.API_KEYS.get(k, 'json')) || {};
		await env.API_KEYS.put(
			k,
			JSON.stringify({ ...rec, licenseArn: d.license.arn, account: d.acceptor?.accountId || rec.account, agreementId: d.agreement?.id || rec.agreementId, productCode: d.product?.code || rec.productCode, state: 'active', updated: now }),
		);
		if (d.agreement?.id) await env.API_KEYS.put(`awsmp:agmt:${d.agreement.id}`, k.slice('awsmp:lic:'.length));
		return 'license active';
	}
	let k = null;
	if (type.startsWith('License Deprovisioned') && d.license?.arn) k = await licKey(d.license.arn);
	else if (type.startsWith('Purchase Agreement Ended') && d.agreement?.id) {
		const sha = await env.API_KEYS.get(`awsmp:agmt:${d.agreement.id}`);
		if (sha) k = `awsmp:lic:${sha}`;
	} else return `ignored: ${type || 'no detail-type'}`;
	if (!k) return 'ignored: unknown agreement';
	const rec = (await env.API_KEYS.get(k, 'json')) || { licenseArn: d.license?.arn || null, account: d.acceptor?.accountId || null, agreementId: d.agreement?.id || null };
	await revokeLicense(env, k, rec, type);
	return 'license revoked';
}

/**
 * Keep a license record pointing at its live key after the holder rotates or
 * revokes it (issued = null on revoke), so that deprovisioning revokes the right key.
 */
export async function rebindLicense(env, previous, issued) {
	if (!previous?.aws?.licenseArn || !env.API_KEYS) return;
	const k = await licKey(previous.aws.licenseArn);
	const rec = await env.API_KEYS.get(k, 'json');
	if (!rec || rec.keyId !== previous.id) return;
	await env.API_KEYS.put(k, JSON.stringify({ ...rec, keyId: issued ? issued.id : null, updated: new Date().toISOString() }));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(def, title, inner, status = 200) {
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · ${esc(def.title || def.name)}</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#111}code,pre{font:14px ui-monospace,monospace;background:#f3f3f3;border-radius:6px}pre{padding:.8rem;overflow:auto;white-space:pre-wrap;word-break:break-all}code{padding:.1rem .3rem}.key{font-size:15px;border:2px solid #111}.warn{background:#fff4d6;padding:.6rem .8rem;border-radius:6px}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}code,pre{background:#222}.key{border-color:#eee}.warn{background:#3a3000}}</style>
</head><body><h1>${esc(title)}</h1>${inner}</body></html>`;
	return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } });
}

function keyPage(def, origin, issued, account) {
	const mcp = JSON.stringify({ mcpServers: { [def.name]: { type: 'http', url: `${origin}/mcp`, headers: { Authorization: `Bearer ${issued.key}` } } } }, null, 2);
	return page(
		def,
		'Your API key',
		`<p>Your AWS account <code>${esc(account)}</code> is subscribed to ${esc(def.title || def.name)} through AWS Marketplace. Here is your API key:</p>
<pre class="key">${esc(issued.key)}</pre>
<p class="warn"><b>Copy it now.</b> It is shown once and only its hash is stored. To get a new one, subscribe again from AWS Marketplace or rotate it (below).</p>
<h2>Use it</h2>
<p>MCP (Streamable HTTP) at <code>${esc(origin)}/mcp</code>. In a client config:</p><pre>${esc(mcp)}</pre>
<p>REST: <code>curl -X POST ${esc(origin)}/v1/tools/&lt;tool&gt; -H "Authorization: Bearer ${esc(issued.key)}" -H "content-type: application/json" -d '{}'</code>. Tools and schemas: <a href="${esc(origin)}/openapi.json">openapi.json</a>, <a href="${esc(origin)}/">docs</a>.</p>
<h2>Rotate or revoke</h2>
<p>Rotate (the old key stops working, a new one is returned): <code>curl -X POST ${esc(origin)}/v1/keys/rotate -H "Authorization: Bearer YOUR_KEY"</code><br>
Revoke: <code>curl -X POST ${esc(origin)}/v1/keys/revoke -H "Authorization: Bearer YOUR_KEY"</code><br>
Unsubscribing on AWS Marketplace revokes the key automatically.</p>`,
	);
}

/** Routes under /aws/. Returns a Response, or null when the path is not ours or the feature is off. */
export async function handleAwsMarketplace(request, env, def, path) {
	if (!awsMarketplaceEnabled(env)) return null;
	const origin = new URL(request.url).origin;

	if (path === '/aws/events') {
		if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { allow: 'POST' } });
		const expected = await secret(env.AWS_MP_EVENTS_TOKEN);
		if (!expected || !safeEqual(request.headers.get('x-aws-mp-events-token') || '', expected)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
		const body = await request.json().catch(() => null);
		if (!body) return Response.json({ error: 'Body must be JSON' }, { status: 400 });
		const events = Array.isArray(body) ? body : [body];
		const results = [];
		for (const ev of events.slice(0, 100)) results.push(await handleAwsEvent(env, ev));
		return Response.json({ ok: true, results });
	}

	if (path !== '/aws/register') return null;
	const listing = env.AWS_MP_LISTING_URL ? ` <a href="${esc(env.AWS_MP_LISTING_URL)}">Open the listing</a>.` : '';
	if (request.method === 'GET' || request.method === 'HEAD')
		return page(def, 'Subscribe through AWS Marketplace', `<p>This page issues API keys to AWS Marketplace subscribers. Subscribe to ${esc(def.title || def.name)} on AWS Marketplace and choose <b>Set up your account</b>: AWS sends you back here and your key appears.${listing}</p><p>You can also use the free tier with no key: see <a href="${esc(origin)}/">the docs</a>.</p>`);
	if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { allow: 'GET, POST' } });

	const form = await request.formData().catch(() => null);
	const token = form?.get('x-amzn-marketplace-token');
	if (!token || typeof token !== 'string') return page(def, 'No registration token', `<p>AWS Marketplace did not send a registration token. Open your subscription on AWS Marketplace and choose <b>Set up your account</b> again.${listing}</p>`, 400);

	let c;
	try {
		c = await resolveCustomer(env, token);
	} catch (e) {
		const known = { ExpiredTokenException: 'Your registration link expired.', InvalidTokenException: 'The registration token is not valid.' };
		console.error('ResolveCustomer failed', e.awsType, e.message);
		const status = known[e.awsType] ? 400 : 502;
		return page(def, 'Could not confirm your subscription', `<p>${esc(known[e.awsType] || 'AWS Marketplace could not be reached to confirm your subscription.')} Go back to your subscription on AWS Marketplace and choose <b>Set up your account</b> again.${listing}</p>`, status);
	}
	if (env.AWS_MP_PRODUCT_CODE && c.ProductCode !== env.AWS_MP_PRODUCT_CODE) return page(def, 'Wrong product', '<p>This registration token belongs to a different product.</p>', 400);
	const account = c.CustomerAWSAccountId;
	const licenseArn = c.LicenseArn || `account:${account}:${c.ProductCode}`;
	const k = await licKey(licenseArn);
	const rec = (await env.API_KEYS.get(k, 'json')) || {};
	if (rec.state === 'deprovisioned') return page(def, 'Subscription ended', `<p>The subscription for AWS account <code>${esc(account)}</code> has ended. Subscribe again on AWS Marketplace to get a new key.${listing}</p>`, 403);
	// One live key per license: setting up again (or refreshing) replaces the previous key.
	if (rec.keyId) await revokeKey(env, rec.keyId);
	const issued = await createKey(env, { label: `aws-mp:${account}`, services: [def.name], aws: { account, licenseArn } });
	const agreementId = c.Metadata?.AgreementId || rec.agreementId || null;
	await env.API_KEYS.put(k, JSON.stringify({ ...rec, account, licenseArn, agreementId, productCode: c.ProductCode, keyId: issued.id, state: rec.state || 'registered', updated: new Date().toISOString() }));
	if (agreementId) await env.API_KEYS.put(`awsmp:agmt:${agreementId}`, k.slice('awsmp:lic:'.length));
	return keyPage(def, origin, issued, account);
}
