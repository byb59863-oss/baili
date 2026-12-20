// Server-side developer identity check. Never accept a client-supplied role flag.
'use strict';
function isDeveloperSession(sess, developerEmail, registeredUid) {
  if (!sess || !developerEmail || !registeredUid) return false;
  const email = String(sess.email || '').trim().toLowerCase();
  const expectedEmail = String(developerEmail || '').trim().toLowerCase();
  const uid = String(sess.sub || '');
  const expectedUid = String(registeredUid || '');
  return !!email && email === expectedEmail && !!uid && uid === expectedUid;
}
module.exports = { isDeveloperSession };
