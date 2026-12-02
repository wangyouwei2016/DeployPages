import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const eq = key.indexOf('=');
      if (eq !== -1) {
        args[key.slice(0, eq)] = key.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        args[key] = argv[i + 1];
        i++;
      } else {
        args[key] = true;
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const key = arg.slice(1);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        args[key] = argv[i + 1];
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(arg);
    }
  }
  return args;
}

function findConfigFile(startDir) {
  let dir = resolve(startDir);
  const root = resolve('/');
  while (true) {
    const candidate = join(dir, '.static-publish.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir || dir === root) break;
    dir = parent;
  }
  return null;
}

export function loadConfig({ cwd = process.cwd(), apiUrl: apiUrlArg, apiKey: apiKeyArg, insecure = false } = {}) {
  const shouldDisableTls = insecure || process.env.STATIC_PUBLISH_INSECURE === '1' || process.env.STATIC_PUBLISH_INSECURE === 'true';
  if (shouldDisableTls) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }

  let apiUrl = apiUrlArg || process.env.STATIC_PUBLISH_API_URL || undefined;
  let apiKey = apiKeyArg || process.env.STATIC_PUBLISH_API_KEY || undefined;
  let source = 'cli-flag/environment';

  if (!apiUrl || !apiKey) {
    const configPath = findConfigFile(cwd);
    if (configPath) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      } catch (e) {
        throw configError('INVALID_CONFIG', `Failed to parse ${configPath}: ${e.message}`);
      }
      if (!apiUrl) apiUrl = parsed.apiUrl || parsed.url;
      if (!apiKey) apiKey = parsed.apiKey || parsed.key;
      source = 'config-file';
    }
  }

  if (!apiUrl) {
    throw configError(
      'MISSING_CONFIG',
      'Missing Static Publish Platform API URL. Set STATIC_PUBLISH_API_URL, or add "apiUrl" to .static-publish.json.'
    );
  }

  if (!apiKey) {
    throw configError(
      'MISSING_CONFIG',
      'Missing Static Publish Platform API Key. Set STATIC_PUBLISH_API_KEY, or add "apiKey" to .static-publish.json.'
    );
  }

  return { apiUrl: apiUrl.replace(/\/$/, ''), apiKey, source };
}

function configError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
