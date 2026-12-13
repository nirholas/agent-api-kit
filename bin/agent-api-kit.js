#!/usr/bin/env node
// agent-api-kit CLI
//   agent-api-kit keys create <base-url> [--label L] [--services a,b|*]   (needs ADMIN_TOKEN)
//   agent-api-kit keys list   <base-url>
//   agent-api-kit keys revoke <base-url> <id>
//   agent-api-kit proxy <base-url>      stdio MCP bridge to <base-url>/mcp (AGENT_API_KEY optional)
//   agent-api-kit check <base-url>      health, tools and x402 terms of a deployment

import { proxyStdio } from '../src/stdio.js';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < rest.length; i++) {
	if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? true : rest[++i];
	else pos.push(rest[i]);
}
const base = (u) => {
	if (!u) usage();
	return u.replace(/\/+$/, '').replace(/\/mcp$/, '');
};
function usage() {
	console.error(`usage:
  agent-api-kit keys create <base-url> [--label L] [--services a,b|*]
  agent-api-kit keys list <base-url>
  agent-api-kit keys revoke <base-url> <id>
  agent-api-kit proxy <base-url>
  agent-api-kit check <base-url>
env: ADMIN_TOKEN (keys), AGENT_API_KEY (proxy)`);
	process.exit(2);
}
async function admin(method, url, body) {
	const token = process.env.ADMIN_TOKEN;
	if (!token) {
		console.error('ADMIN_TOKEN is not set');
		process.exit(2);
	}
	const r = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
	const out = await r.json().catch(() => ({}));
	if (!r.ok) {
		console.error(`HTTP ${r.status}: ${out.error || ''}`);
		process.exit(1);
	}
	return out;
}

if (cmd === 'keys') {
	const [sub, url, id] = pos;
	const b = base(url);
	if (sub === 'create') {
		const services = typeof flags.services === 'string' ? flags.services.split(',') : undefined;
		const k = await admin('POST', `${b}/admin/keys`, { label: flags.label || '', services });
		console.log(JSON.stringify(k, null, 2));
		console.error('Store the key now: it is not shown again.');
	} else if (sub === 'list') console.log(JSON.stringify(await admin('GET', `${b}/admin/keys`), null, 2));
	else if (sub === 'revoke' && id) console.log(JSON.stringify(await admin('DELETE', `${b}/admin/keys/${id}`)));
	else usage();
} else if (cmd === 'proxy') {
	proxyStdio({ url: `${base(pos[0])}/mcp`, apiKey: process.env.AGENT_API_KEY, name: 'agent-api-kit-proxy' });
} else if (cmd === 'check') {
	const b = base(pos[0]);
	const health = await fetch(`${b}/health`).then((r) => r.json());
	const tools = await fetch(`${b}/v1/tools`).then((r) => r.json());
	const x402 = await fetch(`${b}/.well-known/x402`).then((r) => r.json());
	console.log(JSON.stringify({ health, tools: tools.tools.map((t) => ({ name: t.name, price: t._meta?.['x402/price']?.amount || 'free' })), payTo: x402.payTo, facilitator: x402.facilitator }, null, 2));
} else usage();
