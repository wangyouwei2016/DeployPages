import { config } from './config.js';
import { db } from './db.js';
import { getK8sApi } from './k8s-client.js';
import { parseRuntimeConfig, resourceNames, serviceManifest } from './k8s-templates.js';
import { scheduleRouteSync } from './nginx-router-client.js';
import {
  type AppRow,
  type DeploymentRow,
  convergeDeploymentReady,
  deleteBackendApp,
  getActiveDeployment,
  inspectApp,
  isAppBusy,
  markAppFailedForReconcile,
  markDeploymentFailedForReconcile,
  reapplyActiveDeployment,
  setDesiredReplicas,
} from './backend-service.js';

const RECONCILE_INTERVAL_MS = 10_000;

export async function reconcileBackendApps(): Promise<void> {
  if (!config.backend.enabled) return;

  const apps = db
    .prepare(`SELECT * FROM apps WHERE kind = 'backend' ORDER BY id`)
    .all() as AppRow[];

  for (const app of apps) {
    if (isAppBusy(app.id)) continue;
    try {
      await reconcileApp(app);
    } catch (error) {
      console.error(
        `[backend] reconcile app ${app.id} failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  scheduleRouteSync();
}

async function reconcileApp(app: AppRow): Promise<void> {
  if (app.desired_state === 'deleted' || app.backend_status === 'deleting') {
    await deleteBackendApp(app.id);
    return;
  }

  if (app.desired_state === 'stopped') {
    await reconcileStopped(app);
    return;
  }

  if (app.desired_state === 'running') {
    await reconcileRunning(app);
  }
}

async function reconcileStopped(app: AppRow): Promise<void> {
  if (app.backend_status !== 'stopped') {
    db.prepare(`UPDATE apps SET backend_status = 'stopped' WHERE id = ?`).run(app.id);
  }
  const deployment = await getK8sApi().getDeployment(resourceNames(app.id).deployment);
  if (deployment && (deployment.spec?.replicas ?? 1) > 0) {
    await setDesiredReplicas(app.id, 0);
  }
}

async function reconcileRunning(app: AppRow): Promise<void> {
  const pending = db
    .prepare(
      `SELECT * FROM deployments
       WHERE app_id = ? AND status IN ('queued', 'deploying')
       ORDER BY deployment_number DESC LIMIT 1`,
    )
    .get(app.id) as DeploymentRow | undefined;

  // A deploy that was interrupted by a platform restart must converge, never spawn a second writer.
  if (pending) {
    const state = await inspectApp(app.id);
    if (state.ready) {
      convergeDeploymentReady(app.id, pending.id);
    } else {
      markDeploymentFailedForReconcile(
        app.id,
        pending.id,
        'Platform restarted before the deployment completed',
      );
    }
    return;
  }

  const active = getActiveDeployment(app);
  if (!active) {
    if (app.backend_status === 'failed' || app.backend_status === 'none') return;
    markAppFailedForReconcile(app.id, 'App is marked running but has no successful deployment');
    return;
  }

  if (app.backend_status === 'failed') {
    // Failures stay failed until the user redeploys or rolls back.
    return;
  }

  const runtime =
    parseRuntimeConfig(active.config_snapshot) ?? parseRuntimeConfig(app.runtime_config);
  const names = resourceNames(app.id);
  const api = getK8sApi();

  const service = await api.getService(names.service);
  const actualNodePort = service?.spec?.ports?.[0]?.nodePort;
  if (
    runtime &&
    app.node_port !== null &&
    (!service || actualNodePort !== app.node_port)
  ) {
    await api.applyService(
      serviceManifest({ appId: app.id, port: runtime.port, nodePort: app.node_port }),
    );
  }

  const deployment = await api.getDeployment(names.deployment);
  const state = await inspectApp(app.id);

  if (!deployment) {
    await reapplyActiveDeployment(app.id);
    scheduleRouteSync();
    return;
  }

  if ((deployment.spec?.replicas ?? 1) === 0) {
    await reapplyActiveDeployment(app.id);
    return;
  }

  if (state.fatalReason) {
    markAppFailedForReconcile(app.id, state.fatalReason);
    return;
  }

  const nextStatus = state.ready ? 'running' : app.backend_status;
  if (nextStatus !== app.backend_status) {
    db.prepare(`UPDATE apps SET backend_status = ? WHERE id = ?`).run(nextStatus, app.id);
  }
}

let interval: NodeJS.Timeout | null = null;

export function startBackendReconciler(): void {
  if (!config.backend.enabled || interval) return;

  const tick = () => {
    reconcileBackendApps().catch(error => {
      console.error(
        '[backend] reconcile failed:',
        error instanceof Error ? error.message : error,
      );
    });
  };
  tick();
  interval = setInterval(tick, RECONCILE_INTERVAL_MS);
  interval.unref();
}

export function stopBackendReconciler(): void {
  if (interval) {
    clearInterval(interval);
    interval = null;
  }
}
