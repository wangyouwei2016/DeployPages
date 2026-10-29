import AdmZip from 'adm-zip';
import { config } from './config.js';
import path from 'path';
import { mkdirSync, writeFileSync } from 'fs';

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

    // Check for path traversal
    if (path.isAbsolute(entryName) || entryName.includes('..')) {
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

    totalSize += entry.header.size;
  }

  // Check total extracted size
  if (totalSize > config.upload.maxExtractedSize) {
    return {
      valid: false,
      error: `Extracted size exceeds limit of ${config.upload.maxExtractedSize} bytes`,
    };
  }

  return {
    valid: true,
    fileCount: entries.filter(e => !e.isDirectory).length,
    totalSize,
  };
}

export function extractZip(buffer: Buffer, destDir: string): void {
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();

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
      const targetPath = path.join(destDir, relativePath);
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
