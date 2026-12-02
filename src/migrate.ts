import { db } from './db.js';
import bcrypt from 'bcryptjs';
import { config } from './config.js';

// Add a column to a table, ignoring the "duplicate column name" error that
// SQLite returns when the column already exists. Match on both the SQLite
// error code (when available) and a substring of the message so the migration
// is robust across SQLite versions/locales rather than relying on exact text.
function addColumnIfMissing(table: string, column: string, definition: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (e: any) {
    const isDuplicate = e?.code === 'SQLITE_ERROR' && /duplicate column name/i.test(e.message ?? '');
    if (!isDuplicate) throw e;
  }
}

// Create users table
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// Add is_admin column if it doesn't exist
addColumnIfMissing('users', 'is_admin', 'INTEGER DEFAULT 0');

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

// Drop the legacy reserved_slugs table (slugs are now reusable after deletion)
db.exec(`DROP TABLE IF EXISTS reserved_slugs`);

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

// Create api_keys table. The raw key is stored encrypted (key_encrypted) using
// AES-256-GCM with BACKEND_CREDENTIAL_KEY, so it can be recovered for display
// without keeping it in plaintext. key_hash (SHA-256) is used for auth lookup.
db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_hash TEXT UNIQUE NOT NULL,
    key_prefix TEXT NOT NULL,
    key_encrypted TEXT,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`);

// key_encrypted column for databases created before this change.
addColumnIfMissing('api_keys', 'key_encrypted', 'TEXT');
// Legacy key_value column from older plaintext schemas; kept only so existing
// databases keep loading. New writes never populate it.
addColumnIfMissing('api_keys', 'key_value', "TEXT NOT NULL DEFAULT ''");

db.exec(`CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys(key_hash)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id)`);

// Create default admin user if no admin exists.
// In production the password must be provided via ADMIN_PASSWORD; in development
// a weak default is used only for local convenience. The password is never logged.
const adminExists = db.prepare('SELECT COUNT(*) as count FROM users WHERE is_admin = 1').get() as any;
if (adminExists.count === 0) {
  const adminEmail = process.env.ADMIN_EMAIL || 'admin@example.com';
  const adminPassword = process.env.ADMIN_PASSWORD || (config.env === 'production' ? '' : 'admin123');
  if (config.env === 'production' && !adminPassword) {
    console.error('No admin user exists and ADMIN_PASSWORD is not set. Skipping default admin creation.');
  } else {
    const passwordHash = bcrypt.hashSync(adminPassword, 10);
    try {
      db.prepare('INSERT INTO users (email, password_hash, is_admin) VALUES (?, ?, 1)')
        .run(adminEmail, passwordHash);
      console.log(`Default admin user created: ${adminEmail}. Set ADMIN_PASSWORD env to change the password.`);
    } catch (e: any) {
      // User might already exist without is_admin flag
      if (e.message.includes('UNIQUE constraint failed')) {
        db.prepare('UPDATE users SET is_admin = 1 WHERE email = ?').run(adminEmail);
        console.log(`Existing user ${adminEmail} promoted to admin`);
      } else {
        throw e;
      }
    }
  }
}

console.log('Database schema initialized');
