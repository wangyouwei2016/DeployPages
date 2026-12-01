import { Router, Request, Response } from 'express';
import { db } from './db.js';
import { generateApiKey, requireAuth } from './auth.js';
import { toIsoUtc } from './time.js';
import { encryptPassword, decryptPassword, isCredentialEncryptionConfigured } from './credential-crypto.js';

const router = Router();

router.get('/', requireAuth, (req: Request, res: Response) => {
  try {
    const keys = db.prepare(
      'SELECT id, key_prefix, key_encrypted, name, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC'
    ).all(req.user!.userId) as Array<{ id: number; key_prefix: string; key_encrypted: string | null; name: string; created_at: string; last_used_at: string | null }>;

    // Only attempt decryption when the credential key is configured. Keys
    // created without an encryption key configured remain unrecoverable; in
    // that case the list still shows the prefix so the user can identify keys.
    const canDecrypt = isCredentialEncryptionConfigured();

    res.status(200).json({
      keys: keys.map(k => {
        let keyValue: string | null = null;
        if (canDecrypt && k.key_encrypted) {
          try {
            keyValue = decryptPassword(k.key_encrypted);
          } catch {
            keyValue = null;
          }
        }
        return {
          id: k.id,
          key_prefix: k.key_prefix,
          key_value: keyValue,
          name: k.name,
          created_at: toIsoUtc(k.created_at),
          last_used_at: toIsoUtc(k.last_used_at),
        };
      }),
    });
  } catch (error) {
    console.error('List API keys error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/', requireAuth, (req: Request, res: Response) => {
  try {
    const { name } = req.body ?? {};

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    const { rawKey, keyHash, keyPrefix } = generateApiKey();

    // Store the hash for auth lookup, plus an AES-256-GCM encryption of the raw
    // key so it can be shown again later without keeping it in plaintext.
    const keyEncrypted = isCredentialEncryptionConfigured() ? encryptPassword(rawKey) : null;

    db.prepare(
      'INSERT INTO api_keys (user_id, key_hash, key_prefix, key_encrypted, name) VALUES (?, ?, ?, ?, ?)'
    ).run(req.user!.userId, keyHash, keyPrefix, keyEncrypted, name.trim());

    res.status(201).json({
      key: rawKey,
      name: name.trim(),
      prefix: keyPrefix,
    });
  } catch (error) {
    console.error('Create API key error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', requireAuth, (req: Request, res: Response) => {
  try {
    const keyId = parseInt(req.params.id, 10);
    if (isNaN(keyId)) {
      res.status(400).json({ error: 'Invalid key ID' });
      return;
    }

    const key = db.prepare(
      'SELECT id, user_id FROM api_keys WHERE id = ?'
    ).get(keyId) as { id: number; user_id: number } | undefined;

    if (!key) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }

    if (key.user_id !== req.user!.userId) {
      res.status(403).json({ error: 'Not authorized to delete this key' });
      return;
    }

    db.prepare('DELETE FROM api_keys WHERE id = ?').run(keyId);
    res.status(200).json({ message: 'API key revoked' });
  } catch (error) {
    console.error('Delete API key error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as apiKeyRouter };
