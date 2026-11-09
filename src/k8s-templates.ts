import { config, type BackendTier } from './config.js';

export interface BackendRuntimeConfig {
  port: number;
  healthPath: string;
  tier: BackendTier;
}

const K8S_NAME_LIMIT = 253;

/**
 * Build Kubernetes resource names for a backend app.
 *
 * Uses a `${slug}-${appId}` form so resources are easy to identify in the
 * cluster (e.g. `test001-42`). Falls back to the legacy `app-${appId}` form
 * only when the slug-based name would violate Kubernetes naming limits.
 */
export function resourceNames(appId: number, slug: string) {
  const base = `${slug}-${appId}`;
  const safe = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(base) && base.length <= K8S_NAME_LIMIT - 4;
  const deployment = safe ? base : `app-${appId}`;
  return {
    deployment,
    service: `${deployment}-svc`,
  };
}

export function envSecretName(appIdentity: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(appIdentity)) {
    throw new Error('Invalid backend app identity');
  }
  return `env-app-${appIdentity}`;
}

/**
 * Whether the platform has registry credentials to provision an imagePullSecret.
 * Used to decide whether Deployment pods should reference the secret.
 */
export function hasRegistryCredentials(): boolean {
  return Boolean(config.backend.build.registryUsername && config.backend.build.registryPassword);
}

/**
 * Build a dockerconfigjson Secret manifest so pods can pull from the private registry.
 * Uses the first configured registry prefix as the server.
 */
export function imagePullSecretManifest(params: {
  name: string;
  username: string;
  password: string;
}): Record<string, unknown> {
  const { name, username, password } = params;
  const prefix = config.backend.registryPrefixes[0] || '';
  const server = prefix.split('/')[0] || prefix;
  if (!server) {
    throw new Error('No image registry prefix is configured');
  }
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  const dockerConfig = JSON.stringify({
    auths: { [server]: { username, password, auth } },
  });
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name,
      namespace: config.backend.kubernetes.namespace,
      labels: {
        'deploypages.io/managed': 'true',
        'deploypages.io/app-kind': 'backend',
        'deploypages.io/component': 'image-pull',
      },
    },
    type: 'kubernetes.io/dockerconfigjson',
    data: { '.dockerconfigjson': Buffer.from(dockerConfig).toString('base64') },
  };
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
  slug: string;
  deploymentId: number;
  envSecretName: string;
  imageRef: string;
  runtime: BackendRuntimeConfig;
  replicas: number;
}): Record<string, unknown> {
  const { appId, slug, deploymentId, imageRef, runtime, replicas } = params;
  const names = resourceNames(appId, slug);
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
          ...(hasRegistryCredentials() && config.backend.imagePullSecret
            ? { imagePullSecrets: [{ name: config.backend.imagePullSecret }] }
            : {}),
          securityContext: {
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
  slug: string;
  port: number;
  nodePort: number;
}): Record<string, unknown> {
  const { appId, slug, port, nodePort } = params;
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: resourceNames(appId, slug).service,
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
