import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { db } from './db.js';
import './migrate.js';
import { sessionMiddleware } from './auth.js';
import { authRouter } from './auth-routes.js';
import { appsRouter } from './apps-routes.js';
import { versionsRouter } from './versions-routes.js';
import { backendRouter } from './backend-routes.js';
import { quotaRouter } from './quota-routes.js';
import { apiKeyRouter } from './api-key-routes.js';
import { adminRouter } from './admin-routes.js';
import { ssoRouter } from './sso-routes.js';
import { startBackendReconciler } from './backend-reconciler.js';
import { resetStaleBuilds } from './ci-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Middleware. Cap JSON body size to protect against oversized request bodies
// (DoS via memory exhaustion). 1 MiB is well above any legitimate payload here.
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(sessionMiddleware);

// Auth routes
app.use('/api/auth', authRouter);

// Apps routes
app.use('/api/apps', appsRouter);

// Versions routes
app.use('/api/apps', versionsRouter);

// Backend app routes
app.use('/api/apps', backendRouter);

// Quota routes
app.use('/api/quota', quotaRouter);

// API Key routes
app.use('/api/api-keys', apiKeyRouter);

// Admin routes
app.use('/api/admin', adminRouter);

// SSO routes (/api/auth/sso/* and /auth/callback)
app.use(ssoRouter);

// Serve static files (disable caching for HTML so admin/console updates are picked up immediately)
app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Root route - redirect to console or login
app.get('/', (req, res) => {
  if (req.user) {
    res.redirect('/console.html');
  } else {
    res.redirect('/login.html');
  }
});

// Console route - serve console page
app.get('/console', (req, res) => {
  if (!req.user) {
    res.redirect('/login.html');
    return;
  }
  res.sendFile(path.join(__dirname, '../public/console.html'));
});

// Admin route - serve admin page (admin only)
app.get('/admin', (req, res) => {
  if (!req.user || !req.user.isAdmin) {
    res.redirect('/login.html');
    return;
  }
  res.sendFile(path.join(__dirname, '../public/admin.html'));
});

// Global error-handling middleware. Must be registered AFTER all routes and
// route-level middleware so it catches synchronous throws (e.g. res.sendFile
// missing file) and forwarded errors. Returns a consistent JSON error and
// avoids leaking stack traces to clients.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled route error:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error' });
});

// Start server only when run directly (not when imported by tests or another
// module). pm2 fork mode sets process.argv[1] to its own ProcessContainerFork
// shim rather than dist/index.js, so we additionally fall back to NODE_ENV in
// production: importing this module in production (e.g. by another module)
// never happens in this deployment, so that's a safe signal that we should
// listen.
const isMainModule = import.meta.url.endsWith(process.argv[1]) ||
                     process.argv[1]?.includes('dist/index.js') ||
                     process.env.NODE_ENV === 'production';
if (isMainModule) {
  resetStaleBuilds();
  const server = app.listen(config.port, () => {
    console.log(`Server running on port ${config.port}`);
    console.log(`Environment: ${config.env}`);
    console.log(`Database: ${config.database.path}`);
    console.log(`Sites root: ${config.sites.root}`);
    startBackendReconciler();
  });

  // Graceful shutdown. Shared handler for SIGTERM/SIGINT: stop accepting new
  // connections, then close the DB. server.close only waits for in-flight
  // connections; add a hard timeout so a hanging connection can't block
  // shutdown indefinitely.
  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down gracefully`);
    const forceExit = setTimeout(() => {
      console.error(`${signal}: forcing exit after shutdown timeout`);
      process.exit(1);
    }, 10000);
    forceExit.unref();
    server.close(() => {
      db.close();
      console.log('Server closed');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app };
