export type ImageValidation =
  | { ok: true; ref: string; digest: string }
  | { ok: false; error: string };

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

export function parseImageRef(input: unknown, allowedPrefixes: string[]): ImageValidation {
  if (typeof input !== 'string' || !input.trim()) {
    return { ok: false, error: 'Image is required' };
  }
  const ref = input.trim();
  const at = ref.lastIndexOf('@');
  if (at <= 0) {
    return { ok: false, error: 'Image must be pinned by digest: repo@sha256:<64 hex>' };
  }
  const repository = ref.slice(0, at);
  const digest = ref.slice(at + 1);
  if (!digest.startsWith('sha256:') || !DIGEST_PATTERN.test(digest.slice('sha256:'.length))) {
    return { ok: false, error: 'Image must be pinned by digest: repo@sha256:<64 hex>' };
  }
  // Repository must be a plain registry/name[:tag] reference — no whitespace,
  // scheme separators, embedded digests, or other control characters.
  if (!/^[A-Za-z0-9._:/-]+$/.test(repository)) {
    return { ok: false, error: 'Invalid image repository' };
  }
  // Allowlist must match on a registry/name boundary so that an allowed prefix
  // like "example.com/app" cannot be satisfied by "example.com/app-evil/...".
  const allowed = allowedPrefixes.map(prefix => (prefix.endsWith('/') ? prefix : `${prefix}/`));
  if (allowed.length === 0 || !allowed.some(prefix => repository.startsWith(prefix))) {
    return { ok: false, error: 'Image repository is not allowlisted' };
  }
  return { ok: true, ref, digest };
}
