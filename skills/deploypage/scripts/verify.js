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
  let config;
  try {
    config = loadConfig({ apiUrl: args['api-url'], apiKey: args['api-key'], insecure: args.insecure });
  } catch (e) {
    fail(e.code || 'CONFIG_ERROR', e.message);
  }

  const api = new ApiClient({ baseUrl: config.apiUrl, apiKey: config.apiKey });
  try {
    const res = await api.get('/api/auth/me');
    out({
      success: true,
      user: {
        userId: res.user?.userId ?? res.user?.id,
        email: res.user?.email,
        isAdmin: res.user?.isAdmin,
      },
      apiUrl: config.apiUrl,
    });
  } catch (e) {
    fail('VERIFY_ERROR', e.message, { status: e.status, body: e.body });
  }
}

main().catch(err => fail('UNEXPECTED', err.message));
