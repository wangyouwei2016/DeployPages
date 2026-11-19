import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from './config.js';
import { ensureGitAskpass } from './git-validate.js';

export interface BuildRequest {
  appId: number;
  gitUrl: string;
  gitBranch: string;
  dockerfilePath: string;
  imageRepo: string;
  gitCredentials: { username: string; password: string } | null;
}

export interface BuildResult {
  imageRef: string;
  digest: string;
  commit: string;
  log: string;
}

export type BuildStep = 'clone' | 'commit' | 'registry' | 'build' | 'push' | 'digest';

export type BuildStepCallback = (step: BuildStep, status: 'running' | 'succeeded' | 'failed') => void;

/** Stream build command output line-by-line as it is produced. */
export type BuildOutputCallback = (step: BuildStep, line: string) => void;

export interface BuildRunner {
  build(request: BuildRequest, onStep?: BuildStepCallback, onOutput?: BuildOutputCallback): Promise<BuildResult>;
}

export class BuildError extends Error {
  readonly log: string;
  readonly output: { stdout: string; stderr: string } | null;
  constructor(message: string, log = '', output: { stdout: string; stderr: string } | null = null) {
    super(message);
    this.name = 'BuildError';
    this.log = log;
    this.output = output;
  }
}

const OUTPUT_LIMIT = 64 * 1024;
const LOG_LIMIT = 2000;

export function registryOf(imageRepo: string): string {
  return imageRepo.split('/')[0];
}

export function parseRepoDigest(raw: string, imageRepo: string): string {
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    entries = null;
  }
  const match = Array.isArray(entries)
    ? entries.find(entry => typeof entry === 'string' && entry.startsWith(`${imageRepo}@`))
    : undefined;
  const digest = typeof match === 'string' ? match.slice(imageRepo.length + 1) : '';
  if (!/^sha256:[0-9a-f]{64}$/i.test(digest)) {
    throw new BuildError('Registry did not report an image digest after push');
  }
  return digest;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function appendCapped(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

function lastLine(value: string): string {
  return (
    value
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .pop() ?? ''
  );
}

function runCommand(
  command: string,
  args: string[],
  options: { label: string; env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number; stdin?: string },
  step: BuildStep,
  onOutput?: BuildOutputCallback,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let lineBuffer = '';

    const emitLines = (chunk: string) => {
      if (!onOutput) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed) onOutput(step, trimmed);
      }
    };

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(options.timeoutMs, 1000));

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new BuildError(message, '', { stdout, stderr }));
    };

    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      stdout = appendCapped(stdout, text);
      emitLines(text);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      stderr = appendCapped(stderr, text);
      emitLines(text);
    });

    child.on('error', error => {
      fail(`${options.label} could not start: ${error.message}`);
    });

    child.on('close', code => {
      if (settled) return;
      if (lineBuffer.trim() && onOutput) {
        onOutput(step, lineBuffer.trimEnd());
        lineBuffer = '';
      }
      if (timedOut) {
        fail(`${options.label} timed out`);
        return;
      }
      if (code === 0) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr });
        return;
      }
      const detail = lastLine(stderr) || lastLine(stdout);
      fail(`${options.label} failed${detail ? `: ${detail}` : ` (exit ${code})`}`);
    });

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

type LogSource = CommandResult | { stdout: string; stderr: string };

function logLines(...parts: LogSource[]): string {
  return parts
    .flatMap(part => `${part.stdout}\n${part.stderr}`.split('\n'))
    .map(line => line.trimEnd())
    .filter(Boolean)
    .slice(-LOG_LIMIT)
    .join('\n');
}

class LocalDockerBuildRunner implements BuildRunner {
  async build(request: BuildRequest, onStep?: BuildStepCallback, onOutput?: BuildOutputCallback): Promise<BuildResult> {
    const build = config.backend.build;
    const workspaceRoot = build.root;
    fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });

    const workspace = fs.mkdtempSync(path.join(workspaceRoot, `app-${request.appId}-`));
    let dockerConfig: string;
    try {
      dockerConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'deploypages-docker-'));
    } catch (e) {
      // Don't leak the workspace dir if the docker config dir couldn't be created.
      fs.rmSync(workspace, { recursive: true, force: true });
      throw e;
    }
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      DOCKER_CONFIG: dockerConfig,
      DOCKER_CLI_HINTS: 'false',
    };

    // Validate git inputs to prevent argument injection: a branch or URL
    // beginning with "-" could inject extra git options (e.g. --upload-pack).
    if (request.gitBranch.startsWith('-')) {
      throw new BuildError('Invalid git branch: must not start with "-"');
    }
    if (!/^(https:\/\/|http:\/\/|ssh:\/\/|git@)/i.test(request.gitUrl)) {
      throw new BuildError('Invalid git URL: must use http(s)://, ssh://, or git@ scheme');
    }

    // Scope git credentials to git commands only. The docker build/push/inspect
    // commands use dockerEnv, which does NOT carry DEPLOYPAGES_GIT_* or
    // GIT_ASKPASS*, so a malicious Dockerfile's RUN steps cannot exfiltrate them.
    const gitEnv: NodeJS.ProcessEnv = { ...baseEnv };
    const dockerEnv: NodeJS.ProcessEnv = { ...baseEnv };
    if (request.gitCredentials) {
      gitEnv.GIT_ASKPASS = ensureGitAskpass();
      gitEnv.GIT_ASKPASS_REQUIRE = 'force';
      gitEnv.DEPLOYPAGES_GIT_USERNAME = request.gitCredentials.username;
      gitEnv.DEPLOYPAGES_GIT_PASSWORD = request.gitCredentials.password;
    }

    const deadline = Date.now() + build.timeoutMs;
    const remaining = () => {
      const left = deadline - Date.now();
      if (left <= 0) throw new BuildError('Build timed out');
      return left;
    };

    const image = request.imageRepo;
    const registry = registryOf(image);
    let tagged: string | null = null;
    let step: BuildStep = 'clone';
    const parts: CommandResult[] = [];

    try {
      onStep?.(step, 'running');
      const clone = await runCommand(
        build.gitBin,
        [
          'clone',
          '--depth',
          '1',
          '--single-branch',
          '--branch',
          request.gitBranch,
          '--',
          request.gitUrl,
          workspace,
        ],
        { label: 'git clone', env: gitEnv, timeoutMs: remaining() },
        step,
        onOutput,
      );
      onStep?.(step, 'succeeded');
      parts.push(clone);

      step = 'commit';
      onStep?.(step, 'running');
      const commitResult = await runCommand(build.gitBin, ['rev-parse', 'HEAD'], {
        label: 'git rev-parse',
        env: gitEnv,
        cwd: workspace,
        timeoutMs: remaining(),
      }, step, onOutput);
      const commit = commitResult.stdout.trim();
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
        throw new BuildError('Could not determine the built Git commit', logLines(...parts));
      }
      onStep?.(step, 'succeeded');
      parts.push(commitResult);
      const tag = commit.slice(0, 12);
      tagged = `${image}:${tag}`;

      step = 'registry';
      onStep?.(step, 'running');
      const login = await runCommand(
        build.dockerBin,
        ['login', registry, '-u', build.registryUsername, '--password-stdin'],
        {
          label: 'docker login',
          env: dockerEnv,
          timeoutMs: remaining(),
          stdin: `${build.registryPassword}\n`,
        },
        step,
      );
      onStep?.(step, 'succeeded');
      parts.push(login);

      step = 'build';
      onStep?.(step, 'running');
      const buildResult = await runCommand(
        build.dockerBin,
        ['build', '-f', request.dockerfilePath, '-t', tagged, workspace],
        { label: 'docker build', env: dockerEnv, cwd: workspace, timeoutMs: remaining() },
        step,
        onOutput,
      );
      onStep?.(step, 'succeeded');
      parts.push(buildResult);

      step = 'push';
      onStep?.(step, 'running');
      const push = await runCommand(build.dockerBin, ['push', tagged], {
        label: 'docker push',
        env: dockerEnv,
        timeoutMs: remaining(),
      }, step, onOutput);
      onStep?.(step, 'succeeded');
      parts.push(push);

      step = 'digest';
      onStep?.(step, 'running');
      const inspect = await runCommand(
        build.dockerBin,
        ['image', 'inspect', '--format', '{{json .RepoDigests}}', tagged],
        { label: 'docker inspect', env: dockerEnv, timeoutMs: remaining() },
        step,
        onOutput,
      );
      parts.push(inspect);

      const digest = parseRepoDigest(inspect.stdout, image);
      onStep?.(step, 'succeeded');
      return { imageRef: `${image}@${digest}`, digest, commit, log: logLines(...parts) };
    } catch (error) {
      onStep?.(step, 'failed');
      if (error instanceof BuildError) {
        const sources: LogSource[] = [...parts];
        if (error.output) sources.push(error.output);
        throw new BuildError(error.message, logLines(...sources), error.output);
      }
      throw error;
    } finally {
      if (tagged) {
        await runCommand(build.dockerBin, ['image', 'rm', '-f', tagged], {
          label: 'docker image rm',
          env: dockerEnv,
          timeoutMs: 30000,
        }, step).catch(() => undefined);
      }
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(dockerConfig, { recursive: true, force: true });
    }
  }
}

let runner: BuildRunner = new LocalDockerBuildRunner();

export function getBuildRunner(): BuildRunner {
  return runner;
}

export function setBuildRunnerForTests(next: BuildRunner | null): void {
  runner = next ?? new LocalDockerBuildRunner();
}
