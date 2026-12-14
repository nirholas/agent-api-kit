// API keys and rate limits.
//
// Keys look like `aak_<40 base62 chars>`. Only the SHA-256 of a key is stored,
// in a KV namespace bound as API_KEYS that may be shared by many services:
//   key:<sha256hex> → { id, label, services: ['*'|name...], created, disabled? }
//   id:<id>         → <sha256hex>
// The plaintext is shown once, when the key is created, and never again.

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const KEY_PREFIX = 'aak_';

export async function sha256hex(text) {
	const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomKey(len = 40) {
	// Rejection sampling: 248 = 4 * 62, so bytes < 248 map to base62 without bias.
	let out = '';
	while (out.length < len) {
		for (const b of crypto.getRandomValues(new Uint8Array(len * 2))) {
			if (b < 248 && out.length < len) out += B62[b % 62];
		}
	}
	return KEY_PREFIX + out;
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	const ea = new TextEncoder().encode(a);
	const eb = new TextEncoder().encode(b);
	let diff = ea.length ^ eb.length;
	for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
	return diff === 0;
}

/** The API key a request presents, if any (Authorization: Bearer, or X-API-Key). */
export function presentedKey(request) {
	const h = request.headers.get('authorization');
	if (h && /^bearer\s+/i.test(h)) {
		const v = h.replace(/^bearer\s+/i, '').trim();
		if (v.startsWith(KEY_PREFIX)) return v;
	}
	const x = request.headers.get('x-api-key');
	return x ? x.trim() : null;
}

const cache = new Map(); // sha → { record, at }
const CACHE_MS = 60_000;

/** Look a key up. Returns its record, or null when it is unknown, disabled or not valid for this service. */
export async function lookupKey(env, key, service) {
	if (!env.API_KEYS || !key || !key.startsWith(KEY_PREFIX)) return null;
	const sha = await sha256hex(key);
	let hit = cache.get(sha);
	if (!hit || Date.now() - hit.at > CACHE_MS) {
		hit = { record: await env.API_KEYS.get(`key:${sha}`, 'json'), at: Date.now() };
		cache.set(sha, hit);
		if (cache.size > 1000) cache.delete(cache.keys().next().value);
	}
	const r = hit.record;
	if (!r || r.disabled) return null;
	if (!r.services?.includes('*') && !r.services?.includes(service)) return null;
	return r;
}

export async function createKey(env, { label = '', services = ['*'], aws } = {}) {
	const key = randomKey();
	const sha = await sha256hex(key);
	const id = sha.slice(0, 16);
	const record = { id, label: String(label).slice(0, 200), services, created: new Date().toISOString(), ...(aws ? { aws } : {}) };
	await env.API_KEYS.put(`key:${sha}`, JSON.stringify(record));
	await env.API_KEYS.put(`id:${id}`, sha);
	return { key, ...record };
}

export async function listKeys(env) {
	const out = [];
	let cursor;
	do {
		const page = await env.API_KEYS.list({ prefix: 'key:', cursor });
		for (const k of page.keys) {
			const r = await env.API_KEYS.get(k.name, 'json');
			if (r) out.push(r);
		}
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
	return out;
}

export async function revokeKey(env, id) {
	const sha = await env.API_KEYS.get(`id:${id}`);
	if (!sha) return false;
	const r = await env.API_KEYS.get(`key:${sha}`, 'json');
	if (!r) return false;
	await env.API_KEYS.put(`key:${sha}`, JSON.stringify({ ...r, disabled: true, revoked: new Date().toISOString() }));
	cache.delete(sha);
	return true;
}

/**
 * Self-service rotation: the holder of a valid key gets a new key with the same
 * label, services and AWS Marketplace binding, and the presented key is revoked.
 * @returns {Promise<{issued: object, previous: object}|null>} null when the key is unknown or revoked
 */
export async function rotateKey(env, key) {
	if (!env.API_KEYS || !key || !key.startsWith(KEY_PREFIX)) return null;
	const sha = await sha256hex(key);
	const r = await env.API_KEYS.get(`key:${sha}`, 'json');
	if (!r || r.disabled) return null;
	const issued = await createKey(env, { label: r.label, services: r.services, aws: r.aws });
	await revokeKey(env, r.id);
	return { issued, previous: r };
}

/** Self-service revocation by the key's holder. */
export async function revokeOwnKey(env, key) {
	if (!env.API_KEYS || !key || !key.startsWith(KEY_PREFIX)) return null;
	const r = await env.API_KEYS.get(`key:${await sha256hex(key)}`, 'json');
	if (!r || r.disabled) return null;
	await revokeKey(env, r.id);
	return r;
}

/** The admin token: a plain string var/secret, or a Secrets Store binding (has .get()). */
export async function adminToken(env) {
	const t = env.ADMIN_TOKEN;
	if (!t) return null;
	if (typeof t === 'string') return t;
	if (typeof t.get === 'function') return t.get();
	return null;
}

/**
 * Apply a Workers Rate Limiting binding. Missing binding = no limit (local dev, stdio).
 * @returns {Promise<boolean>} true when the request may proceed
 */
export async function underLimit(binding, key) {
	if (!binding || typeof binding.limit !== 'function') return true;
	try {
		const { success } = await binding.limit({ key });
		return success;
	} catch {
		return true; // fail open on limiter errors; payments and keys still apply
	}
}

export function clientIp(request) {
	return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
}
