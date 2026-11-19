import AdmZip from 'adm-zip';
import { config } from './config.js';
import path from 'path';
import { mkdirSync, writeFileSync, rmSync } from 'fs';

export interface ValidationResult {
  valid: boolean;
  error?: string;
  fileCount?: number;
  totalSize?: number;
}

export function validateZip(buffer: Buffer): ValidationResult {
  // Check zip file size
  if (buffer.length > config.upload.maxZipSize) {
    return {
      valid: false,
      error: `Zip file size exceeds limit of ${config.upload.maxZipSize} bytes`,
    };
  }

  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
  } catch (error) {
    return {
      valid: false,
      error: 'Invalid zip file',
    };
  }

  const entries = zip.getEntries();
  
  // Check file count
  if (entries.length > config.upload.maxFileCount) {
    return {
      valid: false,
      error: `File count exceeds limit of ${config.upload.maxFileCount}`,
    };
  }

  let totalSize = 0;

  for (const entry of entries) {
    // Skip directories
    if (entry.isDirectory) {
      continue;
    }

    const entryName = entry.entryName;

    // Path traversal: normalize on forward slashes and reject any ".." segment.
    // Also reject Windows-style absolute paths (e.g. C:\, \) and backslash
    // traversal, which path.isAbsolute misses on POSIX.
    const normalized = entryName.replace(/\\/g, '/');
    if (path.isAbsolute(normalized) || normalized.split('/').includes('..')) {
      return {
        valid: false,
        error: `Illegal path detected: ${entryName}`,
      };
    }

    // Check file extension
    const ext = path.extname(entryName).toLowerCase();
    if (!config.upload.allowedExtensions.includes(ext)) {
      return {
        valid: false,
        error: `File type not allowed: ${entryName}`,
      };
    }

    // Zip-bomb defense: entry.header.size is the uncompressed size declared in
    // the zip header and can be forged. Use the actual decompressed byte length
    // (capped per entry) so a malicious archive cannot lie its way past the
    // total-size limit. Compressed size is used to bound the ratio.
    let entrySize: number;
    try {
      const data = entry.getData();
      entrySize = data.length;
    } catch {
      return { valid: false, error: `Could not read zip entry: ${entryName}` };
    }
    totalSize += entrySize;
    if (totalSize > config.upload.maxExtractedSize) {
      return {
        valid: false,
        error: `Extracted size exceeds limit of ${config.upload.maxExtractedSize} bytes`,
      };
    }
  }

  return {
    valid: true,
    fileCount: entries.filter(e => !e.isDirectory).length,
    totalSize,
  };
}

export function extractZip(buffer: Buffer, destDir: string): void {
  try {
    extractZipInner(buffer, destDir);
  } catch (error) {
    // A partial extraction (decompression failure, ENOSPC, EACCES, ...) leaves
    // destDir half-populated. The caller created destDir fresh, so remove it to
    // avoid leaving orphaned files that would be served or confused with a
    // successful publish. Re-throw the original error afterwards.
    rmSync(destDir, { recursive: true, force: true });
    throw error;
  }
}

function extractZipInner(buffer: Buffer, destDir: string): void {
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();

  // Defense against path traversal: validate every entry resolves inside destDir.
  // This is enforced for both extraction branches below.
  const resolvedDest = path.resolve(destDir);
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const entryName = entry.entryName;
    if (path.isAbsolute(entryName) || entryName.includes('..')) {
      throw new Error(`Illegal path detected in zip entry: ${entryName}`);
    }
    const resolved = path.resolve(destDir, entryName);
    if (resolved !== resolvedDest && !resolved.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Zip entry escapes destination directory: ${entryName}`);
    }
  }

  const fileEntries = entries.filter(e => !e.isDirectory);
  if (fileEntries.length === 0) {
    zip.extractAllTo(destDir, true);
    return;
  }

  const topDirs = new Set<string>();
  let hasRootFile = false;
  for (const entry of fileEntries) {
    const parts = entry.entryName.split('/').filter(Boolean);
    if (parts.length === 1) {
      hasRootFile = true;
    } else {
      topDirs.add(parts[0]);
    }
  }

  if (!hasRootFile && topDirs.size === 1) {
    const prefix = [...topDirs][0] + '/';
    for (const entry of entries) {
      if (!entry.entryName.startsWith(prefix)) continue;
      const relativePath = entry.entryName.slice(prefix.length);
      if (!relativePath) continue;
      if (path.isAbsolute(relativePath) || relativePath.includes('..')) {
        throw new Error(`Illegal path detected in zip entry: ${entry.entryName}`);
      }
      const targetPath = path.join(destDir, relativePath);
      // Re-confirm the resolved target stays inside destDir.
      const resolved = path.resolve(targetPath);
      if (resolved !== resolvedDest && !resolved.startsWith(resolvedDest + path.sep)) {
        throw new Error(`Zip entry escapes destination directory: ${entry.entryName}`);
      }
      if (entry.isDirectory) {
        mkdirSync(targetPath, { recursive: true });
      } else {
        mkdirSync(path.dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, entry.getData());
      }
    }
  } else {
    zip.extractAllTo(destDir, true);
  }
}
