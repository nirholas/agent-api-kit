// Per-service x402 gate: builds terms for a priced tool, reads a payment from a
// request or MCP message, verifies it, and settles it after the work is done.

import { Facilitator, buildTerms, decodeHeader, matchRequirement, toAtomicAmount, toDollars, DEFAULT_FACILITATOR } from './x402.js';

export function payToFromEnv(env) {
	const payTo = {};
	if (env.PAYTO_BASE) payTo.base = env.PAYTO_BASE;
	if (env.PAYTO_SOLANA) payTo.solana = env.PAYTO_SOLANA;
	if (env.X402_TESTNET === 'true') {
		if (payTo.base) payTo['base-sepolia'] = payTo.base;
		if (payTo.solana) payTo['solana-devnet'] = payTo.solana;
		delete payTo.base;
		delete payTo.solana;
	}
	return payTo;
}

export function priceOf(tool, env) {
	if (env?.PRICES) {
		try {
			const o = typeof env.PRICES === 'string' ? JSON.parse(env.PRICES) : env.PRICES;
			if (tool.name in o) return o[tool.name] || null;
		} catch {
			/* ignore a malformed override */
		}
	}
	return tool.price || null;
}

export const toolUrl = (origin, tool) => `${origin}/v1/tools/${encodeURIComponent(tool.name)}`;

const facilitators = new Map();
function facilitatorFor(env) {
	const url = env.FACILITATOR_URL || DEFAULT_FACILITATOR;
	if (!facilitators.has(url)) facilitators.set(url, new Facilitator(url));
	return facilitators.get(url);
}

/** Terms for a priced tool, or null when the tool is free or nothing can receive payment. */
export async function termsFor(tool, env, origin) {
	const price = priceOf(tool, env);
	if (!price) return null;
	let payTo = payToFromEnv(env);
	if (!Object.keys(payTo).length) return null;
	const supported = await facilitatorFor(env).supported();
	if (supported) {
		const kept = Object.fromEntries(Object.entries(payTo).filter(([n]) => n in supported));
		if (Object.keys(kept).length) payTo = kept;
	}
	const terms = buildTerms({
		payTo,
		price,
		resource: toolUrl(origin, tool),
		description: `${tool.title || tool.name}: ${String(tool.description || '').split('\n')[0].slice(0, 200)}`,
		extras: supported || {},
	});
	if (!terms.v1.accepts.length) return null;
	const message = `Payment required: ${tool.name} costs $${toDollars(toAtomicAmount(price))} USDC`;
	terms.v1.error = message;
	terms.v2.error = message;
	terms.price = price;
	return terms;
}

/** A payment payload attached to an MCP message or HTTP request, or null. */
export function readPayment(request, msg) {
	const meta = msg?.params?._meta?.['x402/payment'];
	if (meta && typeof meta === 'object') return meta;
	if (typeof meta === 'string') return decodeHeader(meta);
	return decodeHeader(request.headers.get('payment-signature')) || decodeHeader(request.headers.get('x-payment'));
}

/** Verify a payload against terms. */
export async function verifyPayment(env, terms, payload) {
	const match = matchRequirement(terms, payload);
	if (!match) return { ok: false, reason: 'Payment names a network or scheme this resource does not accept' };
	const v = await facilitatorFor(env).verify(match.version, payload, match.requirement);
	if (!v?.isValid) return { ok: false, reason: v?.invalidReason || 'Payment could not be verified' };
	return { ok: true, payer: v.payer, version: match.version, requirement: match.requirement, payload };
}

export async function settlePayment(env, verified) {
	return facilitatorFor(env).settle(verified.version, verified.payload, verified.requirement);
}
