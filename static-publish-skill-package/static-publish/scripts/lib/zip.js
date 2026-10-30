import { readdirSync, statSync, readFileSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join, relative, extname, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const ALLOWED_EXTENSIONS = [
  '.html', '.css', '.js', '.json', '.svg',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
  '.woff', '.woff2', '.ttf',
  '.map',
  '.mp3', '.ogg', '.wav', '.aac', '.m4a',
];

const MAX_FILE_COUNT = 2000;
const MAX_EXTRACTED_SIZE = 200 * 1024 * 1024;
const MAX_ZIP_SIZE = 50 * 1024 * 1024;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', '.nuxt', '.output', 'dist', 'build', 'out']);

function walk(dir, base, files) {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, base, files);
    } else {
      files.push({ full, rel: relative(base, full), size: st.size });
    }
  }
}

export async function createZip(sourceDir) {
  sourceDir = resolve(sourceDir);
  if (!existsSync(sourceDir)) {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  if (!statSync(sourceDir).isDirectory()) {
    throw new Error(`Source path is not a directory: ${sourceDir}`);
  }

  try {
    execFileSync('zip', ['-v'], { stdio: 'ignore' });
  } catch {
    throw new Error('zip command not found. Install zip (Linux/macOS) or use Git Bash/WSL on Windows.');
  }

  const allFiles = [];
  walk(sourceDir, sourceDir, allFiles);

  const allowed = [];
  const skipped = [];
  let totalSize = 0;

  for (const f of allFiles) {
    const ext = extname(f.rel).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      skipped.push(f.rel);
      continue;
    }
    allowed.push(f);
    totalSize += f.size;
  }

  if (allowed.length === 0) {
    throw new Error('No allowed files found to zip.');
  }
  if (allowed.length > MAX_FILE_COUNT) {
    throw new Error(`File count ${allowed.length} exceeds limit ${MAX_FILE_COUNT}.`);
  }
  if (totalSize > MAX_EXTRACTED_SIZE) {
    throw new Error(`Extracted size ${totalSize} exceeds limit ${MAX_EXTRACTED_SIZE} bytes.`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'static-publish-'));
  const listFile = join(tmpDir, 'filelist.txt');
  const zipPath = join(tmpDir, 'bundle.zip');

  writeFileSync(listFile, allowed.map(f => f.rel).join('\n') + '\n');

  await new Promise((resolvePromise, reject) => {
    const child = spawn('zip', ['-r', zipPath, '-@'], {
      cwd: sourceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`zip failed (code ${code}): ${stderr || stdout}`));
        return;
      }
      resolvePromise();
    });

    child.stdin.write(readFileSync(listFile));
    child.stdin.end();
  });

  const zipStat = statSync(zipPath);
  if (zipStat.size > MAX_ZIP_SIZE) {
    throw new Error(`Zip size ${zipStat.size} exceeds limit ${MAX_ZIP_SIZE} bytes.`);
  }

  return {
    zipBuffer: readFileSync(zipPath),
    zipSize: zipStat.size,
    fileCount: allowed.length,
    totalSize,
    skipped,
  };
}
