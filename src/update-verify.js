'use strict';

// Checks that an update really comes from MycoBridge. Every file of a release (the app's installer, the bot's zip)
// is signed with a private key that only MycoBridge's owner has, and never leaves their computer. Anyone can check
// a signature with the public key below, but nobody can make one without the private key: a changed or fake
// download is refused, even if it comes from the right GitHub page.
//
// What is signed is the file's name, its version and its SHA-256, so an old (signed) file can't be passed off as
// a newer one either.
const crypto = require('crypto');

const PUBLIC_KEY = crypto.createPublicKey({
  key: Buffer.from('MCowBQYDK2VwAyEAUUeA9zrl3WtHBuWolpyA5H6HA/IUfA3bZtD/V2Ut72w=', 'base64'),
  format: 'der',
  type: 'spki',
});

const VERSION_RE = /^\d{1,4}(\.\d{1,4}){1,3}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

// The names a release's files have. They never change, so older bots and apps can always find newer files.
const assetNames = (version) => ({
  installer: `MycoBridge-Guild-Host-Setup-${version}.exe`,
  zip: `mycobridge-guild-host-${version}-source.zip`,
});

function signedText(name, version, bytes) {
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  return Buffer.from(`MycoBridge Guild Host update\n${name}\n${version}\n${sha}\n`, 'utf8');
}

// True only when sigText is a valid signature of exactly this file, name and version.
function verify(bytes, sigText, name, version) {
  if (!Buffer.isBuffer(bytes) || !NAME_RE.test(String(name)) || !VERSION_RE.test(String(version))) return false;
  const sig = Buffer.from(String(sigText || '').trim(), 'base64');
  if (sig.length !== 64) return false;
  try {
    return crypto.verify(null, signedText(name, version, bytes), PUBLIC_KEY, sig);
  } catch {
    return false;
  }
}

// Used only by the release tool, on the owner's computer, with the private key file.
function sign(bytes, name, version, privateKeyPem) {
  return crypto.sign(null, signedText(name, version, bytes), crypto.createPrivateKey(privateKeyPem)).toString('base64');
}

module.exports = { verify, sign, assetNames, VERSION_RE };
