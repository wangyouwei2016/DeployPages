import AdmZip from 'adm-zip';
import { config } from './config.js';
import path from 'path';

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
  zip.extractAllTo(destDir, true);
}
