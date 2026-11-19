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

  // Validate the API URL uses http/https, mirroring the check done for
  // kubeconfig server URLs. A malformed or non-http(s) URL would otherwise
  // produce a cryptic TLS/transport error downstream.
  let apiUrl: URL;
  try {
    apiUrl = new URL(k8s.apiUrl);
  } catch {
    throw new KubeConnectionError(`K8S_API_URL is not a valid URL: ${k8s.apiUrl}`);
  }
  if (apiUrl.protocol !== 'https:' && apiUrl.protocol !== 'http:') {
    throw new KubeConnectionError(`K8S_API_URL must use http or https: ${k8s.apiUrl}`);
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
  } else if (process.env.K8S_INSECURE_SKIP_TLS_VERIFY === 'true') {
    // Opt-in insecure TLS for dev clusters with self-signed certs. Production
    // should always provide K8S_CA_CERT_PATH instead.
    connection.insecureSkipTlsVerify = true;
  }
  cached = connection;
  return cached;
}

export function resetKubeConnectionCache(): void {
  cached = null;
}
