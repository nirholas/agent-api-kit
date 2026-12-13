import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function session(script) {
	const p = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
	let buf = '';
	const waiters = new Map();
	p.stdout.on('data', (c) => {
		buf += c;
		let nl;
		while ((nl = buf.indexOf('\n')) !== -1) {
			const msg = JSON.parse(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
			waiters.get(msg.id)?.(msg);
		}
	});
	let id = 0;
	return {
		call: (method, params) =>
			new Promise((resolve) => {
				const i = ++id;
				waiters.set(i, resolve);
				p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
			}),
		notify: (method) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`),
		close: () => new Promise((r) => { p.on('exit', r); p.stdin.end(); }),
	};
}

test('stdio server: handshake, tools, priced tool runs locally without payment', async () => {
	const s = session('./stdio-server.js');
	const init = await s.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
	assert.equal(init.result.serverInfo.name, 'kit-fixture');
	s.notify('notifications/initialized');
	const add = await s.call('tools/call', { name: 'add', arguments: { a: 40, b: 2 } });
	assert.equal(add.result.structuredContent.sum, 42);
	const prem = await s.call('tools/call', { name: 'premium', arguments: {} });
	assert.equal(prem.result.structuredContent.auth, 'local');
	const code = await s.close();
	assert.equal(code, 0);
});

test('stdio: an old client negotiates 2024-11-05 and gets no structured output', async () => {
	const s = session('./stdio-server.js');
	const init = await s.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'o', version: '0' } });
	assert.equal(init.result.protocolVersion, '2024-11-05');
	const list = await s.call('tools/list', {});
	assert.ok(list.result.tools.every((t) => !t.outputSchema));
	const add = await s.call('tools/call', { name: 'add', arguments: { a: 1 } });
	assert.equal(add.result.structuredContent, undefined);
	await s.close();
});
