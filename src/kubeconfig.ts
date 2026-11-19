import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

export class KubeconfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KubeconfigError';
  }
}

export interface KubeConnection {
  server: string;
  token?: string;
  username?: string;
  password?: string;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  insecureSkipTlsVerify?: boolean;
}

interface ClusterConfig {
  server?: string;
  'certificate-authority'?: string;
  'certificate-authority-data'?: string;
  'insecure-skip-tls-verify'?: boolean;
}

interface UserConfig {
  token?: string;
  tokenFile?: string;
  username?: string;
  password?: string;
  'client-certificate'?: string;
  'client-certificate-data'?: string;
  'client-key'?: string;
  'client-key-data'?: string;
  exec?: unknown;
  'auth-provider'?: unknown;
}

interface ContextConfig {
  cluster?: string;
  user?: string;
}

interface NamedEntry<T> {
  name?: string;
  cluster?: T;
  user?: T;
  context?: T;
}

interface KubeconfigDocument {
  'current-context'?: string;
  clusters?: Array<NamedEntry<ClusterConfig>>;
  users?: Array<NamedEntry<UserConfig>>;
  contexts?: Array<NamedEntry<ContextConfig>>;
}

export function resolveKubeconfig(filePath: string, contextName?: string): KubeConnection {
  const resolvedPath = path.resolve(filePath);
  const baseDir = path.dirname(resolvedPath);
  const doc = readDocument(resolvedPath);

  const selectedContext = (contextName || '').trim() || doc['current-context'];
  if (!selectedContext) {
    throw new KubeconfigError(`kubeconfig ${resolvedPath} has no current-context; set K8S_CONTEXT to choose one`);
  }

  const contextEntry = (doc.contexts || []).find(entry => entry.name === selectedContext);
  if (!contextEntry) {
    throw new KubeconfigError(`kubeconfig ${resolvedPath} has no context named "${selectedContext}"`);
  }
  const context = contextEntry.context || {};

  const clusterName = (context.cluster || '').trim();
  if (!clusterName) {
    throw new KubeconfigError(`context "${selectedContext}" does not reference a cluster`);
  }
  const clusterEntry = (doc.clusters || []).find(entry => entry.name === clusterName);
  if (!clusterEntry?.cluster) {
    throw new KubeconfigError(`context "${selectedContext}" references unknown cluster "${clusterName}"`);
  }
  const cluster = clusterEntry.cluster;

  const server = (cluster.server || '').trim();
  if (!server) {
    throw new KubeconfigError(`cluster "${clusterName}" in kubeconfig ${resolvedPath} has no server`);
  }
  assertHttpUrl(server, clusterName);

  const connection: KubeConnection = { server };

  const caData = (cluster['certificate-authority-data'] || '').trim();
  const caFile = (cluster['certificate-authority'] || '').trim();
  if (caData) {
    connection.ca = decodeBase64(caData, `certificate-authority-data for cluster "${clusterName}"`);
  } else if (caFile) {
    connection.ca = readFile(
      resolvePath(baseDir, caFile),
      `certificate authority for cluster "${clusterName}"`,
    );
  }
  if (cluster['insecure-skip-tls-verify'] === true) {
    connection.insecureSkipTlsVerify = true;
  }

  const userName = (context.user || '').trim();
  if (userName) {
    const userEntry = (doc.users || []).find(entry => entry.name === userName);
    if (!userEntry?.user) {
      throw new KubeconfigError(`context "${selectedContext}" references unknown user "${userName}"`);
    }
    applyUser(connection, userEntry.user, baseDir, userName);
  }

  return connection;
}

function applyUser(
  connection: KubeConnection,
  user: UserConfig,
  baseDir: string,
  userName: string,
): void {
  if (user.exec) {
    throw new KubeconfigError(
      `user "${userName}" uses an exec credential plugin, which is not supported; provide a kubeconfig with a static token or client certificate`,
    );
  }
  if (user['auth-provider']) {
    const provider = (user['auth-provider'] as { name?: string }).name || 'unknown';
    throw new KubeconfigError(
      `user "${userName}" uses auth-provider "${provider}", which is not supported; provide a kubeconfig with a static token or client certificate`,
    );
  }

  const token = (user.token || '').trim();
  const tokenFile = (user.tokenFile || '').trim();
  if (token) {
    connection.token = token;
  } else if (tokenFile) {
    const value = readFile(resolvePath(baseDir, tokenFile), `tokenFile for user "${userName}"`)
      .toString('utf8')
      .trim();
    if (!value) {
      throw new KubeconfigError(`tokenFile for user "${userName}" is empty`);
    }
    connection.token = value;
  }

  if (user.username || user.password) {
    connection.username = user.username || '';
    connection.password = user.password || '';
  }

  const certData = (user['client-certificate-data'] || '').trim();
  const certFile = (user['client-certificate'] || '').trim();
  const keyData = (user['client-key-data'] || '').trim();
  const keyFile = (user['client-key'] || '').trim();
  if (certData || certFile || keyData || keyFile) {
    if (!(certData || certFile) || !(keyData || keyFile)) {
      throw new KubeconfigError(
        `user "${userName}" must provide both client-certificate and client-key`,
      );
    }
    connection.cert = certData
      ? decodeBase64(certData, `client-certificate-data for user "${userName}"`)
      : readFile(resolvePath(baseDir, certFile), `client certificate for user "${userName}"`);
    connection.key = keyData
      ? decodeBase64(keyData, `client-key-data for user "${userName}"`)
      : readFile(resolvePath(baseDir, keyFile), `client key for user "${userName}"`);
  }
}

function readDocument(filePath: string): KubeconfigDocument {
  const text = readFile(filePath, 'kubeconfig').toString('utf8');
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (err) {
    const reason = (err as { reason?: string }).reason || 'parse failed';
    throw new KubeconfigError(`kubeconfig ${filePath} is not valid YAML: ${reason}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KubeconfigError(`kubeconfig ${filePath} does not contain a mapping`);
  }
  return parsed as KubeconfigDocument;
}

function assertHttpUrl(server: string, clusterName: string): void {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new KubeconfigError(`cluster "${clusterName}" has an invalid server URL: ${server}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new KubeconfigError(
      `cluster "${clusterName}" server must use http or https: ${server}`,
    );
  }
}

function resolvePath(baseDir: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(baseDir, value);
}

function readFile(filePath: string, label: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    throw new KubeconfigError(`cannot read ${label} at ${filePath}: ${(err as Error).message}`);
  }
}

function decodeBase64(value: string, label: string): Buffer {
  // Buffer.from(value, 'base64') silently ignores invalid characters and
  // decodes whatever it can, so corrupted data passes validation as long as it
  // yields at least one byte. Validate against a strict base64 pattern and
  // require round-trip equality so garbage is rejected up front with a clear
  // error instead of producing cryptic TLS failures downstream.
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new KubeconfigError(`${label} is not valid base64`);
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== trimmed) {
    throw new KubeconfigError(`${label} is empty or not valid base64`);
  }
  return decoded;
}
