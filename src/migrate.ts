import { db } from './db.js';

// Create users table
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// Create apps table
db.exec(`
  CREATE TABLE IF NOT EXISTS apps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    active_version_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`);

// Create versions table
db.exec(`
  CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL,
    version_number INTEGER NOT NULL,
    bundle_size INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
    UNIQUE(app_id, version_number)
  )
`);

// Create reserved_slugs table
db.exec(`
  CREATE TABLE IF NOT EXISTS reserved_slugs (
    slug TEXT PRIMARY KEY,
    reserved_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// Create index for faster lookups
db.exec(`CREATE INDEX IF NOT EXISTS idx_apps_user_id ON apps(user_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_apps_slug ON apps(slug)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_versions_app_id ON versions(app_id)`);

// Create sessions table
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    email TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`);

console.log('Database schema initialized');
