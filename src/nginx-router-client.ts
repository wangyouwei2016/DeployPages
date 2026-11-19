import { createHash } from 'crypto';
import http from 'http';
import { config } from './config.js';
import { db } from './db.js';
import { confirmPublishRoutes, getPublishProgress } from './publish-progress.js';

export interface NginxRoute {
  slug: string;
  appId: number;
  nodePort: number;
  nodeIps: string[];
  status: string;
}

export interface NginxRouteSnapshot {
  revision: string;
  routes: NginxRoute[];
}

export interface NginxRouter {
  sync(snapshot: NginxRouteSnapshot): Promise<void>;
}

export function buildRouteSnapshot(): NginxRouteSnapshot {
  const rows = db
    .prepare(
      `SELECT id, slug, node_port, backend_status
       FROM apps
       WHERE kind = 'backend'
         AND node_port IS NOT NULL
         AND active_deployment_id IS NOT NULL
       ORDER BY id`,
    )
    .all() as Array<{ id: number; slug: string; node_port: number; backend_status: string }>;

  const routes: NginxRoute[] = rows.map(row => ({
    slug: row.slug,
    appId: row.id,
    nodePort: row.node_port,
    nodeIps: config.backend.nodeIps,
    status: row.backend_status,
  }));

  const canonical = JSON.stringify(routes);
  const revision = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return { revision, routes };
}

interface SyncResult {
  status: number;
  body: string;
}

class UnixSocketNginxRouter implements NginxRouter {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs: number,
  ) {}

  sync(snapshot: NginxRouteSnapshot): Promise<void> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(snapshot);
      const request = http.request(
        {
          socketPath: this.socketPath,
          path: '/sync',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
          timeout: this.timeoutMs,
        },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () => {
            const result: SyncResult = {
              status: response.statusCode || 0,
              body: Buffer.concat(chunks).toString('utf8'),
            };
            if (result.status >= 200 && result.status < 300) {
              resolve();
              return;
            }
            reject(
              new Error(
                `nginx router responded ${result.status}${result.body ? `: ${result.body}` : ''}`,
              ),
            );
          });
        },
      );
      request.on('timeout', () => request.destroy(new Error('nginx router request timed out')));
      request.on('error', reject);
      request.end(payload);
    });
  }
}

let router: NginxRouter = new UnixSocketNginxRouter(
  config.backend.nginxRouter.socketPath,
  config.backend.nginxRouter.timeoutMs,
);

export function getNginxRouter(): NginxRouter {
  return router;
}

export function setNginxRouterForTests(next: NginxRouter | null): void {
  router = next ?? new UnixSocketNginxRouter(
    config.backend.nginxRouter.socketPath,
    config.backend.nginxRouter.timeoutMs,
  );
}

let pendingTimer: NodeJS.Timeout | null = null;
let inFlight: Promise<void> | null = null;
let lastRevision: string | null = null;
let failedAttempts = 0;

async function runSync(): Promise<void> {
  if (!config.backend.enabled) return;
  const snapshot = buildRouteSnapshot();
  const publishRoutes = snapshot.routes.map(route => ({ ...route, runId: getPublishProgress(route.appId)?.runId }));
  if (snapshot.revision === lastRevision) {
    confirmPublishRoutes(publishRoutes);
    // The current revision is already applied, so any prior failures are
    // resolved — reset the backoff so the next real change doesn't inherit a
    // stale, large retry delay.
    failedAttempts = 0;
    return;
  }

  try {
    await router.sync(snapshot);
    lastRevision = snapshot.revision;
    confirmPublishRoutes(publishRoutes);
    failedAttempts = 0;
  } catch (error) {
    failedAttempts++;
    const delay = Math.min(2000 * 2 ** Math.min(failedAttempts - 1, 4), 60000);
    console.error(
      `[nginx-router] sync failed (attempt ${failedAttempts}), retrying in ${delay}ms:`,
      error instanceof Error ? error.message : error,
    );
    if (!pendingTimer) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        void syncRoutesNow().catch(() => {
          // retry already scheduled inside runSync
        });
      }, delay);
      pendingTimer.unref();
    }
    throw error;
  }
}

export function scheduleRouteSync(): void {
  if (!config.backend.enabled) return;
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    void syncRoutesNow().catch(() => {
      // retry already scheduled inside runSync
    });
  }, 2000);
  pendingTimer.unref();
}

export async function syncRoutesNow(): Promise<void> {
  if (!config.backend.enabled) return;
  // Deduplicate concurrent callers by having everyone await the same in-flight
  // promise. The previous "while (inFlight) await" loop had an async gap after
  // the loop exited and before `inFlight = operation` was assigned, allowing
  // two callers to both pass the loop and call runSync() concurrently.
  if (inFlight) {
    await inFlight.catch(() => undefined);
    // A concurrent caller may have started another sync while we awaited; if so
    // await that one too rather than starting a third.
    if (inFlight) {
      return inFlight.catch(() => undefined);
    }
  }
  const operation = runSync();
  inFlight = operation;
  try {
    await operation;
  } finally {
    if (inFlight === operation) inFlight = null;
  }
}

export function resetRouterSyncStateForTests(): void {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  inFlight = null;
  lastRevision = null;
  failedAttempts = 0;
}
