import dotenv from 'dotenv';

dotenv.config();

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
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
    maxAppsPerUser: parseInt(process.env.MAX_APPS_PER_USER || '10', 10),
    maxDiskBytesPerUser: parseInt(process.env.MAX_DISK_BYTES_PER_USER || String(2 * 1024 * 1024 * 1024), 10), // 2GB
    maxDiskBytesTotal: parseInt(process.env.MAX_DISK_BYTES_TOTAL || String(30 * 1024 * 1024 * 1024), 10), // 30GB
  },
  nginx: {
    statusUrl: process.env.NGINX_STATUS_URL || 'http://127.0.0.1:8080/nginx_status',
  },
  sso: {
    enabled: (process.env.SSO_ENABLED || 'false') === 'true',
    clientId: process.env.SSO_CLIENT_ID || '',
    clientSecret: process.env.SSO_CLIENT_SECRET || '',
    authorizeUrl: process.env.SSO_AUTHORIZE_URL || 'https://did-sso-new.bba-app.biz/serveroidclogin',
    tokenUrl: process.env.SSO_TOKEN_URL || 'https://did-sso-new.bba-app.biz/serveroidc/token',
    userinfoUrl: process.env.SSO_USERINFO_URL || 'https://did-sso-new.bba-app.biz/serveroidc/userinfo',
    redirectUri: process.env.SSO_REDIRECT_URI || 'https://deploypages.agentic-ai.ali.bba.cloud.bmw/auth/callback',
    scope: process.env.SSO_SCOPE || 'openid email profile phone',
    userIdField: process.env.SSO_USER_ID_FIELD || 'uid',
    providerLabel: process.env.SSO_PROVIDER_LABEL || 'SSO',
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
