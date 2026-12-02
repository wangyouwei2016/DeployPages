import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const FRAMEWORKS = [
  { match: deps => deps.has('vite'), output: 'dist', name: 'Vite' },
  { match: deps => deps.has('react-scripts'), output: 'build', name: 'Create React App' },
  { match: deps => deps.has('next'), output: 'out', name: 'Next.js' },
  { match: deps => deps.has('nuxt') || deps.has('nuxt3') || deps.has('nuxt-edge'), output: '.output/public', name: 'Nuxt' },
  { match: deps => deps.has('@sveltejs/kit'), output: 'build', name: 'SvelteKit' },
  { match: deps => deps.has('astro'), output: 'dist', name: 'Astro' },
  { match: deps => deps.has('@angular/cli'), output: 'dist', name: 'Angular' },
];

export function detectBuild(projectRoot) {
  const pkgPath = resolve(projectRoot, 'package.json');
  if (!existsSync(pkgPath)) return null;

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }

  if (!pkg.scripts || !pkg.scripts.build) return null;

  const deps = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
  ]);

  for (const fw of FRAMEWORKS) {
    if (fw.match(deps)) {
      return { command: 'build', outputDir: fw.output, framework: fw.name };
    }
  }

  return { command: 'build', outputDir: 'dist', framework: 'generic' };
}

export function detectSourceDir(projectRoot) {
  // Prefer framework-specific build output.
  const buildInfo = detectBuild(projectRoot);
  if (buildInfo) {
    const candidate = resolve(projectRoot, buildInfo.outputDir);
    if (existsSync(candidate)) return candidate;
  }

  // Fallback to common output directories.
  for (const dir of ['dist', 'build', 'out']) {
    const candidate = resolve(projectRoot, dir);
    if (existsSync(candidate)) return candidate;
  }

  return projectRoot;
}

export function runBuild(projectRoot) {
  const info = detectBuild(projectRoot);
  if (!info) return null;

  let pm = 'npm';
  if (existsSync(resolve(projectRoot, 'pnpm-lock.yaml'))) pm = 'pnpm';
  else if (existsSync(resolve(projectRoot, 'yarn.lock'))) pm = 'yarn';

  // On Windows, npm/pnpm/yarn are .cmd shims; a bare name fails with ENOENT
  // unless invoked through the shell. On POSIX, shell:false is safer.
  execFileSync(pm, ['run', 'build'], {
    cwd: projectRoot,
    stdio: ['inherit', process.stderr, process.stderr],
    shell: process.platform === 'win32',
  });

  return info;
}
