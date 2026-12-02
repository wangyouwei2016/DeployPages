import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, extname, resolve, sep } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';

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
      // ZIP entries always use forward slashes, regardless of platform.
      const rel = relative(base, full).split(sep).join('/');
      files.push({ full, rel, size: st.size });
    }
  }
}

// DOS date/time, used by the ZIP local/central headers. ZIP has no pre-1980
// dates, so anything earlier is clamped to the epoch of the format.
function dosDateTime(date) {
  let year = date.getFullYear();
  if (year < 1980) {
    return { time: 0, date: (1 << 5) | 1 }; // 1980-01-01 00:00:00
  }
  const time =
    (date.getHours() << 11) |
    (date.getMinutes() << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dosDate =
    ((year - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate();
  return { time, date: dosDate };
}

// Builds a ZIP archive in memory (no external `zip` binary required, so it
// works the same on Windows, macOS, and Linux). Uses deflate compression.
function buildZip(entries) {
  const LOCAL_HEADER_SIZE = 30;
  const CENTRAL_HEADER_SIZE = 46;
  const EOCD_SIZE = 22;

  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.rel, 'utf8');
    const data = readFileSync(entry.full);
    const compressed = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    const { time, date } = dosDateTime(statSync(entry.full).mtime);

    // Use the compressed form only when it actually helps.
    const useStore = compressed.length >= data.length;
    const storedData = useStore ? data : compressed;
    const method = useStore ? 0 : 8;

    const local = Buffer.alloc(LOCAL_HEADER_SIZE);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract
    local.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8 names)
    local.writeUInt16LE(method, 8); // compression method
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(storedData.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra field length

    chunks.push(local, nameBytes, storedData);

    const centralHeader = Buffer.alloc(CENTRAL_HEADER_SIZE);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // general purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(time, 12);
    centralHeader.writeUInt16LE(date, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(storedData.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    central.push(centralHeader, nameBytes);

    offset += local.length + nameBytes.length + storedData.length;
  }

  const centralBuf = Buffer.concat(central);
  const centralSize = centralBuf.length;

  const eocd = Buffer.alloc(EOCD_SIZE);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralSize, 12); // size of central directory
  eocd.writeUInt32LE(offset, 16); // offset of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...chunks, centralBuf, eocd]);
}

export async function createZip(sourceDir) {
  sourceDir = resolve(sourceDir);
  if (!existsSync(sourceDir)) {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  if (!statSync(sourceDir).isDirectory()) {
    throw new Error(`Source path is not a directory: ${sourceDir}`);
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

  const zipBuffer = buildZip(allowed);
  const zipSize = zipBuffer.length;
  if (zipSize > MAX_ZIP_SIZE) {
    throw new Error(`Zip size ${zipSize} exceeds limit ${MAX_ZIP_SIZE} bytes.`);
  }

  return {
    zipBuffer,
    zipSize,
    fileCount: allowed.length,
    totalSize,
    skipped,
  };
}
