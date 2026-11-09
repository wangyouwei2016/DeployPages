import { config, type BackendTier } from './config.js';

export interface BackendRuntimeConfig {
  port: number;
  healthPath: string;
  tier: BackendTier;
}

export function resourceNames(appId: number) {
  return {
    deployment: `app-${appId}`,
    service: `app-${appId}-svc`,
  };
}

export function envSecretName(appIdentity: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(appIdentity)) {
    throw new Error('Invalid backend app identity');
  }
  return `env-app-${appIdentity}`;
}

export function appSelector(appId: number): string {
  return `deploypages.io/app-id=${appId}`;
}

export function parseRuntimeConfig(raw: unknown): BackendRuntimeConfig | null {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const tier = parsed?.tier;
    if (!['small', 'medium', 'large'].includes(tier)) return null;
    const port = Number(parsed?.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    const healthPath = String(parsed?.healthPath || '');
    if (!healthPath.startsWith('/')) return null;
    return { port, healthPath, tier };
  } catch {
    return null;
  }
}

export function deploymentManifest(params: {
  appId: number;
  deploymentId: number;
  envSecretName: string;
  imageRef: string;
  runtime: BackendRuntimeConfig;
  replicas: number;
}): Record<string, unknown> {
  const { appId, deploymentId, imageRef, runtime, replicas } = params;
  const names = resourceNames(appId);
  const tier = config.backend.tiers[runtime.tier];
  const labels = {
    'deploypages.io/managed': 'true',
    'deploypages.io/app-id': String(appId),
    'deploypages.io/app-kind': 'backend',
    'deploypages.io/deployment-id': String(deploymentId),
  };

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: names.deployment,
      namespace: config.backend.kubernetes.namespace,
      labels,
    },
    spec: {
      replicas,
      strategy: { type: 'Recreate' },
      selector: { matchLabels: { 'deploypages.io/app-id': String(appId) } },
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 30,
          ...(config.backend.imagePullSecret
            ? { imagePullSecrets: [{ name: config.backend.imagePullSecret }] }
            : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 10001,
            runAsGroup: 10001,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'app',
              image: imageRef,
              imagePullPolicy: 'IfNotPresent',
              ports: [{ containerPort: runtime.port }],
              envFrom: [{ secretRef: { name: params.envSecretName } }],
              env: [
                { name: 'PORT', value: String(runtime.port) },
                { name: 'HOME', value: '/tmp' },
              ],
              resources: {
                requests: { cpu: tier.cpu, memory: tier.memory },
                limits: { cpu: tier.cpu, memory: tier.memory },
              },
              readinessProbe: {
                httpGet: { path: runtime.healthPath, port: runtime.port },
                initialDelaySeconds: 5,
                periodSeconds: 5,
                timeoutSeconds: 3,
                failureThreshold: 24,
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
            },
          ],
          volumes: [{ name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } }],
        },
      },
    },
  };
}

export function serviceManifest(params: {
  appId: number;
  port: number;
  nodePort: number;
}): Record<string, unknown> {
  const { appId, port, nodePort } = params;
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: resourceNames(appId).service,
      namespace: config.backend.kubernetes.namespace,
      labels: {
        'deploypages.io/managed': 'true',
        'deploypages.io/app-id': String(appId),
        'deploypages.io/app-kind': 'backend',
      },
    },
    spec: {
      type: 'NodePort',
      selector: { 'deploypages.io/app-id': String(appId) },
      ports: [{ name: 'http', protocol: 'TCP', port, targetPort: port, nodePort }],
      externalTrafficPolicy: 'Cluster',
    },
  };
}

export function secretManifest(params: {
  appId: number;
  envSecretName: string;
  env: Record<string, string>;
}): Record<string, unknown> {
  const { appId, env } = params;
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: params.envSecretName,
      namespace: config.backend.kubernetes.namespace,
      labels: {
        'deploypages.io/managed': 'true',
        'deploypages.io/app-id': String(appId),
        'deploypages.io/app-kind': 'backend',
      },
    },
    type: 'Opaque',
    stringData: env,
  };
}
