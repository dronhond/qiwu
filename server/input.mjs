// Read application messages only after each route's byte limit and UTF-8 checks.
// Fields containing source code or prose remain opaque strings, never interpreted.
const reservedFields = new Set(['__proto__', 'constructor', 'prototype']);
export function parseRequestJSON(text, {objectRoot = true} = {}) {
  const data = JSON.parse(text);
  if (objectRoot && (!data || typeof data !== 'object' || Array.isArray(data))) {
    throw new SyntaxError('Expected a JSON object');
  }
  // JSON.parse does not recurse through a JS reviver. Bound subsequent tree walks.
  function check(value, depth) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new SyntaxError('Invalid number');
    if (!value || typeof value !== 'object') return;
    if (depth >= 32) throw new SyntaxError('JSON depth exceeded');
    if (Array.isArray(value)) {
      for (const item of value) check(item, depth + 1);
      return;
    }
    for (const key of Object.keys(value)) {
      if (reservedFields.has(key) || /[\u0000-\u001f\u007f]/u.test(key)) {
        throw new SyntaxError('Invalid message field');
      }
      check(value[key], depth + 1);
    }
  }
  check(data, 0);
  return data;
}
