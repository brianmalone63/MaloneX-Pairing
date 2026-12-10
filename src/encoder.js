// Session ID encoder.
//
// Contract with MaloneX (inspect before changing anything here):
// MaloneX's auth/auth.js decoder accepts a SESSION value that is plain JSON,
// base64-of-JSON, or base64-of-gzip(JSON), and validates credentials
// structurally: obj.me || obj.signedIdentityKey || obj.noiseKey ||
// obj.signedPreKey. After decoding it writes Session/creds.json and the
// SQLite auth store migrates the folder on first boot.
//
// This service therefore emits exactly: base64( creds.json ) - plain base64,
// no gzip, no prefix. This is the smallest valid format (fits hosting panel
// env var limits) and is the same shape MaloneX has been receiving in
// production. Never log or store the emitted value.
import fs from 'fs';
import path from 'path';

export function looksLikeCreds(obj) {
  return !!obj && typeof obj === 'object'
    && !!(obj.me || obj.signedIdentityKey || obj.noiseKey || obj.signedPreKey);
}

// A paired session always carries the account identity; anything without it
// is still mid-handshake and must not be handed to the user.
export function looksRegistered(obj) {
  return looksLikeCreds(obj) && typeof obj.me?.id === 'string' && obj.me.id.includes('@');
}

export function readCredsFromFolder(folder) {
  const credsPath = path.join(folder, 'creds.json');
  try {
    const stat = fs.statSync(credsPath);
    if (stat.size < 100) return null; // placeholder/uninitialized file
    const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    return looksLikeCreds(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function encodeSessionId(credsObj) {
  if (!looksRegistered(credsObj)) {
    throw new Error('credentials are not a registered session');
  }
  return Buffer.from(JSON.stringify(credsObj), 'utf8').toString('base64');
}
