import crypto from 'crypto';
import { config } from './config.js';
import { BackendError } from './backend-service.js';

const FORMAT_VERSION = 'v1';

// Cache the derived key: it comes from static config and never changes at
// runtime, so re-deriving it (regex test + Buffer allocation) on every
// encrypt/decrypt call is wasted work under load.
let cachedKey: Buffer | null = null;
let keyChecked = false;

function loadKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = config.backend.build.credentialKey.trim();
  if (!raw) {
    throw new BackendError(503, 'BACKEND_CREDENTIAL_KEY is not configured');
  }
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new BackendError(
      503,
      'BACKEND_CREDENTIAL_KEY must be 32 bytes (64 hex characters or base64)',
    );
  }
  cachedKey = key;
  return key;
}

export function isCredentialEncryptionConfigured(): boolean {
  if (keyChecked) return cachedKey !== null;
  keyChecked = true;
  try {
    loadKey();
    return true;
  } catch {
    return false;
  }
}

export function encryptPassword(plain: string): string {
  const key = loadKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    FORMAT_VERSION,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptPassword(payload: string): string {
  const key = loadKey();
  // Guard against empty/whitespace payloads: split(':') on '' yields [''],
  // which would produce a misleading version mismatch. Validate the input shape
  // first so callers get a clear error.
  if (typeof payload !== 'string' || payload.trim() === '') {
    throw new BackendError(409, 'Saved Git credential is unreadable; re-enter the password');
  }
  const [version, ivText, tagText, dataText] = payload.split(':');
  if (version !== FORMAT_VERSION || !ivText || !tagText || !dataText) {
    throw new BackendError(409, 'Saved Git credential is unreadable; re-enter the password');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivText, 'base64'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataText, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new BackendError(409, 'Saved Git credential is unreadable; re-enter the password');
  }
}
