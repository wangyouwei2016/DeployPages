import { existsSync, statSync, readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { loadConfig, parseArgs } from './lib/config.js';
import { ApiClient } from './lib/api.js';
import { createZip } from './lib/zip.js';
import { detectBuild, detectSourceDir, runBuild } from './lib/build.js';

const SLUG_REGEX = /^[a-z][a-z0-9-]*$/;

function out(result) {
  console.log(JSON.stringify(result, null, 2));
}

function fail(code, error, extra = {}) {
  out({ success: false, error, code, ...extra });
  process.exit(1);
}

function isValidSlug(slug) {
  return SLUG_REGEX.test(slug);
}

function deriveSlug(sourceDir, projectRoot) {
  const pkgPath = resolve(projectRoot, 'package.json');
  let base = basename(sourceDir);
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg.name) base = pkg.name;
    } catch {
      // ignore
    }
  }
  const normalized = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '');
  return normalized || 'site';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const projectRoot = args['project-root'] ? resolve(args['project-root']) : process.cwd();

  let sourceDir;
  let buildInfo = null;

  if (args.dir) {
    sourceDir = resolve(args.dir);
  } else {
    const hasBuildScript = detectBuild(projectRoot);
    const shouldBuild = !args['no-build'] && (args.build || hasBuildScript);

    if (shouldBuild && hasBuildScript) {
      buildInfo = runBuild(projectRoot);
      sourceDir = resolve(projectRoot, buildInfo.outputDir);
    } else {
      sourceDir = detectSourceDir(projectRoot);
    }
  }

  if (!existsSync(sourceDir)) {
    fail('SOURCE_NOT_FOUND', `Source directory not found: ${sourceDir}`);
  }
  if (!statSync(sourceDir).isDirectory()) {
    fail('SOURCE_NOT_DIR', `Source path is not a directory: ${sourceDir}`);
  }

  let slug = args.app || args.slug;
  if (!slug) {
    slug = deriveSlug(sourceDir, projectRoot);
  }
  if (!isValidSlug(slug)) {
    fail('INVALID_SLUG', `Invalid slug: ${slug}. Must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.`);
  }

  const title = args.title || slug;

  let config;
  try {
    config = loadConfig({
      cwd: projectRoot,
      apiUrl: args['api-url'],
      apiKey: args['api-key'],
      insecure: args.insecure,
    });
  } catch (e) {
    fail(e.code || 'CONFIG_ERROR', e.message, {
      help: 'Set STATIC_PUBLISH_API_URL and STATIC_PUBLISH_API_KEY environment variables, or create .static-publish.json with { "apiUrl": "...", "apiKey": "..." }.',
    });
  }

  const api = new ApiClient({ baseUrl: config.apiUrl, apiKey: config.apiKey });

  try {
    const appsRes = await api.get('/api/apps');
    const existing = appsRes.apps.find(a => a.slug === slug);
    if (!existing) {
      await api.post('/api/apps', { slug, title });
    }
  } catch (e) {
    fail('APP_ERROR', e.message, { status: e.status, body: e.body });
  }

  let zipResult;
  try {
    zipResult = await createZip(sourceDir);
  } catch (e) {
    fail('ZIP_ERROR', e.message);
  }

  try {
    const form = new FormData();
    const blob = new Blob([zipResult.zipBuffer], { type: 'application/zip' });
    form.append('bundle', blob, 'bundle.zip');

    const uploadRes = await api.postMultipart(`/api/apps/${slug}/versions`, form);
    const version = uploadRes.version;

    const configRes = await api.get('/api/apps/config');
    const siteDomain = configRes.siteDomain;
    const protocol = siteDomain.includes('://') ? '' : 'https://';
    const url = `${protocol}${slug}.${siteDomain}`;

    out({
      success: true,
      slug,
      version: version.versionNumber,
      url,
      bundleSize: zipResult.totalSize,
      fileCount: zipResult.fileCount,
      zipSize: zipResult.zipSize,
      created: version.createdAt,
      buildInfo: buildInfo ? { framework: buildInfo.framework, outputDir: buildInfo.outputDir } : undefined,
      skippedFiles: zipResult.skipped.length > 0 ? zipResult.skipped : undefined,
    });
  } catch (e) {
    fail('UPLOAD_ERROR', e.message, { status: e.status, body: e.body });
  }
}

main().catch(err => fail('UNEXPECTED', err.message));
