// Checks a value against the subset of JSON Schema that tool inputSchemas use:
// type (incl. arrays of types), required, properties, additionalProperties:false,
// items, enum, const, minimum, maximum, minLength, maxLength, pattern,
// minItems, maxItems. Returns an error string, or null when the value is valid.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function matchesType(t, value) {
	if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
	if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
	return typeOf(value) === t;
}

export function validate(schema, value, path = 'arguments') {
	if (!schema || typeof schema !== 'object') return null;
	const types = schema.type == null ? null : [].concat(schema.type);
	if (types && !types.some((t) => matchesType(t, value))) {
		return `${path} must be ${types.map((t) => (t === 'integer' ? 'an integer' : t === 'array' || t === 'object' ? `an ${t}` : `a ${t}`)).join(' or ')}`;
	}
	if ('const' in schema && value !== schema.const) return `${path} must be ${JSON.stringify(schema.const)}`;
	if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of: ${schema.enum.join(', ')}`;

	if (typeof value === 'string') {
		if (schema.minLength != null && value.length < schema.minLength) return `${path} must be at least ${schema.minLength} characters`;
		if (schema.maxLength != null && value.length > schema.maxLength) return `${path} must be at most ${schema.maxLength} characters`;
		if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return `${path} must match ${schema.pattern}`;
	}
	if (typeof value === 'number') {
		if (schema.minimum != null && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
		if (schema.maximum != null && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
	}
	if (Array.isArray(value)) {
		if (schema.minItems != null && value.length < schema.minItems) return `${path} must have at least ${schema.minItems} items`;
		if (schema.maxItems != null && value.length > schema.maxItems) return `${path} must have at most ${schema.maxItems} items`;
		if (schema.items) {
			for (let i = 0; i < value.length; i++) {
				const err = validate(schema.items, value[i], `${path}[${i}]`);
				if (err) return err;
			}
		}
	}
	if (typeOf(value) === 'object') {
		for (const key of schema.required || []) if (!(key in value)) return `${path}.${key} is required`;
		for (const [key, v] of Object.entries(value)) {
			const sub = schema.properties?.[key];
			if (!sub) {
				if (schema.additionalProperties === false) return `${path}.${key} is not a known argument`;
				if (typeof schema.additionalProperties === 'object') {
					const err = validate(schema.additionalProperties, v, `${path}.${key}`);
					if (err) return err;
				}
				continue;
			}
			const err = validate(sub, v, `${path}.${key}`);
			if (err) return err;
		}
	}
	return null;
}

/** Fills in schema defaults for missing top-level arguments. */
export function withDefaults(schema, args) {
	const out = { ...(args || {}) };
	for (const [key, sub] of Object.entries(schema?.properties || {})) {
		if (!(key in out) && sub && 'default' in sub) out[key] = sub.default;
	}
	return out;
}
