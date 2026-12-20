'use strict';

/** Detect an explicit structured tool failure without treating arbitrary text as failure. */
function parseStructuredResult(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text[0] !== '{' || text.length > 2_000_000) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isExplicitFailure(value) {
  const parsed = parseStructuredResult(value);
  return !!(parsed && (parsed.ok === false || parsed.success === false));
}

module.exports = { parseStructuredResult, isExplicitFailure };
