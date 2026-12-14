/**
 * src/routes/schemas/shared-primitives.mjs
 *
 * Layer-5a zero-import Fastify `fast-json-stringify` JSON Schema building blocks
 * shared across all compiled response-schema modules and route plugins.
 */

export const BOOL = { type: 'boolean' };
export const STR = { type: 'string' };
export const INT = { type: 'integer' };
export const NUM = { type: 'number' };

export const NULLABLE_STR = { type: ['string', 'null'] };
export const NULLABLE_NUM = { type: ['number', 'null'] };
export const NULLABLE_INT = { type: ['integer', 'null'] };
export const NULLABLE_BOOL = { type: ['boolean', 'null'] };

export const STR_ARRAY = { type: 'array', items: STR };
export const NULLABLE_STR_ARRAY = { type: ['array', 'null'], items: STR };
export const NULLABLE_INT_ARRAY = { type: ['array', 'null'], items: INT };

export const FLEX_OBJ = { type: ['object', 'null'], additionalProperties: true };
export const OPEN_OBJ_ARRAY = { type: 'array', items: { type: 'object', additionalProperties: true } };
export const FLEX_OBJ_ARRAY = { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } };

/**
 * Expands a list of property names that share the exact same schema object.
 */
export function propsOf(schema, keys) {
  const out = {};
  for (const key of keys) out[key] = schema;
  return out;
}

export function openObject(properties, { nullable = false } = {}) {
  return {
    type: nullable ? ['object', 'null'] : 'object',
    additionalProperties: true,
    properties
  };
}

export function closedObject(properties, { nullable = false } = {}) {
  return {
    type: nullable ? ['object', 'null'] : 'object',
    additionalProperties: false,
    properties
  };
}

export function openArrayOf(properties, { nullable = false } = {}) {
  return {
    type: nullable ? ['array', 'null'] : 'array',
    items: openObject(properties)
  };
}

export function closedArrayOf(properties, { nullable = false } = {}) {
  return {
    type: nullable ? ['array', 'null'] : 'array',
    items: closedObject(properties)
  };
}

export const PAGINATION_META_PROPERTIES = {
  page: NULLABLE_INT,
  limit: NULLABLE_INT,
  total: NULLABLE_INT,
  total_pages: NULLABLE_INT
};

export const WORKSPACE_ID_INT_PROP = { workspace_id: INT };

export const API_ERROR_RESPONSE_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_STR, ['error', 'message', 'host', 'reason', 'hint']),
  retry_after: NULLABLE_NUM,
  retry_after_seconds: NULLABLE_INT,
  degraded: NULLABLE_BOOL
});

export const API_ERROR_RESPONSES = {
  400: API_ERROR_RESPONSE_SCHEMA,
  401: API_ERROR_RESPONSE_SCHEMA,
  403: API_ERROR_RESPONSE_SCHEMA,
  404: API_ERROR_RESPONSE_SCHEMA,
  409: API_ERROR_RESPONSE_SCHEMA,
  429: API_ERROR_RESPONSE_SCHEMA,
  500: API_ERROR_RESPONSE_SCHEMA,
  503: API_ERROR_RESPONSE_SCHEMA
};

/**
 * Wraps a compiled 200 response schema with the standard 8-code error envelope map.
 */
export function buildOkResponseSchema(okSchema) {
  return {
    schema: {
      response: {
        200: okSchema,
        ...API_ERROR_RESPONSES
      }
    }
  };
}
