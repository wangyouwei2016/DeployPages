import { config } from './config.js';
import { toIsoUtc } from './time.js';
import { db } from './db.js';
import { getK8sApi } from './k8s-client.js';
import { parseRuntimeConfig, resourceNames, serviceManifest } from './k8s-templates.js';
import { scheduleRouteSync } from './nginx-router-client.js';
import { getPublishProgress, publishStep, refreshPublishResult } from './publish-progress.js';
import {
  type AppRow,
  type DeploymentRow,
  convergeDeploymentReady,
  deploymentEnvSecretName,
  finishPublishRouting,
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

  if (await reconcilePendingPublish(app)) return;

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
  const deployment = await getK8sApi().getDeployment(resourceNames(app.id, app.slug).deployment);
  if (deployment && (deployment.spec?.replicas ?? 1) > 0) {
    await setDesiredReplicas(app.id, app.slug, 0);
  }
}

async function reconcilePendingPublish(app: AppRow): Promise<boolean> {
  const pending = db.prepare(
    `SELECT * FROM deployments WHERE app_id = ? AND status IN ('queued', 'deploying')
     ORDER BY deployment_number DESC LIMIT 1`,
  ).get(app.id) as DeploymentRow | undefined;
  const progress = getPublishProgress(app.id);
  if (pending) {
    try {
      deploymentEnvSecretName(app, pending);
    } catch {
      markDeploymentFailedForReconcile(app.id, pending.id, 'Deployment environment identity requires a new explicit publish');
      return true;
    }
    const startedAt = pending.started_at || pending.created_at;
    const expired = Date.now() - Date.parse(toIsoUtc(startedAt)!) >= config.backend.deployTimeoutMs;
    try {
      const state = await inspectApp(app.id, app.slug, pending.id);
      if (!state.ready) {
        if (expired || state.fatalReason) {
          markDeploymentFailedForReconcile(app.id, pending.id, 'Interrupted deployment did not become ready');
        }
        return true;
      }
      convergeDeploymentReady(app.id, pending.id);
      if (progress?.deploymentId === pending.id) {
        for (const step of progress.steps) {
          if (step.id !== 'route' && step.id !== 'ready' && ['pending', 'running'].includes(step.status)) {
            publishStep(app.id, progress.runId, step.id, 'skipped');
          }
        }
        publishStep(app.id, progress.runId, 'ready', 'succeeded');
        refreshPublishResult(app.id, progress.runId);
        await finishPublishRouting(app.id, progress.runId);
      }
    } catch {
      if (expired) {
        markDeploymentFailedForReconcile(app.id, pending.id, 'Platform restarted before the target deployment could be confirmed ready');
      }
    }
    return true;
  }
  if (progress?.status === 'running' && progress.deploymentId !== null &&
      progress.deploymentId === app.active_deployment_id && app.backend_status === 'running') {
    refreshPublishResult(app.id, progress.runId);
    await finishPublishRouting(app.id, progress.runId);
    return true;
  }
  return false;
}

async function reconcileRunning(app: AppRow): Promise<void> {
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

  try {
    deploymentEnvSecretName(app, active);
  } catch {
    // Legacy workloads may keep running, but must never be recreated with a new empty env.
    return;
  }

  const runtime =
    parseRuntimeConfig(active.config_snapshot) ?? parseRuntimeConfig(app.runtime_config);
  const names = resourceNames(app.id, app.slug);
  const api = getK8sApi();

  const service = await api.getService(names.service);
  const actualNodePort = service?.spec?.ports?.[0]?.nodePort;
  if (
    runtime &&
    app.node_port !== null &&
    (!service || actualNodePort !== app.node_port)
  ) {
    await api.applyService(
      serviceManifest({ appId: app.id, slug: app.slug, port: runtime.port, nodePort: app.node_port }),
    );
  }

  const deployment = await api.getDeployment(names.deployment);
  const state = await inspectApp(app.id, app.slug);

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
