import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { config } from './config.js';
import { BackendError } from './backend-service.js';

const execFileAsync = promisify(execFile);

export interface GitAuth {
  username?: string;
  password?: string;
}

export interface GitValidator {
  validate(url: string, auth: GitAuth): Promise<{ branches: string[] }>;
}

let askpassPath: string | null = null;

export function ensureGitAskpass(): string {
  if (askpassPath && fs.existsSync(askpassPath)) return askpassPath;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploypages-git-'));
  try {
    const file = path.join(dir, 'askpass.sh');
    fs.writeFileSync(
      file,
      [
        '#!/bin/sh',
        'case "$1" in',
        '  *Username*) printf \'%s\\n\' "$DEPLOYPAGES_GIT_USERNAME" ;;',
        '  *Password*) printf \'%s\\n\' "$DEPLOYPAGES_GIT_PASSWORD" ;;',
        '  *) printf \'\\n\' ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    askpassPath = file;
    return file;
  } catch (e) {
    // Clean up the temp dir if writing the askpass script failed, so we don't
    // leak an empty directory on disk.
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

process.once('exit', () => {
  if (askpassPath) {
    fs.rmSync(path.dirname(askpassPath), { recursive: true, force: true });
  }
});

function failureMessage(error: any): string {
  if (error?.killed || error?.signal === 'SIGTERM') {
    return 'Git repository validation timed out';
  }
  const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
  const detail =
    stderr
      .split('\n')
      .map((line: string) => line.trim())
      .filter(Boolean)
      .pop() || (error instanceof Error ? error.message : 'unknown error');
  return `Cannot access repository: ${detail.slice(0, 300)}`;
}

const cliValidator: GitValidator = {
  async validate(url, auth) {
    // Restrict the URL scheme: git can interpret file://, ext:: and other
    // schemes in ways that reach the local filesystem or run arbitrary
    // commands. Only http(s), ssh, and git@ are permitted (consistent with the
    // build runner and project-config validation).
    if (!/^(https:\/\/|http:\/\/|ssh:\/\/|git@)/i.test(url)) {
      throw new BackendError(400, 'Git URL must start with http://, https://, ssh:// or git@');
    }
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (auth.username) {
      env.GIT_ASKPASS = ensureGitAskpass();
      env.GIT_ASKPASS_REQUIRE = 'force';
      env.DEPLOYPAGES_GIT_USERNAME = auth.username;
      env.DEPLOYPAGES_GIT_PASSWORD = auth.password ?? '';
    }
    try {
      const { stdout } = await execFileAsync('git', ['ls-remote', '--heads', url], {
        timeout: config.backend.build.gitValidateTimeoutMs,
        env,
        maxBuffer: 1024 * 1024,
      });
      const branches = stdout
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('\t')[1] ?? '')
        .map(ref => ref.replace(/^refs\/heads\//, ''))
        .filter(Boolean)
        .sort();
      return { branches };
    } catch (error) {
      throw new BackendError(400, failureMessage(error));
    }
  },
};

let validator: GitValidator = cliValidator;

export function getGitValidator(): GitValidator {
  return validator;
}

export function setGitValidatorForTests(next: GitValidator | null): void {
  validator = next ?? cliValidator;
}
