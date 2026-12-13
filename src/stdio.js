// stdio transports for Node: newline-delimited JSON-RPC on stdin/stdout.
// Logs go to stderr only; stdout carries protocol messages and nothing else.
//
//   serveStdio(def)            run the tools locally (no auth, no payment)
//   proxyStdio({ url, ... })   forward every message to a hosted /mcp endpoint,
//                              adding an API key and/or x402 payment header

import { createMcp, PARSE_ERROR } from './protocol.js';

function lineLoop(onLine, name) {
	let buf = '';
	const pending = new Set();
	const write = (reply) => reply && process.stdout.write(`${JSON.stringify(reply)}\n`);
	const run = (line) => {
		if (!line.trim()) return;
		const p = Promise.resolve()
			.then(() => onLine(line))
			.then(write, (e) => process.stderr.write(`[${name}] ${e?.stack || e}\n`))
			.finally(() => pending.delete(p));
		pending.add(p);
	};
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (chunk) => {
		buf += chunk;
		let nl;
		while ((nl = buf.indexOf('\n')) !== -1) {
			const line = buf.slice(0, nl).replace(/\r$/, '');
			buf = buf.slice(nl + 1);
			run(line);
		}
	});
	// Closing stdin is the stdio shutdown signal: finish in-flight work, then exit.
	process.stdin.on('end', async () => {
		if (buf.trim()) run(buf);
		await Promise.allSettled([...pending]);
		process.exit(0);
	});
}

const parse = (line) => {
	try {
		return { ok: true, value: JSON.parse(line) };
	} catch {
		return { ok: false, error: { jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'Parse error' } } };
	}
};

/** Serve a definition's tools locally over stdio. `env` defaults to process.env. */
export function serveStdio(def, { env = process.env } = {}) {
	const mcp = createMcp(def);
	const ctx = { env, local: true, service: def.name, auth: { type: 'local' } };
	lineLoop(async (line) => {
		const p = parse(line);
		return p.ok ? mcp.handleBody(p.value, ctx) : p.error;
	}, def.name);
}

/**
 * Bridge stdio to a hosted Streamable HTTP MCP endpoint.
 * @param {object} o
 * @param {string} o.url        e.g. https://name.nirholas.workers.dev/mcp
 * @param {string} [o.apiKey]   sent as Authorization: Bearer
 * @param {string} [o.name]
 */
export function proxyStdio({ url, apiKey, name = 'mcp-proxy', headers = {} }) {
	lineLoop(async (line) => {
		const p = parse(line);
		if (!p.ok) return p.error;
		const r = await fetch(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
				...headers,
			},
			body: line,
		});
		if (r.status === 202) return null;
		const body = await r.text();
		if (!body.trim()) return null;
		try {
			return JSON.parse(body);
		} catch {
			const id = Array.isArray(p.value) ? null : (p.value?.id ?? null);
			return { jsonrpc: '2.0', id, error: { code: -32603, message: `Upstream HTTP ${r.status}: ${body.slice(0, 200)}` } };
		}
	}, name);
}
