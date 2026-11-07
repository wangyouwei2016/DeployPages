import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { KubeconfigError, resolveKubeconfig } from './kubeconfig.js';
import { getKubeConnection, resetKubeConnectionCache } from './k8s-connection.js';
import { config } from './config.js';
import { getK8sApi, setK8sApiForTests } from './k8s-client.js';

const tokenKubeconfig = `apiVersion: v1
kind: Config
current-context: prod
clusters:
  - name: cluster-a
    cluster:
      server: https://10.0.0.1:6443
      insecure-skip-tls-verify: true
  - name: cluster-b
    cluster:
      server: https://10.0.0.2:6443
contexts:
  - name: prod
    context:
      cluster: cluster-a
      user: deployer
  - name: other
    context:
      cluster: cluster-b
      user: deployer
users:
  - name: deployer
    user:
      token: static-token
`;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-kubeconfig-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string | Buffer): string {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function writeKubeconfig(content: string): string {
  return write('config', content);
}

describe('resolveKubeconfig', () => {
  it('loads the current context with a static token', () => {
    const file = writeKubeconfig(tokenKubeconfig);
    const connection = resolveKubeconfig(file);
    expect(connection).toMatchObject({
      server: 'https://10.0.0.1:6443',
      token: 'static-token',
      insecureSkipTlsVerify: true,
    });
  });

  it('uses an explicitly selected context', () => {
    const file = writeKubeconfig(tokenKubeconfig);
    const connection = resolveKubeconfig(file, 'other');
    expect(connection.server).toBe('https://10.0.0.2:6443');
  });

  it('reads tokenFile relative to the kubeconfig', () => {
    write('tokens/api', 'file-token\n');
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: https://10.0.0.3:6443 }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user: { tokenFile: tokens/api }
`);
    expect(resolveKubeconfig(file).token).toBe('file-token');
  });

  it('loads client certificates from relative paths', () => {
    write('certs/client.crt', 'CERT');
    write('certs/client.key', 'KEY');
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster:
      server: https://10.0.0.4:6443
      certificate-authority: certs/ca.crt
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user:
      client-certificate: certs/client.crt
      client-key: certs/client.key
`);
    write('certs/ca.crt', 'CA');
    const connection = resolveKubeconfig(file);
    expect(connection.cert?.toString()).toBe('CERT');
    expect(connection.key?.toString()).toBe('KEY');
    expect(connection.ca?.toString()).toBe('CA');
  });

  it('decodes inline certificate data', () => {
    const cert = Buffer.from('INLINE-CERT').toString('base64');
    const key = Buffer.from('INLINE-KEY').toString('base64');
    const ca = Buffer.from('INLINE-CA').toString('base64');
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster:
      server: https://10.0.0.5:6443
      certificate-authority-data: ${ca}
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user:
      client-certificate-data: ${cert}
      client-key-data: ${key}
`);
    const connection = resolveKubeconfig(file);
    expect(connection.cert?.toString()).toBe('INLINE-CERT');
    expect(connection.key?.toString()).toBe('INLINE-KEY');
    expect(connection.ca?.toString()).toBe('INLINE-CA');
  });

  it('supports basic auth', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: http://10.0.0.6:8080 }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user: { username: alice, password: secret }
`);
    expect(resolveKubeconfig(file)).toMatchObject({ username: 'alice', password: 'secret' });
  });

  it('rejects exec credential plugins', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: https://10.0.0.7:6443 }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user:
      exec:
        command: kubelogin
`);
    expect(() => resolveKubeconfig(file)).toThrow(KubeconfigError);
    expect(() => resolveKubeconfig(file)).toThrow(/exec credential plugin/);
  });

  it('rejects auth-provider entries', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: https://10.0.0.7:6443 }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user:
      auth-provider: { name: oidc }
`);
    expect(() => resolveKubeconfig(file)).toThrow(/auth-provider "oidc"/);
  });

  it('fails without a current context', () => {
    const file = writeKubeconfig('apiVersion: v1\nclusters: []\n');
    expect(() => resolveKubeconfig(file)).toThrow(/no current-context/);
  });

  it('fails for an unknown context', () => {
    const file = writeKubeconfig(tokenKubeconfig);
    expect(() => resolveKubeconfig(file, 'missing')).toThrow(/no context named "missing"/);
  });

  it('fails for an unknown cluster', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
contexts:
  - name: c
    context: { cluster: missing }
`);
    expect(() => resolveKubeconfig(file)).toThrow(/unknown cluster "missing"/);
  });

  it('fails when the cluster has no server', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: {}
contexts:
  - name: c
    context: { cluster: cl }
`);
    expect(() => resolveKubeconfig(file)).toThrow(/has no server/);
  });

  it('reports malformed YAML without echoing the file contents', () => {
    const file = writeKubeconfig('token: supersecret\n  bad: [\n');
    let message = '';
    try {
      resolveKubeconfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not valid YAML/);
    expect(message).not.toContain('supersecret');
  });

  it('fails when only one half of a client certificate pair is present', () => {
    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: https://10.0.0.8:6443 }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user: { client-certificate-data: ${Buffer.from('CERT').toString('base64')} }
`);
    expect(() => resolveKubeconfig(file)).toThrow(/both client-certificate and client-key/);
  });
});

describe('getKubeConnection', () => {
  const original = { ...config.backend.kubernetes };

  beforeEach(() => {
    resetKubeConnectionCache();
    config.backend.kubernetes.kubeconfigPath = '';
    config.backend.kubernetes.context = '';
    config.backend.kubernetes.apiUrl = '';
    config.backend.kubernetes.token = '';
    config.backend.kubernetes.caCertPath = '';
  });

  afterEach(() => {
    Object.assign(config.backend.kubernetes, original);
    resetKubeConnectionCache();
  });

  it('resolves the configured kubeconfig file', () => {
    const file = writeKubeconfig(tokenKubeconfig);
    config.backend.kubernetes.kubeconfigPath = file;
    resetKubeConnectionCache();
    expect(getKubeConnection()).toMatchObject({ server: 'https://10.0.0.1:6443', token: 'static-token' });
  });

  it('applies the configured context override', () => {
    const file = writeKubeconfig(tokenKubeconfig);
    config.backend.kubernetes.kubeconfigPath = file;
    config.backend.kubernetes.context = 'other';
    resetKubeConnectionCache();
    expect(getKubeConnection().server).toBe('https://10.0.0.2:6443');
  });

  it('rejects mixing kubeconfig with explicit credentials', () => {
    config.backend.kubernetes.kubeconfigPath = '/tmp/does-not-matter';
    config.backend.kubernetes.apiUrl = 'https://10.0.0.9:6443';
    resetKubeConnectionCache();
    expect(() => getKubeConnection()).toThrow(/not both/);
  });

  it('falls back to the explicit API URL', () => {
    config.backend.kubernetes.apiUrl = 'https://10.0.0.10:6443';
    config.backend.kubernetes.token = 'explicit-token';
    resetKubeConnectionCache();
    expect(getKubeConnection()).toMatchObject({
      server: 'https://10.0.0.10:6443',
      token: 'explicit-token',
    });
  });

  it('fails when nothing is configured', () => {
    expect(() => getKubeConnection()).toThrow(/not configured/);
  });

  it('sends kubeconfig credentials to the API server', async () => {
    const requests: Array<{ url?: string; authorization?: string }> = [];
    const server = http.createServer((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"items":[]}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const file = writeKubeconfig(`apiVersion: v1
current-context: c
clusters:
  - name: cl
    cluster: { server: http://127.0.0.1:${port} }
contexts:
  - name: c
    context: { cluster: cl, user: u }
users:
  - name: u
    user: { token: kube-token }
`);
    config.backend.kubernetes.kubeconfigPath = file;
    resetKubeConnectionCache();
    setK8sApiForTests(null);

    try {
      await getK8sApi().listPods('app=1');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe('Bearer kube-token');
    expect(requests[0].url).toBe('/api/v1/namespaces/deploypages/pods?labelSelector=app%3D1');
  });
});
