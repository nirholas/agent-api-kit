import { defineServer, ToolError } from '../src/index.js';

export const def = defineServer({
	name: 'kit-fixture',
	title: 'Kit Fixture',
	version: '1.2.3',
	description: 'Fixture server for agent-api-kit tests.',
	instructions: 'Use add for sums.',
	repository: 'https://github.com/nirholas/agent-api-kit',
	npm: '@nirholas/agent-api-kit',
	tools: [
		{
			name: 'add',
			title: 'Add',
			description: 'Add two numbers.',
			inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number', default: 1 } }, required: ['a'], additionalProperties: false },
			outputSchema: { type: 'object', properties: { sum: { type: 'number' } }, required: ['sum'] },
			annotations: { readOnlyHint: true },
			handler: ({ a, b }) => ({ sum: a + b }),
		},
		{
			name: 'premium',
			description: 'A priced tool.',
			price: '$0.01',
			inputSchema: { type: 'object', properties: { fail: { type: 'boolean', default: false } } },
			handler: ({ fail }, ctx) => {
				if (fail) throw new ToolError('asked to fail');
				return { ok: true, auth: ctx.auth?.type };
			},
		},
	],
	resources: [{ uri: 'fixture://readme', name: 'readme', mimeType: 'text/plain', read: () => 'hello' }],
	prompts: [{ name: 'greet', description: 'Greet', arguments: [{ name: 'who', required: true }], render: ({ who }) => [{ role: 'user', content: { type: 'text', text: `Hi ${who}` } }] }],
});
