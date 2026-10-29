import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { validateZip } from '../src/zip-validator.js';
import { config } from '../src/config.js';

function createZip(files: { name: string; content: string | Buffer }[]): Buffer {
  const zip = new AdmZip();
  for (const file of files) {
    zip.addFile(file.name, typeof file.content === 'string' ? Buffer.from(file.content) : file.content);
  }
  return zip.toBuffer();
}

describe('Zip Validator', () => {
  describe('validateZip', () => {
    it('should accept valid zip with allowed file types', () => {
      const buffer = createZip([
        { name: 'index.html', content: '<html></html>' },
        { name: 'style.css', content: 'body {}' },
        { name: 'script.js', content: 'console.log("test")' },
      ]);

      const result = validateZip(buffer);
      expect(result.valid).toBe(true);
      expect(result.fileCount).toBe(3);
      expect(result.totalSize).toBeGreaterThan(0);
    });

    it('should reject zip exceeding extracted size limit', () => {
      // Create a zip with many files that exceed the extracted size limit
      const files = [];
      const largeContent = Buffer.alloc(1024 * 1024, 'a'); // 1MB per file
      for (let i = 0; i < 201; i++) { // 201 files * 1MB = 201MB > 200MB limit
        files.push({ name: `file${i}.html`, content: largeContent });
      }
      const buffer = createZip(files);

      const result = validateZip(buffer);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('Extracted size exceeds limit');
    });

    it('should reject zip exceeding file count limit', () => {
      const files = [];
      for (let i = 0; i < config.upload.maxFileCount + 1; i++) {
        files.push({ name: `file${i}.html`, content: 'test' });
      }
      const buffer = createZip(files);

      const result = validateZip(buffer);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('File count exceeds limit');
    });

    it('should reject zip with disallowed file extension', () => {
      const buffer = createZip([
        { name: 'script.php', content: '<?php echo "test"; ?>' },
      ]);

      const result = validateZip(buffer);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('File type not allowed');
      expect(result.error).toContain('script.php');
    });

    it('should reject zip with executable extension', () => {
      const buffer = createZip([
        { name: 'malware.sh', content: '#!/bin/bash' },
      ]);

      const result = validateZip(buffer);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('File type not allowed');
    });

    it('should accept zip with all allowed static resource types', () => {
      const buffer = createZip([
        { name: 'index.html', content: '<html></html>' },
        { name: 'style.css', content: 'body {}' },
        { name: 'script.js', content: 'console.log("test")' },
        { name: 'data.json', content: '{}' },
        { name: 'icon.svg', content: '<svg></svg>' },
        { name: 'image.png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
        { name: 'photo.jpg', content: Buffer.from([0xff, 0xd8, 0xff]) },
        { name: 'animation.gif', content: 'GIF89a' },
        { name: 'font.woff', content: 'wOFF' },
        { name: 'font.woff2', content: 'wOF2' },
        { name: 'font.ttf', content: 'true' },
        { name: 'favicon.ico', content: Buffer.from([0x00, 0x00]) },
        { name: 'image.webp', content: 'RIFF' },
        { name: 'image.avif', content: 'ftyp' },
        { name: 'source.map', content: '{}' },
      ]);

      const result = validateZip(buffer);
      expect(result.valid).toBe(true);
    });

    it('should reject invalid zip buffer', () => {
      const buffer = Buffer.from('not a zip file');
      const result = validateZip(buffer);
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid zip file');
    });

    it('should skip directory entries', () => {
      const zip = new AdmZip();
      zip.addFile('dir/', Buffer.alloc(0));
      zip.addFile('dir/index.html', Buffer.from('<html></html>'));
      const buffer = zip.toBuffer();

      const result = validateZip(buffer);
      expect(result.valid).toBe(true);
      expect(result.fileCount).toBe(1); // Only count files, not directories
    });
  });
});
