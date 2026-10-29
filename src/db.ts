import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { config } from './config.js';
import { mkdirSync } from 'fs';
import { dirname } from 'path';

// Ensure data directory exists
mkdirSync(dirname(config.database.path), { recursive: true });

const db: DatabaseType = new Database(config.database.path);

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export { db };
