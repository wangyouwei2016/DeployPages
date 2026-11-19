import { db } from './db.js';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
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

// Backend apps: stateless containers deployed to Kubernetes
const appColumns: Array<[string, string]> = [
  ['kind', `TEXT NOT NULL DEFAULT 'static'`],
  ['desired_state', `TEXT NOT NULL DEFAULT 'none'`],   // none|running|stopped|deleted
  ['backend_status', `TEXT NOT NULL DEFAULT 'none'`],  // none|deploying|running|stopped|failed|deleting
  ['active_deployment_id', 'INTEGER'],
  ['generation', 'INTEGER NOT NULL DEFAULT 0'],
  ['node_port', 'INTEGER'],
  ['runtime_config', 'TEXT'],
  ['git_url', 'TEXT'],
  ['git_branch', 'TEXT'],
  ['dockerfile_path', 'TEXT'],
  ['git_username', 'TEXT'],
  ['git_secret', 'TEXT'], // AES-GCM encrypted Git password; platform never stores plaintext
  ['ci_status', `TEXT NOT NULL DEFAULT 'idle'`], // idle|queued|building|success|failed
  ['ci_build_url', 'TEXT'],
  ['ci_error', 'TEXT'],
  ['ci_updated_at', 'TEXT'],
  ['publish_progress', 'TEXT'],
  ['project_config_revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['app_identity', 'TEXT'],
  ['env_confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ['volume_config', 'TEXT'], // JSON: { enabled, sizeGi, mountPath }; null = storage disabled
];
for (const [column, definition] of appColumns) {
  addColumnIfMissing('apps', column, definition);
}

// Never infer ownership of legacy numeric-ID Secrets. Existing apps must confirm env anew.
export function migrateBackendAppIdentities(database: Database = db): void {
  database.transaction(() => {
    const rows = database.prepare("SELECT id FROM apps WHERE kind = 'backend' AND app_identity IS NULL")
      .all() as Array<{ id: number }>;
    const update = database.prepare('UPDATE apps SET app_identity = ?, env_confirmed = 0 WHERE id = ?');
    for (const { id } of rows) update.run(randomUUID(), id);
  })();
}
migrateBackendAppIdentities();
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_apps_identity ON apps(app_identity)');

db.exec(`
  CREATE TABLE IF NOT EXISTS deployments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL,
    deployment_number INTEGER NOT NULL,
    image_ref TEXT NOT NULL,
    image_digest TEXT NOT NULL,
    config_snapshot TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    node_port INTEGER,
    k8s_generation INTEGER,
    failure_reason TEXT,
    created_by INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT,
    UNIQUE(app_id, deployment_number),
    FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
  )
`);

db.exec(`CREATE INDEX IF NOT EXISTS idx_deployments_app_id ON deployments(app_id)`);

const deploymentColumns: Array<[string, string]> = [
  ['git_commit', 'TEXT'],
  ['build_url', 'TEXT'],
];
for (const [column, definition] of deploymentColumns) {
  try {
    db.exec(`ALTER TABLE deployments ADD COLUMN ${column} ${definition}`);
  } catch (e: any) {
    if (!e.message.includes('duplicate column name')) {
      throw e;
    }
  }
}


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

// Create api_keys table. Note: key_value is intentionally NOT stored — only the
// hash (key_hash) and a non-secret prefix (key_prefix) are persisted. The raw key
// is returned to the user exactly once at creation time and never retrievable.
db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_hash TEXT UNIQUE NOT NULL,
    key_prefix TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`);

// Legacy column from older schemas; kept only so existing databases keep loading.
// New writes never populate it. Safe to drop manually once all environments are upgraded.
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
