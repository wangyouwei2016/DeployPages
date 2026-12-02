import dotenv from 'dotenv';

dotenv.config();

/**
 * Parse an integer environment variable, falling back to `fallback` when the
 * value is missing or non-numeric. Prevents NaN from silently propagating into
 * config (e.g. `Math.max(1, NaN) === NaN`, which defeats minimum guards).
 */
function parseIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseIntEnv(process.env.PORT, 3000),
  database: {
    path: process.env.DATABASE_PATH || './data/platform.db',
  },
  sites: {
    root: process.env.SITES_ROOT || '/var/www/sites',
  },
  domains: {
    console: process.env.CONSOLE_DOMAIN || 'console.example.com',
    site: process.env.SITE_DOMAIN || 'apps.example.net',
  },
  session: {
    secret: process.env.SESSION_SECRET || 'change-this-in-production',
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  },
  quota: {
    maxAppsPerUser: parseIntEnv(process.env.MAX_APPS_PER_USER, 10),
    maxDiskBytesPerUser: parseIntEnv(process.env.MAX_DISK_BYTES_PER_USER, 2 * 1024 * 1024 * 1024), // 2GB
    maxDiskBytesTotal: parseIntEnv(process.env.MAX_DISK_BYTES_TOTAL, 30 * 1024 * 1024 * 1024), // 30GB
  },
  security: {
    credentialKey: process.env.CREDENTIAL_KEY || process.env.BACKEND_CREDENTIAL_KEY || '',
  },
  nginx: {
    statusUrl: process.env.NGINX_STATUS_URL || 'http://127.0.0.1:8080/nginx_status',
  },
  upload: {
    maxZipSize: 50 * 1024 * 1024, // 50MB
    maxExtractedSize: 200 * 1024 * 1024, // 200MB
    maxFileCount: 2000,
    allowedExtensions: [
      '.html', '.css', '.js', '.json', '.svg',
      '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
      '.woff', '.woff2', '.ttf',
      '.map',
      '.mp3', '.ogg', '.wav', '.aac', '.m4a',
    ],
  },
};

// Fail fast in production when security-critical secrets are missing or still set
// to their insecure placeholder defaults. Development keeps the placeholders so a
// fresh checkout runs without configuration.
const isProduction = config.env === 'production';
const INSECURE_SESSION_SECRET = 'change-this-in-production';
if (isProduction && (!config.session.secret || config.session.secret === INSECURE_SESSION_SECRET)) {
  throw new Error('SESSION_SECRET must be set to a strong value in production (do not use the default placeholder).');
}

