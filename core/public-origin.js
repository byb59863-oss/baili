'use strict';

/**
 * Resolve the externally reachable base URL used by browser/preview workers.
 * Priority: explicit PREVIEW_ORIGIN, then SITE_URL, then local development URL.
 * Only absolute HTTP(S) origins are accepted; credentials and URL paths are discarded.
 */
function normalizeOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password) return '';
    return u.origin;
  } catch (_) {
    return '';
  }
}

function resolvePublicOrigin(previewOrigin, siteUrl, port) {
  return normalizeOrigin(previewOrigin) || normalizeOrigin(siteUrl) || ('http://127.0.0.1:' + (Number(port) > 0 ? Math.floor(Number(port)) : 3000));
}

module.exports = { normalizeOrigin, resolvePublicOrigin };
