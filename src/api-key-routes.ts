import { Router, Request, Response } from 'express';
import { db } from './db.js';
import { generateApiKey, requireAuth } from './auth.js';
import { toIsoUtc } from './time.js';

const router = Router();

router.get('/', requireAuth, (req: Request, res: Response) => {
  try {
    const keys = db.prepare(
      'SELECT id, key_prefix, name, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC'
    ).all(req.user!.userId) as any[];

    res.status(200).json({
      keys: keys.map(k => ({
        ...k,
        created_at: toIsoUtc(k.created_at),
        last_used_at: toIsoUtc(k.last_used_at),
      })),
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

    // Only store the hash and a non-secret prefix; never persist the raw key.
    db.prepare(
      'INSERT INTO api_keys (user_id, key_hash, key_prefix, name) VALUES (?, ?, ?, ?)'
    ).run(req.user!.userId, keyHash, keyPrefix, name.trim());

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
