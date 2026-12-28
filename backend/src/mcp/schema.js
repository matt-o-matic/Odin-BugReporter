// Validates tool and event arguments against the subset of JSON Schema the catalog uses:
// object, string, integer, boolean, array, null, enum, length and range limits, pattern,
// required, and additionalProperties: false. Returns an error message, or null when valid.
export function validate(schema, value, path = "arguments") {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const kind =
    value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (!types.includes(kind) && !(kind === "integer" && types.includes("number")))
    return `${path} must be ${types.join(" or ")}.`;
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(", ")}.`;
  if (kind === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short.`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is too long.`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${path} has an invalid format.`;
    if (schema.format === "date-time" && !Number.isFinite(Date.parse(value))) return `${path} must be a date and time.`;
  }
  if (kind === "integer" || kind === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}.`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}.`;
  }
  if (kind === "array") {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} has too many items.`;
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} has too few items.`;
    for (const [index, item] of value.entries()) {
      const problem = validate(schema.items, item, `${path}[${index}]`);
      if (problem) return problem;
    }
  }
  if (kind === "object") {
    for (const key of schema.required || []) if (value[key] === undefined) return `${path}.${key} is required.`;
    for (const [key, item] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (!property) {
        if (schema.additionalProperties === false) return `${path}.${key} is not supported.`;
        continue;
      }
      if (item === undefined) continue;
      const problem = validate(property, item, `${path}.${key}`);
      if (problem) return problem;
    }
  }
  return null;
}
