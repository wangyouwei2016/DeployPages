import http, { type IncomingMessage } from 'http';
import https from 'https';
import { config } from './config.js';
import { getKubeConnection, resetKubeConnectionCache } from './k8s-connection.js';

export class K8sApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'K8sApiError';
  }
}

export interface K8sDeployment {
  metadata: { name: string; generation?: number; labels?: Record<string, string> };
  spec?: { replicas?: number };
  status?: {
    observedGeneration?: number;
    availableReplicas?: number;
    readyReplicas?: number;
    updatedReplicas?: number;
  };
}

export interface K8sDeploymentListItem {
  metadata: { name: string; labels?: Record<string, string> };
}

export interface K8sPod {
  metadata: { name: string; deletionTimestamp?: string; labels?: Record<string, string> };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      ready: boolean;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; message?: string };
      };
    }>;
  };
}

export interface K8sService {
  metadata: { name: string };
  spec?: { ports?: Array<{ port?: number; nodePort?: number }> };
}

export interface K8sNodeInfo {
  name: string;
  internalIp: string;
  allocatableCpu: string;
  allocatableMemory: string;
  usageCpu: string;
  usageMemory: string;
}

export interface K8sPvc {
  metadata: { name: string };
  status?: { phase?: string };
}

export interface K8sApi {
  applyDeployment(manifest: Record<string, unknown>): Promise<void>;
  applyService(manifest: Record<string, unknown>): Promise<void>;
  applySecret(manifest: Record<string, unknown>, removeKeys?: string[]): Promise<void>;
  getSecret(name: string): Promise<{ data?: Record<string, string> } | null>;
  getDeployment(name: string): Promise<K8sDeployment | null>;
  getService(name: string): Promise<K8sService | null>;
  listDeployments(labelSelector: string): Promise<K8sDeploymentListItem[]>;
  deleteDeployment(name: string): Promise<void>;
  deleteService(name: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  listPods(labelSelector: string): Promise<K8sPod[]>;
  listNodeMetrics(): Promise<K8sNodeInfo[]>;
  deletePod(name: string): Promise<void>;
  podLogStream(podName: string, tailLines: number, follow: boolean): Promise<IncomingMessage>;
  podFailureMessages(podName: string): Promise<string[]>;
  applyPvc(manifest: Record<string, unknown>): Promise<void>;
  getPvc(name: string): Promise<K8sPvc | null>;
  deletePvc(name: string): Promise<void>;
}

interface JsonResult {
  status: number;
  data: unknown;
}

const deploymentsPath = (namespace: string) => `/apis/apps/v1/namespaces/${namespace}/deployments`;
const corePath = (namespace: string, resource: string) => `/api/v1/namespaces/${namespace}/${resource}`;

class HttpK8sApi implements K8sApi {
  private readonly namespace = config.backend.kubernetes.namespace;

  async applyDeployment(manifest: Record<string, unknown>): Promise<void> {
    await this.apply(deploymentsPath(this.namespace), manifest);
  }

  async applyService(manifest: Record<string, unknown>): Promise<void> {
    await this.apply(corePath(this.namespace, 'services'), manifest);
  }

  async applySecret(manifest: Record<string, unknown>, removeKeys: string[] = []): Promise<void> {
    if (removeKeys.length === 0) {
      await this.apply(corePath(this.namespace, 'secrets'), manifest);
      return;
    }
    const name = (manifest.metadata as { name?: string } | undefined)?.name;
    if (!name) throw new Error('manifest metadata.name is required');
    // Merge the manifest's intended data with keys to remove (set to null so
    // merge-patch deletes them). The previous `{ ...manifest, data: removed }`
    // discarded the manifest's data entirely, wiping any new values the caller
    // intended to set.
    const manifestData = (manifest.data && typeof manifest.data === 'object' && !Array.isArray(manifest.data))
      ? manifest.data as Record<string, unknown>
      : {};
    const removed = Object.fromEntries(removeKeys.map(key => [key, null]));
    const mergedData = { ...manifestData, ...removed };
    const patch = await this.json(
      'PATCH',
      `${corePath(this.namespace, 'secrets')}/${name}`,
      { ...manifest, data: mergedData },
      'application/merge-patch+json',
    );
    if (patch.status === 404) {
      // Secret does not exist yet: create it with the manifest's data. The
      // removeKeys are a no-op here (nothing to remove), so drop them and use
      // the manifest as-is to avoid creating a secret populated with null keys.
      const create = await this.json('POST', corePath(this.namespace, 'secrets'), manifest);
      this.ensureOk(create, `create ${name}`);
      return;
    }
    this.ensureOk(patch, `update ${name}`);
  }

  async getSecret(name: string): Promise<{ data?: Record<string, string> } | null> {
    const result = await this.json('GET', `${corePath(this.namespace, 'secrets')}/${name}`);
    if (result.status === 404) return null;
    this.ensureOk(result, `read secret ${name}`);
    return result.data as { data?: Record<string, string> };
  }

  async getDeployment(name: string): Promise<K8sDeployment | null> {
    const result = await this.json('GET', `${deploymentsPath(this.namespace)}/${name}`);
    if (result.status === 404) return null;
    this.ensureOk(result, `read deployment ${name}`);
    return result.data as K8sDeployment;
  }

  async getService(name: string): Promise<K8sService | null> {
    const result = await this.json('GET', `${corePath(this.namespace, 'services')}/${name}`);
    if (result.status === 404) return null;
    this.ensureOk(result, `read service ${name}`);
    return result.data as K8sService;
  }

  async listDeployments(labelSelector: string): Promise<K8sDeploymentListItem[]> {
    const result = await this.json(
      'GET',
      `${deploymentsPath(this.namespace)}?labelSelector=${encodeURIComponent(labelSelector)}`,
    );
    this.ensureOk(result, 'list deployments');
    const items = (result.data as { items?: K8sDeploymentListItem[] }).items || [];
    return items;
  }

  async deleteDeployment(name: string): Promise<void> {
    await this.delete(`${deploymentsPath(this.namespace)}/${name}`);
  }

  async deleteService(name: string): Promise<void> {
    await this.delete(`${corePath(this.namespace, 'services')}/${name}`);
  }

  async deleteSecret(name: string): Promise<void> {
    await this.delete(`${corePath(this.namespace, 'secrets')}/${name}`);
  }

  async listPods(labelSelector: string): Promise<K8sPod[]> {
    const result = await this.json(
      'GET',
      `${corePath(this.namespace, 'pods')}?labelSelector=${encodeURIComponent(labelSelector)}`,
    );
    this.ensureOk(result, 'list pods');
    const items = (result.data as { items?: K8sPod[] }).items || [];
    return items;
  }

  async listNodeMetrics(): Promise<K8sNodeInfo[]> {
    // Fetch node allocatable capacity and real-time usage in parallel.
    const [nodesResult, metricsResult] = await Promise.all([
      this.json('GET', '/api/v1/nodes'),
      this.json('GET', '/apis/metrics.k8s.io/v1beta1/nodes'),
    ]);
    // Metrics API may be unavailable; degrade gracefully if it fails.
    this.ensureOk(nodesResult, 'list nodes');

    const nodeItems = (nodesResult.data as {
      items?: Array<{
        metadata: { name: string };
        status?: {
          addresses?: Array<{ type: string; address: string }>;
          allocatable?: Record<string, string>;
        };
      }>;
    }).items || [];

    const metricItems = (metricsResult.status < 400
      ? (metricsResult.data as {
          items?: Array<{
            metadata: { name: string };
            usage?: { cpu?: string; memory?: string };
          }>;
        }).items || []
      : []);

    const usageByName = new Map<string, { cpu?: string; memory?: string }>();
    for (const m of metricItems) {
      usageByName.set(m.metadata.name, m.usage || {});
    }

    return nodeItems.map(node => {
      const addresses = node.status?.addresses || [];
      const internalIp = addresses.find(a => a.type === 'InternalIP')?.address || '';
      const allocatable = node.status?.allocatable || {};
      const usage = usageByName.get(node.metadata.name) || {};
      return {
        name: node.metadata.name,
        internalIp,
        allocatableCpu: allocatable.cpu || '',
        allocatableMemory: allocatable.memory || '',
        usageCpu: usage.cpu || '',
        usageMemory: usage.memory || '',
      };
    });
  }

  async deletePod(name: string): Promise<void> {
    await this.delete(`${corePath(this.namespace, 'pods')}/${name}?gracePeriodSeconds=30`);
  }

  async podLogStream(podName: string, tailLines: number, follow: boolean): Promise<IncomingMessage> {
    const path = `${corePath(this.namespace, 'pods')}/${podName}/log?tailLines=${tailLines}${follow ? '&follow=1' : ''}`;
    return this.stream(path);
  }

  async podFailureMessages(podName: string): Promise<string[]> {
    const result = await this.json(
      'GET',
      `${corePath(this.namespace, 'events')}?fieldSelector=${encodeURIComponent(`involvedObject.name=${podName}`)}`,
    );
    this.ensureOk(result, 'list pod events');
    const items = (result.data as {
      items?: Array<{ reason?: string; message?: string }>;
    }).items || [];
    return items
      .filter(item => item.message)
      .slice(-5)
      .map(item => `${item.reason || 'Event'}: ${item.message}`);
  }

  async applyPvc(manifest: Record<string, unknown>): Promise<void> {
    await this.apply(corePath(this.namespace, 'persistentvolumeclaims'), manifest);
  }

  async getPvc(name: string): Promise<K8sPvc | null> {
    const result = await this.json('GET', `${corePath(this.namespace, 'persistentvolumeclaims')}/${name}`);
    if (result.status === 404) return null;
    this.ensureOk(result, `read pvc ${name}`);
    return result.data as K8sPvc;
  }

  async deletePvc(name: string): Promise<void> {
    await this.delete(`${corePath(this.namespace, 'persistentvolumeclaims')}/${name}`);
  }

  private async apply(collectionPath: string, manifest: Record<string, unknown>): Promise<void> {
    const name = (manifest.metadata as { name?: string } | undefined)?.name;
    if (!name) throw new Error('manifest metadata.name is required');

    const patch = await this.json(
      'PATCH',
      `${collectionPath}/${name}`,
      manifest,
      'application/merge-patch+json',
    );
    if (patch.status === 404) {
      const create = await this.json('POST', collectionPath, manifest);
      // A concurrent apply() may have created the resource between our PATCH
      // 404 and this POST, surfacing as HTTP 409 Conflict. Retry the PATCH once
      // so the manifest is applied to the now-existing resource instead of
      // failing the whole operation.
      if (create.status === 409) {
        const retry = await this.json(
          'PATCH',
          `${collectionPath}/${name}`,
          manifest,
          'application/merge-patch+json',
        );
        this.ensureOk(retry, `update ${name} (after 409)`);
        return;
      }
      this.ensureOk(create, `create ${name}`);
      return;
    }
    this.ensureOk(patch, `update ${name}`);
  }

  private async delete(path: string): Promise<void> {
    const separator = path.includes('?') ? '&' : '?';
    const result = await this.json('DELETE', `${path}${separator}propagationPolicy=Background`);
    if (result.status === 404) return;
    this.ensureOk(result, `delete ${path}`);
  }

  private ensureOk(result: JsonResult, action: string): void {
    if (result.status >= 400) {
      const message = (result.data as { message?: string } | null)?.message || `HTTP ${result.status}`;
      throw new K8sApiError(result.status, `${action}: ${message}`);
    }
  }

  private async json(
    method: string,
    path: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<JsonResult> {
    const result = await this.raw(method, path, body, contentType);
    if (!result.text) return { status: result.status, data: null };
    try {
      return { status: result.status, data: JSON.parse(result.text) };
    } catch {
      return { status: result.status, data: result.text };
    }
  }

  private raw(
    method: string,
    path: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = this.createRequest(method, path, contentType, payload);
      request.on('response', response => {
        const chunks: Buffer[] = [];
        let total = 0;
        // Cap the buffered response so a huge list response (e.g. all pods in a
        // big cluster) can't exhaust memory. 16 MiB is far above any expected
        // JSON payload from the K8s API for this app's usage.
        const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
        response.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            request.destroy(new Error(`K8s API response exceeded ${MAX_RESPONSE_BYTES} bytes at ${path}`));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode || 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      request.on('error', reject);
      if (payload) request.write(payload);
      request.end();
    });
  }

  private stream(path: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const request = this.createRequest('GET', path);
      request.on('response', response => {
        const status = response.statusCode || 0;
        if (status >= 400) {
          // Capture the error body so the rejected error includes the K8s API
          // message (e.g. {"message":"..."}), not just the status code.
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let detail = '';
            try {
              const parsed = JSON.parse(text);
              detail = parsed?.message ? `: ${parsed.message}` : '';
            } catch {
              detail = text ? `: ${text.slice(0, 500)}` : '';
            }
            reject(new K8sApiError(status, `stream ${path}: HTTP ${status}${detail}`));
          });
          return;
        }
        resolve(response);
      });
      request.on('error', reject);
      request.end();
    });
  }

  private createRequest(method: string, path: string, contentType = 'application/json', payload?: string) {
    const connection = getKubeConnection();
    const url = new URL(`${connection.server.replace(/\/$/, '')}${path}`);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (connection.token) {
      headers.Authorization = `Bearer ${connection.token}`;
    } else if (connection.username || connection.password) {
      const credentials = `${connection.username || ''}:${connection.password || ''}`;
      headers.Authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    if (payload !== undefined) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const options: https.RequestOptions = { method, headers };
    if (url.protocol === 'https:') {
      if (connection.ca) options.ca = connection.ca;
      if (connection.cert && connection.key) {
        options.cert = connection.cert;
        options.key = connection.key;
      }
      if (connection.insecureSkipTlsVerify) options.rejectUnauthorized = false;
    }
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(url, options);
    request.setTimeout(config.backend.kubernetes.requestTimeoutMs, () => {
      request.destroy(new Error(`k8s request timed out: ${method} ${path}`));
    });
    return request;
  }
}

let api: K8sApi = new HttpK8sApi();

export function getK8sApi(): K8sApi {
  return api;
}

export function setK8sApiForTests(next: K8sApi | null): void {
  api = next ?? new HttpK8sApi();
  if (next === null) resetKubeConnectionCache();
}
