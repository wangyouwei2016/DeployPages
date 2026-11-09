import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BuildError,
  getBuildRunner,
  parseRepoDigest,
  registryOf,
  setBuildRunnerForTests,
  type BuildRequest,
  type BuildRunner,
  type BuildStep,
  type BuildStepCallback,
} from './build-runner.js';
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('child_process', () => ({ spawn: vi.fn() }));
vi.mock('fs', () => ({
  default: { mkdirSync: vi.fn(), mkdtempSync: vi.fn(), rmSync: vi.fn() },
}));
vi.mock('./git-validate.js', () => ({ ensureGitAskpass: vi.fn(() => '/tmp/fake-askpass') }));

describe('local build progress', () => {
  const steps: BuildStep[] = ['clone', 'commit', 'registry', 'build', 'push', 'digest'];
  const commit = 'a'.repeat(40);
  const digest = `sha256:${'d'.repeat(64)}`;
  const request: BuildRequest = {
    appId: 1,
    gitUrl: 'https://git.invalid/team/app.git',
    gitBranch: 'main',
    dockerfilePath: 'Dockerfile',
    imageRepo: 'registry.invalid/team/app',
    gitCredentials: { username: 'fake-user', password: 'fake-password' },
  };
  let trace: string[];
  let outputs: string[];
  let failAt: number;
  let thrownAt: number;
  let originalError: Error;
  let commandIndex: number;
  let onStep: ReturnType<typeof vi.fn<BuildStepCallback>>;

  beforeEach(() => {
    vi.clearAllMocks();
    setBuildRunnerForTests(null);
    trace = [];
    outputs = ['cloned', commit, 'logged in', 'built', 'pushed', JSON.stringify([`${request.imageRepo}@${digest}`])];
    failAt = -1;
    thrownAt = -1;
    originalError = new Error('fake command error');
    commandIndex = 0;
    onStep = vi.fn<BuildStepCallback>((step, status) => { trace.push(`${step}:${status}`); });
    vi.mocked(fs.mkdtempSync).mockImplementation(prefix => `${prefix}fake`);
    vi.mocked(spawn).mockImplementation(() => {
      const index = commandIndex++;
      const name = steps[index] ?? 'cleanup';
      trace.push(`${name}:start`);
      if (index === thrownAt) throw originalError;
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { end: vi.fn() },
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(outputs[index] ?? 'removed'));
        if (index === failAt) child.stderr.emit('data', Buffer.from('fake command failure'));
        trace.push(`${name}:end`);
        child.emit('close', index === failAt ? 1 : 0);
      });
      return child as unknown as ReturnType<typeof spawn>;
    });
  });

  afterEach(() => {
    setBuildRunnerForTests(null);
  });

  const completedEvents = (count: number) => steps.slice(0, count).flatMap(step => [
    [step, 'running'], [step, 'succeeded'],
  ]);

  it('mocks subprocess and filesystem access', () => {
    expect(vi.isMockFunction(spawn)).toBe(true);
    expect(vi.isMockFunction(fs.mkdirSync)).toBe(true);
    expect(vi.isMockFunction(fs.mkdtempSync)).toBe(true);
    expect(vi.isMockFunction(fs.rmSync)).toBe(true);
  });

  it('reports each actual command boundary in order, with no cleanup events or sensitive data', async () => {
    const result = await getBuildRunner().build(request, onStep);

    expect(result).toEqual({
      imageRef: `${request.imageRepo}@${digest}`,
      digest,
      commit,
      log: outputs.join('\n'),
    });
    expect(onStep.mock.calls).toEqual(completedEvents(6));
    expect(trace).toEqual([
      ...steps.flatMap(step => [`${step}:running`, `${step}:start`, `${step}:end`, `${step}:succeeded`]),
      'cleanup:start', 'cleanup:end',
    ]);
    expect(vi.mocked(spawn).mock.calls.map(([, args]) => args?.slice(0, 2))).toEqual([
      ['clone', '--depth'], ['rev-parse', 'HEAD'], ['login', 'registry.invalid'],
      ['build', '-f'], ['push', `${request.imageRepo}:${commit.slice(0, 12)}`],
      ['image', 'inspect'], ['image', 'rm'],
    ]);
    expect(fs.rmSync).toHaveBeenCalledTimes(2);
  });

  it.each(steps)('reports only %s as failed when that command fails', async step => {
    failAt = steps.indexOf(step);
    await expect(getBuildRunner().build(request, onStep)).rejects.toThrow('fake command failure');
    expect(onStep.mock.calls).toEqual([
      ...completedEvents(failAt), [step, 'running'], [step, 'failed'],
    ]);
    expect(spawn).toHaveBeenCalledTimes(failAt + 1 + (failAt >= 2 ? 1 : 0));
    expect(fs.rmSync).toHaveBeenCalledTimes(2);
  });

  it.each(steps)('rethrows the original exception from %s', async step => {
    thrownAt = steps.indexOf(step);
    await expect(getBuildRunner().build(request, onStep)).rejects.toBe(originalError);
    expect(onStep.mock.calls).toEqual([
      ...completedEvents(thrownAt), [step, 'running'], [step, 'failed'],
    ]);
  });

  it('captures the failing command output in the BuildError log', async () => {
    failAt = steps.indexOf('build');
    const error = await getBuildRunner().build(request, onStep).catch(e => e);
    expect(error).toBeInstanceOf(BuildError);
    expect(error.log).toContain('fake command failure');
    expect(error.log).toContain('built');
  });

  it('streams command output line-by-line via onOutput', async () => {
    outputs[3] = 'Step 1/2 : FROM node\nStep 2/2 : CMD npm start\nbuilt';
    const received: Array<{ step: string; line: string }> = [];
    await getBuildRunner().build(request, onStep, (step, line) => received.push({ step, line }));
    expect(received).toEqual([
      { step: 'clone', line: 'cloned' },
      { step: 'commit', line: commit },
      { step: 'build', line: 'Step 1/2 : FROM node' },
      { step: 'build', line: 'Step 2/2 : CMD npm start' },
      { step: 'build', line: 'built' },
      { step: 'push', line: 'pushed' },
      { step: 'digest', line: JSON.stringify([`${request.imageRepo}@${digest}`]) },
    ]);
  });

  it('includes commit validation in the commit step', async () => {
    outputs[1] = 'not-a-commit';
    await expect(getBuildRunner().build(request, onStep)).rejects.toThrow('Could not determine the built Git commit');
    expect(onStep.mock.calls).toEqual([
      ...completedEvents(1), ['commit', 'running'], ['commit', 'failed'],
    ]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each(['not json', 'null', '["registry.invalid/team/app@sha256:bad"]'])('includes digest parsing in the digest step: %s', async output => {
    outputs[5] = output;
    await expect(getBuildRunner().build(request, onStep)).rejects.toThrow('Registry did not report an image digest after push');
    expect(onStep.mock.calls).toEqual([
      ...completedEvents(5), ['digest', 'running'], ['digest', 'failed'],
    ]);
  });

  it('does not report cleanup command failures as build progress', async () => {
    failAt = 6;
    await expect(getBuildRunner().build(request, onStep)).resolves.toMatchObject({ digest, commit });
    expect(onStep.mock.calls).toEqual(completedEvents(6));
    expect(fs.rmSync).toHaveBeenCalledTimes(2);
  });

  it('still builds when the callback is omitted', async () => {
    await expect(getBuildRunner().build(request)).resolves.toMatchObject({ digest, commit });
    expect(onStep).not.toHaveBeenCalled();
  });

  it('accepts existing request-only fake runners', async () => {
    const fake: BuildRunner = {
      build: async input => ({ imageRef: input.imageRepo, digest, commit, log: '' }),
    };
    setBuildRunnerForTests(fake);
    await expect(getBuildRunner().build(request, onStep)).resolves.toMatchObject({ imageRef: request.imageRepo });
    expect(onStep).not.toHaveBeenCalled();
  });
});

describe('build runner helpers', () => {
  it('derives the registry host from an image repository', () => {
    expect(registryOf('registry.example.com/team/api-app')).toBe('registry.example.com');
    expect(registryOf('registry.example.com:5000/api-app')).toBe('registry.example.com:5000');
  });

  it('picks the digest of the pushed repository', () => {
    const digest = 'd'.repeat(64);
    const output = JSON.stringify([
      `other.example.com/team/api@sha256:${'e'.repeat(64)}`,
      `registry.example.com/api-app@sha256:${digest}`,
    ]);
    expect(parseRepoDigest(output, 'registry.example.com/api-app')).toBe(`sha256:${digest}`);
  });

  it('rejects inspect output without a valid digest', () => {
    expect(() => parseRepoDigest('null', 'registry.example.com/api-app')).toThrow(BuildError);
    expect(() => parseRepoDigest('["registry.example.com/api-app@sha256:abc"]', 'registry.example.com/api-app')).toThrow(
      BuildError,
    );
    expect(() => parseRepoDigest('not json', 'registry.example.com/api-app')).toThrow(BuildError);
  });
});
