import { config } from './config.js';
import { toIsoUtc } from './time.js';
import { db } from './db.js';
import { getK8sApi } from './k8s-client.js';
import { appSelector, parseRuntimeConfig, resourceNames, serviceManifest } from './k8s-templates.js';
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

/**
 * Delete backend Deployments for an app whose name no longer matches the
 * current slug-derived resource name.
 *
 * Resource names are `${slug}-${appId}`. When a backend app's slug was renamed
 * (historically possible before the rename guard was added), the old
 * Deployment is left behind. Its pods still carry the `deploypages.io/app-id`
 * label and are selected by the current NodePort Service, so they pollute the
 * endpoints and cause intermittent failures. This scales the orphan to 0 and
 * deletes it so only the current deployment serves traffic.
 */
async function cleanupOrphanDeployments(app: AppRow): Promise<void> {
  const expected = resourceNames(app.id, app.slug).deployment;
  const api = getK8sApi();
  const deployments = await api.listDeployments(appSelector(app.id));
  for (const deployment of deployments) {
    const name = deployment.metadata.name;
    if (name === expected) continue;
    console.log(
      `[backend] removing orphan deployment ${name} for app ${app.id} (expected ${expected})`,
    );
    await api.applyDeployment({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name, namespace: config.backend.kubernetes.namespace },
      spec: { replicas: 0 },
    });
    await api.deleteDeployment(name);
    scheduleRouteSync();
  }
}

async function reconcileApp(app: AppRow): Promise<void> {
  if (app.desired_state === 'deleted' || app.backend_status === 'deleting') {
    deleteBackendApp(app.id);
    return;
  }

  // Clean up orphan workloads left behind by a slug rename. Deployments are
  // named `${slug}-${appId}`, so a rename leaves the old-named Deployment
  // running. Its pods still carry the app-id label and get selected by the
  // current Service, mixing stale pods into the endpoints and causing
  // intermittent 503s. Remove any Deployment for this app whose name does not
  // match the current slug-derived name.
  await cleanupOrphanDeployments(app).catch(error => {
    console.error(
      `[backend] orphan cleanup for app ${app.id} failed:`,
      error instanceof Error ? error.message : error,
    );
  });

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
    } catch (error) {
      console.warn(
        `[backend] app ${app.id} deployment ${pending.id} has a legacy env identity; marking failed:`,
        error instanceof Error ? error.message : error,
      );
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
    } catch (error) {
      // Log transient K8s API errors so a stuck deployment leaves a diagnostic
      // trail instead of being silently swallowed.
      console.error(
        `[backend] reconcile pending publish for app ${app.id} failed:`,
        error instanceof Error ? error.message : error,
      );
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
  } catch (error) {
    // Legacy workloads may keep running, but must never be recreated with a new empty env.
    console.warn(
      `[backend] app ${app.id} active deployment has a legacy env identity; skipping recreate:`,
      error instanceof Error ? error.message : error,
    );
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
let ticking = false;

export function startBackendReconciler(): void {
  if (!config.backend.enabled || interval) return;

  // Recursive scheduler: only schedules the next tick after the current one
  // completes, so a slow reconcile pass (e.g. slow K8s API) cannot overlap with
  // a concurrent pass that would process the same apps simultaneously.
  const scheduleNext = () => {
    interval = setTimeout(tick, RECONCILE_INTERVAL_MS);
    interval.unref();
  };
  const tick = () => {
    if (ticking) {
      scheduleNext();
      return;
    }
    ticking = true;
    reconcileBackendApps().catch(error => {
      console.error(
        '[backend] reconcile failed:',
        error instanceof Error ? error.message : error,
      );
    }).finally(() => {
      ticking = false;
      scheduleNext();
    });
  };
  tick();
}

export function stopBackendReconciler(): void {
  if (interval) {
    clearTimeout(interval);
    interval = null;
  }
}
