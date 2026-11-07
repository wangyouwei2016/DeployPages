import fs from 'fs';
import { config } from './config.js';
import { resolveKubeconfig, type KubeConnection } from './kubeconfig.js';

export class KubeConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KubeConnectionError';
  }
}

let cached: KubeConnection | null = null;

export function getKubeConnection(): KubeConnection {
  if (cached) return cached;

  const k8s = config.backend.kubernetes;
  if (k8s.kubeconfigPath) {
    if (k8s.apiUrl || k8s.token || k8s.caCertPath) {
      throw new KubeConnectionError(
        'configure either K8S_KUBECONFIG or K8S_API_URL/K8S_TOKEN/K8S_CA_CERT_PATH, not both',
      );
    }
    cached = resolveKubeconfig(k8s.kubeconfigPath, k8s.context || undefined);
    return cached;
  }

  if (!k8s.apiUrl) {
    throw new KubeConnectionError(
      'Kubernetes connection is not configured: set K8S_KUBECONFIG or K8S_API_URL',
    );
  }

  const connection: KubeConnection = { server: k8s.apiUrl };
  if (k8s.token) connection.token = k8s.token;
  if (k8s.caCertPath) {
    try {
      connection.ca = fs.readFileSync(k8s.caCertPath);
    } catch (err) {
      throw new KubeConnectionError(
        `cannot read K8S_CA_CERT_PATH at ${k8s.caCertPath}: ${(err as Error).message}`,
      );
    }
  }
  cached = connection;
  return cached;
}

export function resetKubeConnectionCache(): void {
  cached = null;
}
