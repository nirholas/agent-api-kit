// Transport-independent Model Context Protocol server core (JSON-RPC 2.0).
// Used by the stdio transport (src/stdio.js) and the Streamable HTTP endpoint
// of the Worker (src/worker.js). Implements initialize, ping, tools,
// resources, resource templates and prompts.

import { validate, withDefaults } from './validate.js';

export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_VERSION = SUPPORTED_VERSIONS[0];
// outputSchema and structuredContent exist from this version on; older clients get neither.
export const STRUCTURED_FROM = '2025-06-18';
const isStructured = (v) => !v || v >= STRUCTURED_FROM; // ISO dates compare as strings

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const RESOURCE_NOT_FOUND = -32002;

export class McpError extends Error {
	constructor(code, message, data) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

/** An error whose message is safe to show to callers. */
export class ToolError extends Error {
	constructor(message, data) {
		super(message);
		this.expose = true;
		this.data = data;
	}
}

/** Turn whatever a tool handler returned into an MCP CallToolResult. */
export function toCallResult(value) {
	if (value && typeof value === 'object' && Array.isArray(value.content) && !('data' in value)) return value; // already a result
	let data = value;
	let text;
	if (value && typeof value === 'object' && ('data' in value || 'text' in value) && Object.keys(value).every((k) => k === 'data' || k === 'text')) {
		data = value.data;
		text = value.text;
	}
	if (text === undefined) text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 2);
	const out = { content: [{ type: 'text', text }] };
	if (data && typeof data === 'object' && !Array.isArray(data)) out.structuredContent = data;
	else if (Array.isArray(data)) out.structuredContent = { items: data };
	return out;
}

export const errorResult = (message, extra = {}) => ({ isError: true, content: [{ type: 'text', text: message }], ...extra });

/**
 * @param {object} def  server definition (see README: defineServer)
 * @param {object} [hooks]
 * @param {(tool, args, ctx, msg) => Promise<{deny?: object, finalize?: (result) => Promise<object>, auth?: object}>} [hooks.authorize]
 * @param {(tool) => object|undefined} [hooks.toolMeta]  extra `_meta` for tools/list entries
 */
export function createMcp(def, hooks = {}) {
	const tools = def.tools || [];
	const resources = def.resources || [];
	const resourceTemplates = def.resourceTemplates || [];
	const prompts = def.prompts || [];
	const toolMap = new Map(tools.map((t) => [t.name, t]));
	const promptMap = new Map(prompts.map((p) => [p.name, p]));
	// Negotiated version of a long-lived session (stdio). Over HTTP each request
	// carries it in ctx.protocolVersion (the MCP-Protocol-Version header) instead.
	let negotiated = null;
	const versionOf = (ctx) => ctx?.protocolVersion || negotiated || LATEST_VERSION;
	const stripStructured = (result, ctx) => {
		if (isStructured(versionOf(ctx)) || !result || !('structuredContent' in result)) return result;
		const { structuredContent, ...rest } = result;
		return rest;
	};

	const handlers = {
		initialize(params = {}) {
			const protocolVersion = SUPPORTED_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LATEST_VERSION;
			negotiated = protocolVersion;
			const capabilities = {};
			if (tools.length) capabilities.tools = { listChanged: false };
			if (resources.length || resourceTemplates.length) capabilities.resources = { listChanged: false, subscribe: false };
			if (prompts.length) capabilities.prompts = { listChanged: false };
			return {
				protocolVersion,
				capabilities,
				serverInfo: {
					name: def.name,
					version: def.version,
					...(def.title ? { title: def.title } : {}),
					...(def.description ? { description: def.description } : {}),
					...(def.homepage ? { websiteUrl: def.homepage } : {}),
				},
				...(def.instructions ? { instructions: def.instructions } : {}),
			};
		},
		ping: () => ({}),
		'tools/list': (params, ctx) => ({
			tools: tools.map((t) => {
				const meta = hooks.toolMeta?.(t);
				return {
					name: t.name,
					...(t.title ? { title: t.title } : {}),
					description: t.description,
					inputSchema: t.inputSchema || { type: 'object', properties: {} },
					...(t.outputSchema && isStructured(versionOf(ctx)) ? { outputSchema: t.outputSchema } : {}),
					...(t.annotations ? { annotations: t.annotations } : {}),
					...(meta ? { _meta: meta } : {}),
				};
			}),
		}),
		async 'tools/call'(params = {}, ctx = {}, msg) {
			const tool = toolMap.get(params.name);
			if (!tool) throw new McpError(INVALID_PARAMS, `Unknown tool: ${params.name}`);
			const args = withDefaults(tool.inputSchema, params.arguments);
			const err = validate(tool.inputSchema || { type: 'object' }, args);
			if (err) return errorResult(`Invalid arguments: ${err}`);
			let gate = {};
			if (hooks.authorize) {
				gate = (await hooks.authorize(tool, args, ctx, msg)) || {};
				if (gate.deny) return stripStructured(gate.deny, ctx);
			}
			let result;
			try {
				result = toCallResult(await tool.handler(args, { ...ctx, auth: gate.auth || ctx.auth }));
			} catch (e) {
				result = errorResult(e instanceof McpError || e?.expose ? e.message : `Error: ${e?.message || e}`);
			}
			return stripStructured(gate.finalize ? await gate.finalize(result) : result, ctx);
		},
		'resources/list': () => ({ resources: resources.map(({ read, ...meta }) => meta) }),
		'resources/templates/list': () => ({ resourceTemplates: resourceTemplates.map(({ match, read, ...meta }) => meta) }),
		async 'resources/read'(params = {}, ctx = {}) {
			const uri = params.uri;
			const fixed = resources.find((r) => r.uri === uri);
			if (fixed) return { contents: [{ uri, mimeType: fixed.mimeType, text: await fixed.read(ctx) }] };
			for (const t of resourceTemplates) {
				const m = t.match(uri);
				if (m) return { contents: [{ uri, mimeType: t.mimeType, text: await t.read(m, ctx) }] };
			}
			throw new McpError(RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
		},
		'prompts/list': () => ({
			prompts: prompts.map(({ name, title, description, arguments: a }) => ({ name, ...(title ? { title } : {}), description, arguments: a || [] })),
		}),
		async 'prompts/get'(params = {}, ctx = {}) {
			const p = promptMap.get(params.name);
			if (!p) throw new McpError(INVALID_PARAMS, `Unknown prompt: ${params.name}`);
			const args = params.arguments || {};
			for (const a of p.arguments || []) if (a.required && !args[a.name]) throw new McpError(INVALID_PARAMS, `Missing prompt argument: ${a.name}`);
			return { description: p.description, messages: await p.render(args, ctx) };
		},
	};

	/** Handle one JSON-RPC message. Returns the response, or null for notifications. */
	async function handle(msg, ctx = {}) {
		if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
			return { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'Invalid Request' } };
		}
		const isRequest = 'id' in msg && msg.id !== null && typeof msg.method === 'string';
		if (!isRequest) return null; // notifications and stray responses need no reply
		const fn = handlers[msg.method];
		if (!fn) return { jsonrpc: '2.0', id: msg.id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${msg.method}` } };
		try {
			return { jsonrpc: '2.0', id: msg.id, result: await fn(msg.params, ctx, msg) };
		} catch (e) {
			const code = e instanceof McpError ? e.code : INTERNAL_ERROR;
			const message = e instanceof McpError ? e.message : 'Internal error';
			return { jsonrpc: '2.0', id: msg.id, error: { code, message, ...(e?.data !== undefined ? { data: e.data } : {}) } };
		}
	}

	/** Handle a parsed body that may be a batch. Returns a response, an array, or null. */
	async function handleBody(body, ctx) {
		if (Array.isArray(body)) {
			if (!body.length) return { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'Invalid Request' } };
			const out = (await Promise.all(body.map((m) => handle(m, ctx)))).filter(Boolean);
			return out.length ? out : null;
		}
		return handle(body, ctx);
	}

	return { handle, handleBody, tools, toolMap };
}
