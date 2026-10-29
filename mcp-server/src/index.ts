import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';

const baseUrl = process.env.PLATFORM_API_URL || 'http://localhost:3000';
const apiKey = process.env.PLATFORM_API_KEY || '';

if (!apiKey) {
  console.error('Error: PLATFORM_API_KEY environment variable is required');
  process.exit(1);
}

let siteDomain = '';
async function getSiteDomain(): Promise<string> {
  if (siteDomain) return siteDomain;
  try {
    const res = await fetch(`${baseUrl}/api/apps/config`);
    const data = await res.json() as any;
    siteDomain = data.siteDomain || 'example.com';
  } catch {
    siteDomain = 'example.com';
  }
  return siteDomain;
}

async function apiRequest(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const url = `${baseUrl}${path}`;
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${apiKey}`,
  };

  let fetchBody: string | FormData | undefined;
  if (body instanceof FormData) {
    fetchBody = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  const res = await fetch(url, { method, headers, body: fetchBody });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
}

function successResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

const server = new McpServer({
  name: 'static-publish-platform',
  version: '1.0.0',
});

server.tool(
  'list_apps',
  'List all apps for the authenticated user',
  {},
  async () => {
    try {
      const domain = await getSiteDomain();
      const { status, data } = await apiRequest('GET', '/api/apps');
      if (status === 401) return errorResult('Authentication failed. Check your PLATFORM_API_KEY.');
      if (status >= 400) return errorResult(data.error || `Request failed (HTTP ${status})`);

      const apps = data.apps.map((app: any) => ({
        slug: app.slug,
        title: app.title,
        siteUrl: app.activeVersionId ? `https://${app.slug}.${domain}` : '(not published)',
        createdAt: app.createdAt,
      }));

      return successResult({ apps });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'create_app',
  'Create a new app with a slug and title. Returns the site URL.',
  { slug: z.string().describe('URL-safe slug (lowercase letters, digits, hyphens, must start with letter)'), title: z.string().describe('Human-readable title') },
  async ({ slug, title }) => {
    try {
      const domain = await getSiteDomain();
      const { status, data } = await apiRequest('POST', '/api/apps', { slug, title });
      if (status === 401) return errorResult('Authentication failed.');
      if (status === 409) return errorResult(`Slug "${slug}" is already taken.`);
      if (status === 403) return errorResult(data.error || 'Quota exceeded.');
      if (status >= 400) return errorResult(data.error || `Request failed (HTTP ${status})`);

      return successResult({
        message: `App "${title}" created successfully.`,
        app: data.app,
        siteUrl: `https://${slug}.${domain}`,
      });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'upload_version',
  'Upload a zip file as a new version for an app. The file is read from a local path.',
  { slug: z.string().describe('App slug'), file_path: z.string().describe('Absolute path to the zip file on local disk') },
  async ({ slug, file_path }) => {
    try {
      const domain = await getSiteDomain();
      const resolvedPath = path.resolve(file_path);
      if (!fs.existsSync(resolvedPath)) {
        return errorResult(`File not found: ${resolvedPath}`);
      }

      const fileBuffer = fs.readFileSync(resolvedPath);
      const formData = new FormData();
      formData.append('bundle', new Blob([fileBuffer], { type: 'application/zip' }), path.basename(resolvedPath));

      const url = `${baseUrl}/api/apps/${slug}/versions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}` },
        body: formData,
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 401) return errorResult('Authentication failed.');
      if (res.status === 404) return errorResult(`App "${slug}" not found.`);
      if (res.status === 403) return errorResult(data.error || 'Quota exceeded or not authorized.');
      if (res.status === 400) return errorResult(data.error || 'Invalid zip file.');
      if (res.status >= 400) return errorResult(data.error || `Upload failed (HTTP ${res.status})`);

      return successResult({
        message: `Version ${data.version.versionNumber} published for "${slug}".`,
        version: data.version,
        siteUrl: `https://${slug}.${domain}`,
      });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'list_versions',
  'List all versions for an app',
  { slug: z.string().describe('App slug') },
  async ({ slug }) => {
    try {
      const { status, data } = await apiRequest('GET', `/api/apps/${slug}/versions`);
      if (status === 401) return errorResult('Authentication failed.');
      if (status === 404) return errorResult(`App "${slug}" not found.`);
      if (status === 403) return errorResult('Not authorized.');
      if (status >= 400) return errorResult(data.error || `Request failed (HTTP ${status})`);

      return successResult({ slug, versions: data.versions });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'rollback',
  'Rollback an app to a previous version',
  { slug: z.string().describe('App slug'), version_number: z.number().describe('Version number to rollback to') },
  async ({ slug, version_number }) => {
    try {
      const domain = await getSiteDomain();
      const { status, data } = await apiRequest('POST', `/api/apps/${slug}/rollback`, { versionNumber: version_number });
      if (status === 401) return errorResult('Authentication failed.');
      if (status === 404) return errorResult(data.error || `App "${slug}" or version ${version_number} not found.`);
      if (status === 403) return errorResult('Not authorized.');
      if (status >= 400) return errorResult(data.error || `Rollback failed (HTTP ${status})`);

      return successResult({
        message: data.message || `Rolled back "${slug}" to version ${version_number}.`,
        version: data.version,
        siteUrl: `https://${slug}.${domain}`,
      });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'delete_app',
  'Delete an app and all its versions. The slug will be permanently reserved.',
  { slug: z.string().describe('App slug to delete') },
  async ({ slug }) => {
    try {
      const { status, data } = await apiRequest('DELETE', `/api/apps/${slug}`);
      if (status === 401) return errorResult('Authentication failed.');
      if (status === 404) return errorResult(`App "${slug}" not found.`);
      if (status === 403) return errorResult('Not authorized.');
      if (status >= 400) return errorResult(data.error || `Delete failed (HTTP ${status})`);

      return successResult({
        message: `App "${slug}" deleted. The slug is permanently reserved.`,
      });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

server.tool(
  'get_quota',
  'Get current quota usage (apps count and disk space)',
  {},
  async () => {
    try {
      const { status, data } = await apiRequest('GET', '/api/quota');
      if (status === 401) return errorResult('Authentication failed.');
      if (status >= 400) return errorResult(data.error || `Request failed (HTTP ${status})`);

      return successResult({
        apps: { used: data.apps.used, limit: data.apps.limit },
        disk: { used: data.disk.used, limit: data.disk.limit },
      });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
