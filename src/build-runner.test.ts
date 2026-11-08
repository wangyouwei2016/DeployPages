import { describe, expect, it } from 'vitest';
import { BuildError, parseRepoDigest, registryOf } from './build-runner.js';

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
