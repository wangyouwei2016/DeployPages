# Static Publish Platform

Self-hosted multi-user static site publishing platform with version management and rollback capability.

## Features

- **Multi-user**: Email + password registration and login
- **Static hosting**: Upload pre-built static sites (HTML/CSS/JS)
- **Version management**: Every publish creates an immutable version
- **Rollback**: Switch to any previous version instantly
- **Domain isolation**: Console and sites use separate domains for security
- **Quota protection**: Per-user app limits and global disk quotas

## Architecture

- **Console domain**: Node.js/TypeScript application (management UI + API)
- **Site domain**: Nginx serves static files directly from disk
- **Database**: SQLite (single file, zero config)
- **Storage**: `/var/www/sites/{slug}/versions/{N}/` with `current` symlink

## Quick Start

### Prerequisites

- Node.js >= 20.0.0
- npm
- Nginx (for production)
- Two domains (console + sites) with DNS configured

### Installation

```bash
# Install dependencies
npm install

# Copy environment config
cp .env.example .env

# Edit .env with your settings
# - CONSOLE_DOMAIN: your console domain (e.g., console.example.com)
# - SITE_DOMAIN: your site domain (e.g., apps.example.net)
# - SESSION_SECRET: random string for session signing
# - SITES_ROOT: path to site storage directory

# Start development server
npm run dev
```

### Production Deployment

1. **Configure domains and DNS**:
   - Console domain: `console.example.com` → server IP
   - Site domain: `*.apps.example.net` → server IP (wildcard)

2. **Obtain SSL certificates**:
   - Console domain certificate
   - Site domain wildcard certificate

3. **Configure nginx**:
   ```bash
   # Copy nginx config
   sudo cp nginx/nginx.conf /etc/nginx/sites-available/static-publish
   
   # Edit with your actual domains
   sudo nano /etc/nginx/sites-available/static-publish
   
   # Enable site
   sudo ln -s /etc/nginx/sites-available/static-publish /etc/nginx/sites-enabled/
   
   # Test and reload
   sudo nginx -t
   sudo systemctl reload nginx
   ```

4. **Create sites directory**:
   ```bash
   sudo mkdir -p /var/www/sites
   sudo chown www-data:www-data /var/www/sites
   ```

5. **Build and start**:
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```

6. **Use a process manager** (recommended):
   ```bash
   # Install PM2
   npm install -g pm2
   
   # Start with PM2
   NODE_ENV=production pm2 start dist/index.js --name static-publish
   
   # Save PM2 config
   pm2 save
   pm2 startup
   ```

## Usage

1. Visit `https://console.example.com` and register an account
2. Create a new app with a unique slug (e.g., `my-demo`)
3. Upload a zip file containing your static site
4. Visit `https://my-demo.apps.example.net` to see your published site
5. Upload new versions or rollback to previous versions from the console

## Configuration

All configuration is via environment variables (see `.env.example`):

- `PORT`: Server port (default: 3000)
- `DATABASE_PATH`: SQLite database file path
- `SITES_ROOT`: Root directory for site storage
- `CONSOLE_DOMAIN`: Console domain name
- `SITE_DOMAIN`: Site domain name (wildcard)
- `SESSION_SECRET`: Secret for signing session cookies
- `MAX_APPS_PER_USER`: Max apps per user (default: 10)
- `MAX_DISK_BYTES`: Max total disk usage in bytes (default: 10GB)

## Development

```bash
# Type check
npm run typecheck

# Lint
npm run lint

# Test
npm test

# Test (watch mode)
npm run test:run
```

## License

MIT
