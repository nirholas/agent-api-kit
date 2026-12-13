// Minimal deployable example: `npx wrangler dev` from this folder.
import { defineServer, createWorker } from '../../src/index.js';

const def = defineServer({
	name: 'hello-agent-api',
	title: 'Hello Agent API',
	version: '0.1.0',
	description: 'Example agent-api-kit server with one free and one priced tool.',
	tools: [
		{
			name: 'echo',
			description: 'Echo a message back.',
			inputSchema: { type: 'object', properties: { message: { type: 'string', maxLength: 500 } }, required: ['message'] },
			annotations: { readOnlyHint: true },
			handler: ({ message }) => ({ message }),
		},
		{
			name: 'fortune',
			description: 'A fortune for one cent (x402).',
			price: '$0.01',
			inputSchema: { type: 'object', properties: {} },
			handler: () => ({ fortune: 'You will ship it today.' }),
		},
	],
});

export default createWorker(def);
