'use strict';
const path = require('path');

// Small documents/books should never inherit the long ceiling used by APK/large archives.
function totalTimeoutForName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (['.epub', '.mobi', '.azw3'].includes(ext)) return 3 * 60 * 1000;
  if (ext === '.pdf') return 5 * 60 * 1000;
  return 10 * 60 * 1000;
}

module.exports = { totalTimeoutForName };
