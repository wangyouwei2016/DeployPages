import dotenv from 'dotenv';

dotenv.config();

export type BackendTier = 'small' | 'medium' | 'large';

function parseList(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * Parse an integer environment variable, falling back to `fallback` when the
 * value is missing or non-numeric. Prevents NaN from silently propagating into
 * config (e.g. `Math.max(1, NaN) === NaN`, which defeats minimum guards).
 */
function parseIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseIntEnv(process.env.PORT, 3000),
  database: {
    path: process.env.DATABASE_PATH || './data/platform.db',
  },
  sites: {
    root: process.env.SITES_ROOT || '/var/www/sites',
  },
  domains: {
    console: process.env.CONSOLE_DOMAIN || 'console.example.com',
    site: process.env.SITE_DOMAIN || 'apps.example.net',
  },
  session: {
    secret: process.env.SESSION_SECRET || 'change-this-in-production',
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  },
  quota: {
    maxAppsPerUser: parseIntEnv(process.env.MAX_APPS_PER_USER, 10),
    maxDiskBytesPerUser: parseIntEnv(process.env.MAX_DISK_BYTES_PER_USER, 2 * 1024 * 1024 * 1024), // 2GB
    maxDiskBytesTotal: parseIntEnv(process.env.MAX_DISK_BYTES_TOTAL, 30 * 1024 * 1024 * 1024), // 30GB
  },
  backend: {
    enabled: (process.env.BACKEND_ENABLED || 'false') === 'true',
    kubernetes: {
      kubeconfigPath: process.env.K8S_KUBECONFIG || '',
      context: process.env.K8S_CONTEXT || '',
      apiUrl: process.env.K8S_API_URL || '',
      token: process.env.K8S_TOKEN || '',
      caCertPath: process.env.K8S_CA_CERT_PATH || '',
      namespace: 'deploypages',
      requestTimeoutMs: 15000,
    },
    nodeIps: parseList(process.env.K8S_NODE_IPS),
    imagePullSecret: process.env.K8S_IMAGE_PULL_SECRET || 'deploypages-registry',
    nodePort: {
      min: parseIntEnv(process.env.K8S_NODEPORT_MIN, 30000),
      max: parseIntEnv(process.env.K8S_NODEPORT_MAX, 30999),
    },
    registryPrefixes: parseList(process.env.BACKEND_REGISTRY_PREFIXES),
    tiers: {
      small: { cpu: '250m', memory: '256Mi', cpuMillicores: 250, memoryBytes: 256 * 1024 * 1024 },
      medium: { cpu: '500m', memory: '512Mi', cpuMillicores: 500, memoryBytes: 512 * 1024 * 1024 },
      large: { cpu: '1', memory: '1Gi', cpuMillicores: 1000, memoryBytes: 1024 * 1024 * 1024 },
    } as Record<BackendTier, { cpu: string; memory: string; cpuMillicores: number; memoryBytes: number }>,
    quota: {
      maxAppsPerUser: parseIntEnv(process.env.BACKEND_MAX_APPS_PER_USER, 5),
      maxCpuMillicores: parseIntEnv(process.env.BACKEND_MAX_CPU_MILLICORES, 2000),
      maxMemoryBytes: parseIntEnv(process.env.BACKEND_MAX_MEMORY_BYTES, 4 * 1024 * 1024 * 1024),
      maxStorageGiPerUser: parseIntEnv(process.env.BACKEND_MAX_STORAGE_GI_PER_USER, 50),
    },
    deployTimeoutMs: parseIntEnv(process.env.BACKEND_DEPLOY_TIMEOUT_MS, 120000),
    pollIntervalMs: parseIntEnv(process.env.BACKEND_POLL_INTERVAL_MS, 2000),
    storage: {
      enabled: (process.env.BACKEND_STORAGE_ENABLED || 'false') === 'true',
      storageClassName: process.env.BACKEND_STORAGE_CLASS || 'deploypages',
      defaultSizeGi: parseIntEnv(process.env.BACKEND_STORAGE_SIZE_GI, 5),
      maxSizeGi: parseIntEnv(process.env.BACKEND_STORAGE_MAX_GI, 50),
      defaultMountPath: process.env.BACKEND_STORAGE_MOUNT_PATH || '/data',
      bindTimeoutMs: parseIntEnv(process.env.BACKEND_STORAGE_BIND_TIMEOUT_MS, 60000),
    },
    build: {
      root: process.env.BACKEND_BUILD_ROOT || '/var/lib/deploypages/builds',
      dockerBin: process.env.BACKEND_DOCKER_BIN || 'docker',
      gitBin: process.env.BACKEND_GIT_BIN || 'git',
      registryUsername: process.env.BACKEND_REGISTRY_USERNAME || '',
      registryPassword: process.env.BACKEND_REGISTRY_PASSWORD || '',
      timeoutMs: parseIntEnv(process.env.BACKEND_BUILD_TIMEOUT_MS, 900000),
      concurrency: Math.max(1, parseIntEnv(process.env.BACKEND_BUILD_CONCURRENCY, 1)),
      credentialKey: process.env.BACKEND_CREDENTIAL_KEY || '',
      gitValidateTimeoutMs: parseIntEnv(process.env.BACKEND_GIT_VALIDATE_TIMEOUT_MS, 10000),
    },
    nginxRouter: {
      socketPath: process.env.NGINX_ROUTER_SOCKET || '/run/deploypages/nginx-router.sock',
      timeoutMs: 5000,
    },
  },
  nginx: {
    statusUrl: process.env.NGINX_STATUS_URL || 'http://127.0.0.1:8080/nginx_status',
  },
  sso: {
    enabled: (process.env.SSO_ENABLED || 'false') === 'true',
    clientId: process.env.SSO_CLIENT_ID || '',
    clientSecret: process.env.SSO_CLIENT_SECRET || '',
    authorizeUrl: process.env.SSO_AUTHORIZE_URL || 'https://did-sso-new.bba-app.biz/serveroidclogin',
    tokenUrl: process.env.SSO_TOKEN_URL || 'https://did-sso-new.bba-app.biz/serveroidc/token',
    userinfoUrl: process.env.SSO_USERINFO_URL || 'https://did-sso-new.bba-app.biz/serveroidc/userinfo',
    redirectUri: process.env.SSO_REDIRECT_URI || 'https://deploypages.agentic-ai.ali.bba.cloud.bmw/auth/callback',
    scope: process.env.SSO_SCOPE || 'openid email profile phone',
    userIdField: process.env.SSO_USER_ID_FIELD || 'uid',
    providerLabel: process.env.SSO_PROVIDER_LABEL || 'SSO',
  },
  upload: {
    maxZipSize: 50 * 1024 * 1024, // 50MB
    maxExtractedSize: 200 * 1024 * 1024, // 200MB
    maxFileCount: 2000,
    allowedExtensions: [
      '.html', '.css', '.js', '.json', '.svg',
      '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
      '.woff', '.woff2', '.ttf',
      '.map',
      '.mp3', '.ogg', '.wav', '.aac', '.m4a',
    ],
  },
};

// Fail fast in production when security-critical secrets are missing or still set
// to their insecure placeholder defaults. Development keeps the placeholders so a
// fresh checkout runs without configuration.
const isProduction = config.env === 'production';
const INSECURE_SESSION_SECRET = 'change-this-in-production';
if (isProduction && (!config.session.secret || config.session.secret === INSECURE_SESSION_SECRET)) {
  throw new Error('SESSION_SECRET must be set to a strong value in production (do not use the default placeholder).');
}
if (isProduction && config.sso.enabled && !config.sso.clientSecret) {
  throw new Error('SSO_CLIENT_SECRET must be set when SSO is enabled in production.');
}

// When the backend (K8s hosting) is enabled, the platform needs either a
// kubeconfig path or an API URL + token to talk to the cluster, plus registry
// credentials to push built images. Fail fast in production rather than
// failing at first deploy with a confusing error.
if (isProduction && config.backend.enabled) {
  const hasKubeconfig = !!config.backend.kubernetes.kubeconfigPath;
  const hasApiUrl = !!config.backend.kubernetes.apiUrl;
  if (!hasKubeconfig && !hasApiUrl) {
    throw new Error('K8S_KUBECONFIG or K8S_API_URL must be set when backend hosting is enabled in production.');
  }
  // When using the API URL path (not a kubeconfig, which embeds its own
  // credentials), a service-account token is required to authenticate.
  if (!hasKubeconfig && hasApiUrl && !config.backend.kubernetes.token) {
    throw new Error('K8S_TOKEN must be set when using K8S_API_URL (without kubeconfig) in production.');
  }
  if (!config.backend.build.registryUsername || !config.backend.build.registryPassword) {
    throw new Error('BACKEND_REGISTRY_USERNAME and BACKEND_REGISTRY_PASSWORD must be set when backend hosting is enabled in production.');
  }
}

