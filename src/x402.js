// x402 payments: terms, payload decoding and a facilitator client.
//
// Speaks both protocol versions:
//   v1  402 body {x402Version:1, accepts:[...]} with network names ("base"),
//       client retries with an `X-PAYMENT` header, receipt in `X-PAYMENT-RESPONSE`.
//   v2  `PAYMENT-REQUIRED` header with CAIP-2 networks ("eip155:8453"),
//       client retries with `PAYMENT-SIGNATURE`, receipt in `PAYMENT-RESPONSE`.
// Over MCP the payload rides in params._meta["x402/payment"] and the receipt in
// result._meta["x402/payment-response"].
//
// Derived from @xactions/x402-mcp (github.com/nirholas/XActions, Apache-2.0).

export const USDC_DECIMALS = 6;
export const DEFAULT_FACILITATOR = 'https://facilitator.payai.network';

export const NETWORKS = {
	base: { caip: 'eip155:8453', usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', evm: true },
	'base-sepolia': { caip: 'eip155:84532', usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', evm: true },
	solana: { caip: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', evm: false },
	'solana-devnet': { caip: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', usdc: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', evm: false },
};
const BY_CAIP = Object.fromEntries(Object.entries(NETWORKS).map(([name, n]) => [n.caip, name]));

/** Network name ("base") for a name or CAIP-2 id, or null. */
export function networkName(id) {
	if (!id) return null;
	if (NETWORKS[id]) return id;
	return BY_CAIP[id] || null;
}

/** "$0.01" | "0.01" | 0.01 → atomic USDC units as a string. */
export function toAtomicAmount(price) {
	const dollars = typeof price === 'number' ? price : Number.parseFloat(String(price).replace('$', '').trim());
	if (!Number.isFinite(dollars) || dollars <= 0) throw new Error(`invalid price: ${JSON.stringify(price)}`);
	return String(Math.round(dollars * 10 ** USDC_DECIMALS));
}

export const toDollars = (atomic) => (Number(atomic) / 10 ** USDC_DECIMALS).toFixed(USDC_DECIMALS).replace(/0+$/, '').replace(/\.$/, '');

export function encodeHeader(value) {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}

export function decodeHeader(header) {
	if (!header || typeof header !== 'string') return null;
	try {
		const binary = atob(header.trim());
		return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
	} catch {
		return null;
	}
}

/**
 * Build both versions of the terms for one priced resource.
 * @param {object} o
 * @param {Record<string,string>} o.payTo  network name → receiving address
 * @param {string|number} o.price
 * @param {string} o.resource  absolute URL
 * @param {string} [o.description]
 * @param {Record<string,object>} [o.extras] network name → extra fields from the facilitator (feePayer, …)
 */
export function buildTerms({ payTo, price, resource, description = '', extras = {}, maxTimeoutSeconds = 300 }) {
	const amount = toAtomicAmount(price);
	const v1 = [];
	const v2 = [];
	for (const [name, address] of Object.entries(payTo || {})) {
		const net = NETWORKS[name];
		if (!net || !address) continue;
		const extra = { ...(net.evm ? { name: 'USD Coin', version: '2' } : {}), ...(extras[name] || {}) };
		v1.push({
			scheme: 'exact',
			network: name,
			maxAmountRequired: amount,
			resource,
			description,
			mimeType: 'application/json',
			payTo: address,
			maxTimeoutSeconds,
			asset: net.usdc,
			extra,
		});
		v2.push({ scheme: 'exact', network: net.caip, amount, asset: net.usdc, payTo: address, maxTimeoutSeconds, extra });
	}
	return {
		amount,
		v1: { x402Version: 1, error: '', accepts: v1 },
		v2: { x402Version: 2, error: '', resource: { url: resource, description, mimeType: 'application/json' }, accepts: v2 },
	};
}

/** Pick the requirement that a payload pays against, in the payload's own version. */
export function matchRequirement(terms, payload) {
	if (!payload || typeof payload !== 'object') return null;
	const version = payload.x402Version === 2 ? 2 : 1;
	const chosen = version === 2 ? payload.accepted || payload : payload;
	const name = networkName(chosen.network);
	const scheme = chosen.scheme || 'exact';
	if (!name) return null;
	const list = version === 2 ? terms.v2.accepts : terms.v1.accepts;
	const req = list.find((r) => r.scheme === scheme && networkName(r.network) === name);
	return req ? { version, requirement: req } : null;
}

export class Facilitator {
	constructor(url = DEFAULT_FACILITATOR, { fetch: f, headers = {}, ttlMs = 10 * 60 * 1000 } = {}) {
		this.url = String(url).replace(/\/+$/, '');
		// Bound: calling a stored bare `fetch` with another receiver throws "Illegal invocation" in workerd.
		this._fetch = f ? (...a) => f(...a) : (...a) => fetch(...a);
		this.headers = headers;
		this.ttlMs = ttlMs;
		this._supported = null;
		this._at = 0;
	}

	/** network name → extra (feePayer etc.) for networks the facilitator settles with `exact`; null if unreachable. */
	async supported() {
		if (this._supported && Date.now() - this._at < this.ttlMs) return this._supported;
		try {
			const r = await this._fetch(`${this.url}/supported`, { headers: { accept: 'application/json', ...this.headers } });
			if (!r.ok) return null;
			const body = await r.json();
			const map = {};
			for (const k of body?.kinds || []) {
				if (k.scheme !== 'exact') continue;
				const name = networkName(k.network);
				if (!name) continue;
				const extra = { ...(k.extra || {}) };
				// Blockhashes are per-request data, not terms; the client fetches its own.
				delete extra.recentBlockhash;
				delete extra.lastValidBlockHeight;
				map[name] = { ...(map[name] || {}), ...extra };
			}
			this._supported = map;
			this._at = Date.now();
			return map;
		} catch {
			return null; // failures are not cached
		}
	}

	async verify(version, paymentPayload, paymentRequirements) {
		return this._post('verify', version, paymentPayload, paymentRequirements, (status, detail) => ({
			isValid: false,
			invalidReason: `facilitator /verify HTTP ${status}${detail ? `: ${detail}` : ''}`,
		}));
	}

	async settle(version, paymentPayload, paymentRequirements) {
		return this._post('settle', version, paymentPayload, paymentRequirements, (status, detail) => ({
			success: false,
			errorReason: `facilitator /settle HTTP ${status}${detail ? `: ${detail}` : ''}`,
		}));
	}

	async _post(route, version, paymentPayload, paymentRequirements, onError) {
		let r;
		try {
			r = await this._fetch(`${this.url}/${route}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json', ...this.headers },
				body: JSON.stringify({ x402Version: version, paymentPayload, paymentRequirements }),
			});
		} catch (e) {
			return onError(0, `unreachable (${e?.message || e})`);
		}
		if (!r.ok) return onError(r.status, (await r.text().catch(() => '')).slice(0, 300));
		return r.json();
	}
}
