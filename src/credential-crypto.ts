import crypto from 'crypto';
import { config } from './config.js';
import { BackendError } from './backend-service.js';

const FORMAT_VERSION = 'v1';

function loadKey(): Buffer {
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
  return key;
}

export function isCredentialEncryptionConfigured(): boolean {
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
