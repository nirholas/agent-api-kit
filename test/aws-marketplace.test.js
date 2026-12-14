import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, signV4 } from '../src/index.js';
import { sha256hex } from '../src/auth.js';
import { def } from './fixture.js';

const worker = createWorker(def);
const ORIGIN = 'https://kit-fixture.example.workers.dev';
const METERING = 'https://metering.marketplace.us-east-1.amazonaws.com/';
const LICENSE = 'arn:aws:license-manager::123456789012:license:l-0123456789abcdef';
const OTHER_LICENSE = 'arn:aws:license-manager::123456789012:license:l-fedcba9876543210';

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

let env;
let resolveCalls;
let resolveReply;
const realFetch = globalThis.fetch;

beforeEach(() => {
	env = {
		API_KEYS: new MemKV(),
		AWS_MP_ACCESS_KEY_ID: 'AKIDEXAMPLE',
		AWS_MP_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
		AWS_MP_PRODUCT_CODE: 'prodcode123',
		AWS_MP_EVENTS_TOKEN: 'events-secret',
	};
	resolveCalls = [];
	resolveReply = (token) =>
		token === 'expired'
			? Response.json({ __type: 'com.amazonaws.marketplace#ExpiredTokenException', message: 'expired' }, { status: 400 })
			: Response.json({ CustomerAWSAccountId: '444455556666', ProductCode: token === 'other-product' ? 'nope' : 'prodcode123', LicenseArn: token === 'second-license' ? OTHER_LICENSE : LICENSE, Metadata: { AgreementId: 'agmt-abc' } });
	globalThis.fetch = async (url, init = {}) => {
		if (String(url) !== METERING) return realFetch(url, init);
		resolveCalls.push({ headers: init.headers, body: JSON.parse(init.body) });
		return resolveReply(JSON.parse(init.body).RegistrationToken);
	};
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const register = (token) => {
	const body = new URLSearchParams(token === undefined ? {} : { 'x-amzn-marketplace-token': token });
	return worker.fetch(new Request(`${ORIGIN}/aws/register`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } }), env);
};
const keyFrom = async (res) => (await res.text()).match(/aak_[0-9A-Za-z]{40}/)?.[0];
const callAdd = (key) =>
	worker.fetch(new Request(`${ORIGIN}/v1/tools/add`, { method: 'POST', body: JSON.stringify({ a: 1, b: 2 }), headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` } }), env);
const sendEvent = (event, token = 'events-secret') =>
	worker.fetch(new Request(`${ORIGIN}/aws/events`, { method: 'POST', body: JSON.stringify(event), headers: { 'content-type': 'application/json', 'x-aws-mp-events-token': token } }), env);
const licenseEvent = (type, arn = LICENSE, code = 'prodcode123') => ({
	'detail-type': type,
	source: 'aws.agreement-marketplace',
	detail: { agreement: { id: 'agmt-abc' }, product: { code, id: 'prod-x' }, license: { arn }, acceptor: { accountId: '444455556666' } },
});
const licRecord = async (arn = LICENSE) => env.API_KEYS.get(`awsmp:lic:${await sha256hex(arn)}`, 'json');

test('signV4 matches the AWS SigV4 test suite (get-vanilla)', async () => {
	const h = await signV4({ method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', date: new Date('2015-08-30T12:36:00Z') });
	assert.equal(h.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

test('signV4 matches botocore for a ResolveCustomer request', async () => {
	// Reference signature produced by botocore 1.44.23 SigV4Auth for the same request and time.
	const h = await signV4({
		method: 'POST',
		url: METERING,
		body: '{"RegistrationToken":"tok-123"}',
		region: 'us-east-1',
		service: 'aws-marketplace',
		headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSMPMeteringService.ResolveCustomer' },
		accessKeyId: 'AKIDEXAMPLE',
		secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
		date: new Date('2026-12-14T19:49:54Z'),
	});
	assert.match(h.authorization, /Signature=dd838ca539af66a8361a8206721c7e1f006f390d191a8e3057b955fa2e805d88$/);
	assert.equal(h['x-amz-date'], '20261214T194954Z');
});

test('routes are off without AWS credentials', async () => {
	delete env.AWS_MP_ACCESS_KEY_ID;
	assert.equal((await worker.fetch(new Request(`${ORIGIN}/aws/register`), env)).status, 404);
	assert.equal((await register('tok')).status, 404);
});

test('GET /aws/register explains how to subscribe', async () => {
	const res = await worker.fetch(new Request(`${ORIGIN}/aws/register`), env);
	assert.equal(res.status, 200);
	assert.match(await res.text(), /Set up your account/);
});

test('registration resolves the buyer and issues a working key bound to the license', async () => {
	const res = await register('good-token');
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const key = await keyFrom(res);
	assert.ok(key);
	assert.equal(resolveCalls.length, 1);
	assert.equal(resolveCalls[0].body.RegistrationToken, 'good-token');
	assert.equal(resolveCalls[0].headers['x-amz-target'], 'AWSMPMeteringService.ResolveCustomer');
	assert.match(resolveCalls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/aws-marketplace\/aws4_request/);
	const call = await callAdd(key);
	assert.equal(call.status, 200);
	assert.equal(call.headers.get('x-auth-type'), 'key');
	const rec = await licRecord();
	assert.equal(rec.account, '444455556666');
	assert.equal(rec.agreementId, 'agmt-abc');
	assert.ok(rec.keyId);
});

test('setting up again replaces the previous key', async () => {
	const first = await keyFrom(await register('good-token'));
	const second = await keyFrom(await register('good-token'));
	assert.notEqual(first, second);
	assert.equal((await callAdd(first)).status, 401);
	assert.equal((await callAdd(second)).status, 200);
});

test('missing, expired and foreign tokens are refused', async () => {
	assert.equal((await register(undefined)).status, 400);
	const expired = await register('expired');
	assert.equal(expired.status, 400);
	assert.match(await expired.text(), /expired/);
	assert.equal((await register('other-product')).status, 400);
	assert.equal(await licRecord(), null);
});

test('events need the shared secret', async () => {
	assert.equal((await sendEvent(licenseEvent('License Updated - Manufacturer'), 'wrong')).status, 401);
	delete env.AWS_MP_EVENTS_TOKEN;
	assert.equal((await sendEvent(licenseEvent('License Updated - Manufacturer'))).status, 401);
});

test('License Deprovisioned revokes the key and blocks re-registration', async () => {
	const key = await keyFrom(await register('good-token'));
	const up = await (await sendEvent(licenseEvent('License Updated - Manufacturer'))).json();
	assert.deepEqual(up.results, ['license active']);
	assert.equal((await licRecord()).state, 'active');
	const down = await (await sendEvent(licenseEvent('License Deprovisioned - Manufacturer'))).json();
	assert.deepEqual(down.results, ['license revoked']);
	assert.equal((await callAdd(key)).status, 401);
	assert.equal((await licRecord()).state, 'deprovisioned');
	assert.equal((await register('good-token')).status, 403);
});

test('Purchase Agreement Ended revokes through the agreement id', async () => {
	const key = await keyFrom(await register('good-token'));
	const ev = { 'detail-type': 'Purchase Agreement Ended - Proposer', source: 'aws.agreement-marketplace', detail: { agreement: { id: 'agmt-abc' } } };
	assert.deepEqual((await (await sendEvent(ev)).json()).results, ['license revoked']);
	assert.equal((await callAdd(key)).status, 401);
});

test('events for other products and sources are ignored', async () => {
	const key = await keyFrom(await register('good-token'));
	const res = await (await sendEvent([licenseEvent('License Deprovisioned - Manufacturer', LICENSE, 'someone-else'), { ...licenseEvent('License Deprovisioned - Manufacturer'), source: 'aws.other' }])).json();
	assert.deepEqual(res.results, ['ignored: other product', 'ignored: source']);
	assert.equal((await callAdd(key)).status, 200);
});

test('a buyer can rotate their key, and deprovisioning then revokes the new one', async () => {
	const old = await keyFrom(await register('good-token'));
	const rot = await worker.fetch(new Request(`${ORIGIN}/v1/keys/rotate`, { method: 'POST', headers: { authorization: `Bearer ${old}` } }), env);
	assert.equal(rot.status, 201);
	const body = await rot.json();
	assert.match(body.key, /^aak_/);
	assert.equal(body.aws, undefined);
	assert.equal((await callAdd(old)).status, 401);
	assert.equal((await callAdd(body.key)).status, 200);
	assert.equal((await licRecord()).keyId, body.id);
	await sendEvent(licenseEvent('License Deprovisioned - Manufacturer'));
	assert.equal((await callAdd(body.key)).status, 401);
});

test('a buyer can revoke their own key; revoked keys cannot rotate', async () => {
	const key = await keyFrom(await register('second-license'));
	const rev = await worker.fetch(new Request(`${ORIGIN}/v1/keys/revoke`, { method: 'POST', headers: { authorization: `Bearer ${key}` } }), env);
	assert.equal(rev.status, 200);
	assert.equal((await callAdd(key)).status, 401);
	assert.equal((await licRecord(OTHER_LICENSE)).keyId, null);
	const again = await worker.fetch(new Request(`${ORIGIN}/v1/keys/rotate`, { method: 'POST', headers: { authorization: `Bearer ${key}` } }), env);
	assert.equal(again.status, 401);
	const none = await worker.fetch(new Request(`${ORIGIN}/v1/keys/rotate`, { method: 'POST' }), env);
	assert.equal(none.status, 401);
});
