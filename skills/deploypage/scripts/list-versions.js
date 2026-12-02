import { loadConfig, parseArgs } from './lib/config.js';
import { ApiClient } from './lib/api.js';

function out(result) {
  console.log(JSON.stringify(result, null, 2));
}

function fail(code, error, extra = {}) {
  out({ success: false, error, code, ...extra });
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const slug = args.app || args.slug;
  if (!slug) {
    fail('MISSING_ARG', 'Missing --app <slug> argument.');
  }

  let config;
  try {
    config = loadConfig({ apiUrl: args['api-url'], apiKey: args['api-key'], insecure: args.insecure });
  } catch (e) {
    fail(e.code || 'CONFIG_ERROR', e.message);
  }

  const api = new ApiClient({ baseUrl: config.apiUrl, apiKey: config.apiKey });
  try {
    const res = await api.get(`/api/apps/${slug}/versions`);
    out({ success: true, slug, versions: res.versions });
  } catch (e) {
    fail('LIST_VERSIONS_ERROR', e.message, { status: e.status, body: e.body });
  }
}

main().catch(err => fail('UNEXPECTED', err.message));
