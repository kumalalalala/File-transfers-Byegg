import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import crypto from 'crypto';
import zlib from 'zlib';
import { v4 as uuidv4 } from 'uuid';
import qrcode from 'qrcode-terminal';
import Fastify from 'fastify';
import indexHtml from './public/index.html' with { type: 'text' };
import appJs from './public/app.js' with { type: 'text' };
import hashWorkerJs from './public/hash-worker.js' with { type: 'text' };
import manifestJson from './public/manifest.json' with { type: 'text' };
import swJs from './public/sw.js' with { type: 'text' };
import faviconPath from './public/favicon128.ico' with { type: 'file' };
import socketIoClientJs from './node_modules/socket.io/client-dist/socket.io.js' with { type: 'text' };
import fastifyMultipart from '@fastify/multipart';
import fastifySocketIo from 'fastify-socket.io';
import fastifyCors from '@fastify/cors';
import AdmZip from 'adm-zip';

let faviconBuffer = null;
try {
  faviconBuffer = fs.readFileSync(faviconPath);
} catch {
  try {
    faviconBuffer = fs.readFileSync(new URL('./public/favicon128.ico', import.meta.url));
  } catch {
    faviconBuffer = null;
  }
}

const MAX_FILE_SIZE = 100 * 1024 * 1024 * 1024;
const PORT = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 3000;
const STORE_SUBDIR = 'luutam';
const TMP_SUBDIR = '.tmp';
const STAGING_SUBDIR = '.staging';
const COMPLETED_SUBDIR = '.completed';
const CLEANUP_AGE_MS = 24 * 60 * 60 * 1000;
const FOLDER_ZIP_ENTRY_CACHE_TTL_MS = 10 * 1000;
const STREAM_BUFFER_SIZE = 1024 * 1024;
const CHUNK_SIZE = 16 * 1024 * 1024;
const UPLOAD_SESSION_VERSION = 1;
const UPLOAD_SESSION_META_FILE = 'session.json';
const UPLOAD_SESSION_BITMAP_FILE = 'chunks.bin';
const UPLOAD_SESSION_DATA_FILE = 'payload.bin';
const MAX_RECENT_STORAGE_PATHS = 5;
const DEFAULT_CONFIG_FILE_NAME = '.filetransfer-byegg-config.json';

const fileRecordSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    size: { type: 'number' },
    timestamp: { type: 'string' },
    type: { type: 'string' },
    fingerprint: { type: 'string' },
    sha256: { type: 'string' },
    up2kHash: { type: 'string' },
    hashVersion: { type: 'number' }
  },
  required: ['id', 'name', 'size', 'timestamp'],
  additionalProperties: true
};

const errorSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
    code: { type: 'string' }
  },
  required: ['error'],
  additionalProperties: true
};

const successSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' }
  },
  required: ['success']
};

const fastify = Fastify({
  logger: false,
  bodyLimit: MAX_FILE_SIZE,
  requestTimeout: 0,
  keepAliveTimeout: 72_000
});

let storagePath = null;
let isStorageConfigured = false;
let filesCache = [];
let recentStorageConfigLock = Promise.resolve();
let activeConfigFilePath = null;

const folderZipEntryCache = new Map();
const activeFolderZipStreams = new Map();
const uploadSessionLocks = new Map();
const uploadSessionMetaLocks = new Map();
const uploadSessionChunkHashes = new Map();
const uploadSessionsInMemory = new Map();
const uploadMergeLocks = new Map();
const activeFileStreams = new Set();

function normalizeStoragePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let trimmed = rawPath.trim();
  while (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f]/.test(trimmed)) return '';
  if (process.platform === 'win32') {
    if (/^[a-zA-Z]:$/.test(trimmed)) {
      trimmed += '\\';
    }
    const withoutDrive = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (/[<>:"|?*]/.test(withoutDrive)) {
      return '';
    }
  }
  try {
    const resolved = path.resolve(trimmed);
    const { root } = path.parse(resolved);
    if (resolved === root) return resolved;
    let cleaned = resolved.replace(/[\\/]+$/, '');
    if (!cleaned || (root && cleaned.length < root.length)) {
      cleaned = root || resolved;
    }
    return cleaned;
  } catch {
    return '';
  }
}

function storagePathComparisonKey(normalizedPath) {
  return process.platform === 'win32'
    ? normalizedPath.toLowerCase()
    : normalizedPath;
}

function sanitizeRecentStoragePathsList(list) {
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();
  for (const item of list) {
    const normalized = normalizeStoragePath(item);
    if (!normalized) continue;
    const key = storagePathComparisonKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
    if (result.length >= MAX_RECENT_STORAGE_PATHS) break;
  }
  return result;
}

function getConfigFilePaths() {
  const envPath = typeof process.env.FT_CONFIG_PATH === 'string' ? process.env.FT_CONFIG_PATH.trim() : '';
  if (envPath) {
    return [path.resolve(envPath)];
  }
  const candidates = [];
  if (activeConfigFilePath) {
    candidates.push(activeConfigFilePath);
  }
  try {
    const home = os.homedir();
    if (home && typeof home === 'string' && home.trim()) {
      const homeConfig = path.join(home.trim(), DEFAULT_CONFIG_FILE_NAME);
      if (!candidates.includes(homeConfig)) {
        candidates.push(homeConfig);
      }
    }
  } catch {
    // Ignore homedir lookup errors
  }
  const cwdConfig = path.join(process.cwd(), DEFAULT_CONFIG_FILE_NAME);
  if (!candidates.includes(cwdConfig)) {
    candidates.push(cwdConfig);
  }
  return candidates;
}

async function readRecentStoragePathsFromDisk() {
  const candidates = getConfigFilePaths();
  for (const configPath of candidates) {
    try {
      const raw = await fs.promises.readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return sanitizeRecentStoragePathsList(parsed);
      }
      if (parsed && typeof parsed === 'object') {
        const combined = [
          ...(Array.isArray(parsed.recentStoragePaths) ? parsed.recentStoragePaths : []),
          ...(typeof parsed.lastStoragePath === 'string' ? [parsed.lastStoragePath] : [])
        ];
        return sanitizeRecentStoragePathsList(combined);
      }
    } catch {
      // Try next candidate
    }
  }
  return [];
}

async function writeRecentStoragePathsToDisk(pathsList) {
  const cleaned = sanitizeRecentStoragePathsList(pathsList);
  const payload = JSON.stringify({
    lastStoragePath: cleaned[0] || '',
    recentStoragePaths: cleaned,
    updatedAt: Date.now()
  }, null, 2);

  const candidates = getConfigFilePaths();
  for (const configPath of candidates) {
    const dir = path.dirname(configPath);
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(tmpPath, payload, 'utf8');
      try {
        await fs.promises.rename(tmpPath, configPath);
      } catch {
        await fs.promises.writeFile(configPath, payload, 'utf8');
        await fs.promises.rm(tmpPath, { force: true }).catch(() => { });
      }
      if (!process.env.FT_CONFIG_PATH) {
        activeConfigFilePath = configPath;
      }
      return cleaned;
    } catch {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => { });
    }
  }
  return cleaned;
}

function withRecentStorageConfigLock(fn) {
  const next = recentStorageConfigLock.catch(() => { }).then(fn);
  recentStorageConfigLock = next.catch(() => { });
  return next;
}

async function getRecentStoragePaths() {
  return withRecentStorageConfigLock(() => readRecentStoragePathsFromDisk());
}

async function recordRecentStoragePath(targetPath) {
  return withRecentStorageConfigLock(async () => {
    const normalized = normalizeStoragePath(targetPath);
    const existing = await readRecentStoragePathsFromDisk();
    if (!normalized) return existing;
    const updated = sanitizeRecentStoragePathsList([normalized, ...existing]);
    return writeRecentStoragePathsToDisk(updated);
  });
}

async function removeRecentStoragePath(targetPath) {
  return withRecentStorageConfigLock(async () => {
    const normalized = normalizeStoragePath(targetPath);
    const existing = await readRecentStoragePathsFromDisk();
    if (!normalized) return existing;
    const targetKey = storagePathComparisonKey(normalized);
    const rawTrimmed = typeof targetPath === 'string' ? targetPath.trim() : '';
    const rawKey = process.platform === 'win32' ? rawTrimmed.toLowerCase() : rawTrimmed;
    const filtered = existing.filter(item => {
      const itemKey = storagePathComparisonKey(item);
      return itemKey !== targetKey && itemKey !== rawKey;
    });
    return writeRecentStoragePathsToDisk(filtered);
  });
}

function getNetworkIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, iface] of Object.entries(interfaces || {})) {
    for (const config of iface || []) {
      const isIPv4 = config.family === 'IPv4' || config.family === 4;
      if (!isIPv4 || config.internal || !config.address) continue;

      const address = config.address.trim();
      let score = 0;

      const isVirtual = /vethernet|wsl|docker|vmware|vbox|virtualbox|hyper-v|tailscale|zerotier|radmin|hamachi|tap|tun|vpn|loopback|pseudo/i.test(name);
      if (isVirtual) {
        score -= 100;
      } else if (/wi-?fi|wlan|ethernet|eth|en\d/i.test(name)) {
        score += 50;
      }

      if (address.startsWith('169.254.')) {
        score -= 200;
      } else if (address.startsWith('192.168.')) {
        score += 40;
      } else if (address.startsWith('10.')) {
        score += 30;
      } else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) {
        score += 10;
      }

      candidates.push({ address, score });
    }
  }

  if (candidates.length === 0) {
    return 'localhost';
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].address;
}

function displayQr(url, description) {
  try {
    qrcode.generate(url, { small: true });
    console.log(`Scan this QR to open: ${url}`);
    console.log(`(${description})`);
  } catch (err) {
    console.error('Failed to generate QR code:', err?.message || err);
  }
}

function storageRoot() {
  return storagePath ? path.join(storagePath, STORE_SUBDIR) : null;
}

function tempRoot() {
  const root = storageRoot();
  return root ? path.join(root, TMP_SUBDIR) : null;
}

function stagingRoot() {
  const root = storageRoot();
  return root ? path.join(root, STAGING_SUBDIR) : null;
}

function completedRoot() {
  const tmp = tempRoot();
  return tmp ? path.join(tmp, COMPLETED_SUBDIR) : null;
}

function isValidHexId(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function sanitizeUploadId(value) {
  return isValidHexId(value) ? value.toLowerCase() : null;
}

function sanitizeSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
}

function sanitizeDisplaySegment(name) {
  if (typeof name !== 'string') return 'unnamed';
  const cleaned = name
    .replace(/[<>:"\\|?*\u0000-\u001f]/g, '-')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned || 'unnamed';
}

function sanitizeFileName(name) {
  return sanitizeDisplaySegment(path.basename(name || 'unnamed'));
}

function sanitizeRelativePath(relativePath) {
  if (typeof relativePath !== 'string') return null;
  const normalized = relativePath.replace(/\\/g, '/');
  const rawSegments = normalized.split('/').filter(Boolean);
  if (rawSegments.length === 0) return null;

  const safeSegments = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment === '.' || rawSegment === '..') return null;
    const safeSegment = sanitizeDisplaySegment(rawSegment);
    if (!safeSegment) return null;
    safeSegments.push(safeSegment);
  }

  return safeSegments.join('/');
}

function cacheRecordUp2k(record, chunkSize, up2kHash) {
  if (!record || typeof record !== 'object') return;
  const cleanUp2k = sanitizeSha256(up2kHash);
  const effectiveChunkSize = Number(chunkSize) > 0 ? Number(chunkSize) : CHUNK_SIZE;
  if (!cleanUp2k) return;
  if (!record._up2kByChunkSize || typeof record._up2kByChunkSize !== 'object') {
    record._up2kByChunkSize = {};
  }
  record._up2kByChunkSize[effectiveChunkSize] = cleanUp2k;
  record._up2kChunkSize = effectiveChunkSize;
  record.up2kHash = cleanUp2k;
}

function toPublicFileRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const { _up2kChunkSize, _up2kByChunkSize, mtime, ...publicRecord } = record;
  if (!publicRecord.sha256 && (publicRecord.up2kHash || publicRecord.fingerprint)) {
    publicRecord.sha256 = publicRecord.up2kHash || publicRecord.fingerprint;
  } else if (publicRecord.sha256 === null) {
    delete publicRecord.sha256;
  }
  if (!publicRecord.fingerprint && (publicRecord.sha256 || publicRecord.up2kHash)) {
    publicRecord.fingerprint = publicRecord.sha256 || publicRecord.up2kHash;
  } else if (publicRecord.fingerprint === null) {
    delete publicRecord.fingerprint;
  }
  return publicRecord;
}

function toPublicFileList(records = filesCache) {
  return Array.isArray(records) ? records.map(toPublicFileRecord) : [];
}

function buildFileRecord(id, name, size, timestamp, extra = {}) {
  const record = {
    id,
    name,
    size,
    timestamp,
    ...extra
  };
  if (record.up2kHash) {
    cacheRecordUp2k(record, record._up2kChunkSize || CHUNK_SIZE, record.up2kHash);
  }
  return record;
}

function buildFolderRecord(id, name, size, timestamp) {
  return {
    id,
    name,
    size,
    timestamp,
    type: 'folder'
  };
}

function getUploadSessionDir(fileId) {
  return path.join(tempRoot(), fileId);
}

function getUploadSessionMetaPath(fileId) {
  return path.join(getUploadSessionDir(fileId), UPLOAD_SESSION_META_FILE);
}

function getUploadSessionBitmapPath(fileId) {
  return path.join(getUploadSessionDir(fileId), UPLOAD_SESSION_BITMAP_FILE);
}

function getUploadSessionDataPath(fileId) {
  return path.join(getUploadSessionDir(fileId), UPLOAD_SESSION_DATA_FILE);
}

function getStageDir(folderSessionId) {
  return path.join(stagingRoot(), folderSessionId);
}

function getStageFilePath(folderSessionId, relativePath) {
  return path.join(getStageDir(folderSessionId), relativePath);
}

function getCompletedUploadPath(fileId) {
  return path.join(completedRoot(), `${fileId}.json`);
}

function createStoredFileId(fileName) {
  return `${uuidv4()}_${sanitizeFileName(fileName)}`;
}

function createStoredFolderId(folderName) {
  return `${uuidv4()}_${sanitizeDisplaySegment(folderName)}`;
}

function extractOriginalName(storedId, fallback = 'file') {
  const raw = String(storedId || '');
  const match = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_(.+)$/i.exec(raw);
  if (match) {
    return match[1];
  }
  return raw.trim() || fallback;
}

function safeContentDisposition(filename, disposition = 'attachment') {
  let fallback = sanitizeFileName(filename).replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_').trim();
  fallback = fallback || 'download';
  const encoded = encodeURIComponent(filename)
    .replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function guessMimeType(fileName) {
  const raw = String(fileName || '').trim();
  const base = path.basename(raw).toLowerCase();
  if (/^(dockerfile|makefile|license|readme|\.gitignore|\.env)$/i.test(base)) {
    return 'text/plain; charset=utf-8';
  }
  if (/\.mp4$/i.test(base)) return 'video/mp4';
  if (/\.webm$/i.test(base)) return 'video/webm';
  if (/\.ogg$/i.test(base)) return 'video/ogg';
  if (/\.mp3$/i.test(base)) return 'audio/mpeg';
  if (/\.wav$/i.test(base)) return 'audio/wav';
  if (/\.(jpg|jpeg)$/i.test(base)) return 'image/jpeg';
  if (/\.png$/i.test(base)) return 'image/png';
  if (/\.gif$/i.test(base)) return 'image/gif';
  if (/\.webp$/i.test(base)) return 'image/webp';
  if (/\.zip$/i.test(base)) return 'application/zip';
  if (/\.json$/i.test(base)) return 'application/json; charset=utf-8';
  if (/\.(js|mjs|cjs)$/i.test(base)) return 'text/javascript; charset=utf-8';
  if (/\.(md|markdown)$/i.test(base)) return 'text/markdown; charset=utf-8';
  if (/\.csv$/i.test(base)) return 'text/csv; charset=utf-8';
  if (/\.tsv$/i.test(base)) return 'text/tab-separated-values; charset=utf-8';
  if (/\.xml$/i.test(base)) return 'text/xml; charset=utf-8';
  if (/\.css$/i.test(base)) return 'text/css; charset=utf-8';
  if (/\.(html|htm)$/i.test(base)) return 'text/html; charset=utf-8';
  if (
    /\.(txt|log|conf|cfg|ini|env|gitignore|py|rs|go|c|cpp|h|hpp|java|cs|php|rb|lua|sql|sh|bash|bat|cmd|ps1|toml|yaml|yml|scss|ts|tsx|jsx)$/i.test(base) ||
    /^\.env\..+$/i.test(base) ||
    /^(dockerfile|makefile|license|readme)(\.[a-z0-9_-]+)?$/i.test(base)
  ) {
    return 'text/plain; charset=utf-8';
  }
  return 'application/octet-stream';
}

async function statIfExists(targetPath) {
  return fs.promises.stat(targetPath).catch(() => null);
}

async function openFileWithRetry(filePath, flag = 'r+') {
  let attempt = 0;
  while (true) {
    try {
      return await fs.promises.open(filePath, flag);
    } catch (err) {
      if (err.code === 'ENOENT' && flag === 'r+' && attempt < 15) {
        attempt++;
        try {
          const handle = await fs.promises.open(filePath, 'a');
          await handle.close().catch(() => { });
        } catch (createErr) {
          if (createErr.code === 'ENOENT' || !(await statIfExists(path.dirname(filePath)))) {
            throw createErr;
          }
          if ((createErr.code === 'EBUSY' || createErr.code === 'EPERM' || createErr.code === 'EACCES') && attempt < 15) {
            await new Promise(r => setTimeout(r, 100 + Math.random() * 200));
            continue;
          }
          throw createErr;
        }
        continue;
      }
      if ((err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && attempt < 15) {
        attempt++;
        await new Promise(r => setTimeout(r, 100 + Math.random() * 200));
        continue;
      }
      throw err;
    }
  }
}

function parseRangeHeader(rangeHeader, size) {
  if (!rangeHeader || typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=') || size <= 0) return null;
  const spec = rangeHeader.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) return null;
  const parts = spec.split('-');
  if (parts.length !== 2) return null;
  const [rawStart, rawEnd] = parts.map(part => part.trim());
  if (!/^\d*$/.test(rawStart) || !/^\d*$/.test(rawEnd)) return null;
  if (rawStart === '' && rawEnd === '') return null;

  let start;
  let end;
  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null;
    if (rawEnd === '') {
      end = size - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isSafeInteger(end) || end < start) return null;
      end = Math.min(end, size - 1);
    }
  }

  if (start < 0 || end < start || start >= size || end >= size) return null;
  return { start, end };
}

async function ensureStorageLayout(rootPath) {
  await fs.promises.mkdir(path.join(rootPath, STORE_SUBDIR), { recursive: true });
  await fs.promises.mkdir(path.join(rootPath, STORE_SUBDIR, TMP_SUBDIR), { recursive: true });
  await fs.promises.mkdir(path.join(rootPath, STORE_SUBDIR, STAGING_SUBDIR), { recursive: true });
  await fs.promises.mkdir(path.join(rootPath, STORE_SUBDIR, TMP_SUBDIR, COMPLETED_SUBDIR), { recursive: true });
}

async function getFolderSize(dirPath) {
  const rootReal = await fs.promises.realpath(dirPath).catch(() => null);
  if (!rootReal) return 0;

  const storeRootPath = storageRoot();
  const storeRootReal = storeRootPath ? await fs.promises.realpath(storeRootPath).catch(() => null) : null;
  if (storeRootReal) {
    const storeRootWithSep = storeRootReal.endsWith(path.sep) ? storeRootReal : storeRootReal + path.sep;
    if (rootReal !== storeRootReal && !rootReal.startsWith(storeRootWithSep)) {
      return 0;
    }
  }

  const rootStats = await fs.promises.stat(rootReal).catch(() => null);
  if (!rootStats?.isDirectory()) return 0;

  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const visitedDirs = new Set([rootReal]);
  let totalSize = 0;

  const walk = async (currentDir) => {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        const entryReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!entryReal || !entryReal.startsWith(rootWithSep)) continue;
        const targetStat = await fs.promises.stat(entryReal).catch(() => null);
        if (!targetStat) continue;
        if (targetStat.isDirectory()) {
          if (visitedDirs.has(entryReal)) continue;
          visitedDirs.add(entryReal);
          await walk(fullPath);
        } else if (targetStat.isFile()) {
          totalSize += targetStat.size || 0;
        }
        continue;
      }

      if (entry.isDirectory()) {
        const dirReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!dirReal || !dirReal.startsWith(rootWithSep) || visitedDirs.has(dirReal)) continue;
        visitedDirs.add(dirReal);
        await walk(fullPath);
        continue;
      }

      if (entry.isFile()) {
        const stats = await fs.promises.stat(fullPath).catch(() => null);
        if (stats?.isFile()) {
          totalSize += stats.size || 0;
        }
      }
    }
  };

  await walk(rootReal);
  return totalSize;
}

async function computeFileHashes(filePath, chunkSize = CHUNK_SIZE) {
  const effectiveChunkSize = Number(chunkSize) > 0 ? Number(chunkSize) : CHUNK_SIZE;
  let stream;
  try {
    const fullHash = crypto.createHash('sha256');
    const chunkHashes = [];
    let currentChunkHash = null;
    let currentChunkBytes = 0;

    stream = fs.createReadStream(filePath, {
      highWaterMark: STREAM_BUFFER_SIZE
    });

    for await (const chunk of stream) {
      if (!chunk || chunk.length === 0) continue;
      fullHash.update(chunk);

      let offset = 0;
      while (offset < chunk.length) {
        if (!currentChunkHash) {
          currentChunkHash = crypto.createHash('sha256');
          currentChunkBytes = 0;
        }
        const remainingInChunk = effectiveChunkSize - currentChunkBytes;
        const take = Math.min(remainingInChunk, chunk.length - offset);
        const slice = offset === 0 && take === chunk.length
          ? chunk
          : chunk.subarray(offset, offset + take);
        currentChunkHash.update(slice);
        currentChunkBytes += take;
        offset += take;
        if (currentChunkBytes === effectiveChunkSize) {
          chunkHashes.push(currentChunkHash.digest('hex'));
          currentChunkHash = null;
          currentChunkBytes = 0;
        }
      }
    }

    if (currentChunkHash) {
      chunkHashes.push(currentChunkHash.digest('hex'));
      currentChunkHash = null;
      currentChunkBytes = 0;
    }

    const sha256 = fullHash.digest('hex');
    let up2kHash;
    if (chunkHashes.length === 0) {
      up2kHash = sha256;
    } else if (chunkHashes.length === 1) {
      up2kHash = chunkHashes[0];
    } else {
      up2kHash = crypto.createHash('sha256').update(chunkHashes.join(':'), 'utf8').digest('hex');
    }

    return {
      sha256,
      up2kHash,
      chunkHashes
    };
  } finally {
    if (stream) {
      stream.destroy();
    }
  }
}

async function streamWholeFileSha256(filePath) {
  let stream;
  try {
    const fullHash = crypto.createHash('sha256');
    stream = fs.createReadStream(filePath, {
      highWaterMark: STREAM_BUFFER_SIZE
    });
    for await (const chunk of stream) {
      if (chunk && chunk.length > 0) {
        fullHash.update(chunk);
      }
    }
    return fullHash.digest('hex');
  } finally {
    if (stream) {
      stream.destroy();
    }
  }
}

async function readCompletedUpload(fileId) {
  const completedPath = getCompletedUploadPath(fileId);
  try {
    const raw = await fs.promises.readFile(completedPath, 'utf8');
    const data = JSON.parse(raw);
    if (!data?.storedId) return null;
    const storedPath = path.join(storageRoot(), path.basename(data.storedId));
    const stats = await fs.promises.stat(storedPath).catch(() => null);
    if (!stats?.isFile()) return null;
    const up2kHash = sanitizeSha256(data.up2kHash);
    const sha256 = sanitizeSha256(data.sha256 || (!up2kHash && data.hashVersion === 2 ? data.fingerprint : null));
    const fingerprint = data.hashVersion === 2
      ? sanitizeSha256(data.fingerprint || sha256 || up2kHash)
      : null;
    const up2kByChunkSize = {};
    if (data.up2kByChunkSize && typeof data.up2kByChunkSize === 'object') {
      for (const [cs, val] of Object.entries(data.up2kByChunkSize)) {
        const cleanCs = Number(cs);
        const cleanVal = sanitizeSha256(val);
        if (cleanCs > 0 && cleanVal) {
          up2kByChunkSize[cleanCs] = cleanVal;
        }
      }
    }
    const chunkSize = Number(data.chunkSize) > 0 ? Number(data.chunkSize) : CHUNK_SIZE;
    if (up2kHash && !up2kByChunkSize[chunkSize]) {
      up2kByChunkSize[chunkSize] = up2kHash;
    }
    return {
      storedId: path.basename(data.storedId),
      fingerprint,
      sha256,
      up2kHash,
      chunkSize,
      up2kByChunkSize,
      hashVersion: Number(data.hashVersion) || 0
    };
  } catch {
    return null;
  }
}

async function writeCompletedUpload(fileId, storedId, fingerprint = null, extra = {}) {
  await fs.promises.mkdir(completedRoot(), { recursive: true });
  const cleanSha256 = sanitizeSha256(extra.sha256);
  const cleanUp2k = sanitizeSha256(extra.up2kHash);
  const cleanFingerprint = sanitizeSha256(fingerprint || cleanSha256 || cleanUp2k);
  const cleanChunkSize = Number(extra.chunkSize) > 0 ? Number(extra.chunkSize) : CHUNK_SIZE;
  const cleanUp2kByChunkSize = {};
  if (extra.up2kByChunkSize && typeof extra.up2kByChunkSize === 'object') {
    for (const [cs, val] of Object.entries(extra.up2kByChunkSize)) {
      const numCs = Number(cs);
      const cleanVal = sanitizeSha256(val);
      if (numCs > 0 && cleanVal) {
        cleanUp2kByChunkSize[numCs] = cleanVal;
      }
    }
  }
  if (cleanUp2k && !cleanUp2kByChunkSize[cleanChunkSize]) {
    cleanUp2kByChunkSize[cleanChunkSize] = cleanUp2k;
  }
  await fs.promises.writeFile(
    getCompletedUploadPath(fileId),
    JSON.stringify({
      storedId,
      fingerprint: cleanFingerprint,
      sha256: cleanSha256,
      up2kHash: cleanUp2k,
      chunkSize: cleanChunkSize,
      up2kByChunkSize: cleanUp2kByChunkSize,
      hashVersion: 2,
      completedAt: Date.now()
    }),
    'utf8'
  );
}

function parsePositiveInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function normalizeUploadSessionConfig(source) {
  const totalChunks = parsePositiveInteger(source?.totalChunks);
  const totalSize = Number(source?.totalSize);
  const chunkSize = parsePositiveInteger(source?.chunkSize);

  if (!Number.isInteger(totalChunks) || totalChunks < 1) return null;
  if (!Number.isFinite(totalSize) || totalSize < 0) return null;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) return null;

  return {
    totalChunks,
    totalSize,
    chunkSize
  };
}

function uploadSessionMatches(session, config) {
  return Boolean(
    session &&
    config &&
    session.totalChunks === config.totalChunks &&
    session.totalSize === config.totalSize &&
    session.chunkSize === config.chunkSize
  );
}

async function readUploadSession(fileId) {
  const pendingMeta = uploadSessionMetaLocks.get(fileId);
  if (pendingMeta) {
    await pendingMeta.catch(() => { });
  }

  let data = null;
  try {
    const raw = await fs.promises.readFile(getUploadSessionMetaPath(fileId), 'utf8');
    data = JSON.parse(raw);
  } catch {
    const memMeta = uploadSessionsInMemory.get(fileId);
    if (memMeta && (await statIfExists(getUploadSessionDir(fileId)))) {
      data = memMeta;
    } else {
      return null;
    }
  }

  try {
    const config = normalizeUploadSessionConfig(data);
    if (!config || Number(data.version) !== UPLOAD_SESSION_VERSION) {
      return null;
    }

    const rawHashes = Array.isArray(data.chunkHashes) ? data.chunkHashes : [];
    let chunkHashes = uploadSessionChunkHashes.get(fileId);
    if (!Array.isArray(chunkHashes) || chunkHashes.length !== config.totalChunks) {
      chunkHashes = new Array(config.totalChunks).fill(null);
      uploadSessionChunkHashes.set(fileId, chunkHashes);
    }
    for (let i = 0; i < config.totalChunks; i++) {
      const diskHash = sanitizeSha256(rawHashes[i]);
      if (diskHash && !chunkHashes[i]) {
        chunkHashes[i] = diskHash;
      }
    }

    const createdAt = Number(data.createdAt) || Date.now();
    uploadSessionsInMemory.set(fileId, {
      version: UPLOAD_SESSION_VERSION,
      totalChunks: config.totalChunks,
      totalSize: config.totalSize,
      chunkSize: config.chunkSize,
      chunkHashes,
      createdAt
    });

    return {
      fileId,
      dirPath: getUploadSessionDir(fileId),
      metaPath: getUploadSessionMetaPath(fileId),
      bitmapPath: getUploadSessionBitmapPath(fileId),
      dataPath: getUploadSessionDataPath(fileId),
      chunkHashes,
      createdAt,
      ...config
    };
  } catch {
    return null;
  }
}

async function persistUploadSessionMeta(session) {
  if (!session?.fileId || !session?.metaPath) return;
  let canonicalHashes = uploadSessionChunkHashes.get(session.fileId);
  if (!Array.isArray(canonicalHashes) || canonicalHashes.length !== session.totalChunks) {
    canonicalHashes = new Array(session.totalChunks).fill(null);
    uploadSessionChunkHashes.set(session.fileId, canonicalHashes);
  }
  if (Array.isArray(session.chunkHashes)) {
    for (let i = 0; i < session.totalChunks; i++) {
      const h = sanitizeSha256(session.chunkHashes[i]);
      if (h) {
        canonicalHashes[i] = h;
      }
    }
  }
  session.chunkHashes = canonicalHashes;

  const metaSnapshot = {
    version: UPLOAD_SESSION_VERSION,
    totalChunks: session.totalChunks,
    totalSize: session.totalSize,
    chunkSize: session.chunkSize,
    chunkHashes: canonicalHashes,
    createdAt: session.createdAt || Date.now()
  };
  uploadSessionsInMemory.set(session.fileId, metaSnapshot);

  const prev = uploadSessionMetaLocks.get(session.fileId) || Promise.resolve();
  const next = prev.catch(() => { }).then(async () => {
    if (!(await statIfExists(session.dirPath))) return;
    const payload = JSON.stringify({
      version: UPLOAD_SESSION_VERSION,
      totalChunks: session.totalChunks,
      totalSize: session.totalSize,
      chunkSize: session.chunkSize,
      chunkHashes: canonicalHashes,
      createdAt: metaSnapshot.createdAt
    });
    await fs.promises.writeFile(session.metaPath, payload, 'utf8').catch(() => { });
  });
  uploadSessionMetaLocks.set(session.fileId, next);
  try {
    await next;
  } finally {
    if (uploadSessionMetaLocks.get(session.fileId) === next) {
      uploadSessionMetaLocks.delete(session.fileId);
    }
  }
}

async function ensureUploadSessionBitmap(session) {
  if (!(await statIfExists(session.bitmapPath))) {
    const initHandle = await openFileWithRetry(session.bitmapPath, 'a');
    await initHandle.close().catch(() => { });
  }
  const handle = await openFileWithRetry(session.bitmapPath, 'r+');
  try {
    const stats = await handle.stat();
    if (stats.size !== session.totalChunks) {
      await handle.truncate(session.totalChunks);
    }
  } finally {
    await handle.close().catch(() => { });
  }
}

async function ensureUploadSession(fileId, config) {
  const activeLock = uploadSessionLocks.get(fileId);
  if (activeLock) {
    const session = await activeLock;
    if (!uploadSessionMatches(session, config)) {
      throw new Error('Upload session metadata mismatch');
    }
    return session;
  }

  const initPromise = (async () => {
    const sessionDir = getUploadSessionDir(fileId);
    const metaPath = getUploadSessionMetaPath(fileId);
    const bitmapPath = getUploadSessionBitmapPath(fileId);
    const dataPath = getUploadSessionDataPath(fileId);
    await fs.promises.mkdir(sessionDir, { recursive: true });

    const createdAt = Date.now();
    const initialHashes = new Array(config.totalChunks).fill(null);
    const sessionData = JSON.stringify({
      version: UPLOAD_SESSION_VERSION,
      totalChunks: config.totalChunks,
      totalSize: config.totalSize,
      chunkSize: config.chunkSize,
      chunkHashes: initialHashes,
      createdAt
    });

    let createdMeta = false;
    try {
      await fs.promises.writeFile(metaPath, sessionData, {
        encoding: 'utf8',
        flag: 'wx'
      });
      createdMeta = true;
      uploadSessionChunkHashes.set(fileId, initialHashes);
      uploadSessionsInMemory.set(fileId, {
        version: UPLOAD_SESSION_VERSION,
        totalChunks: config.totalChunks,
        totalSize: config.totalSize,
        chunkSize: config.chunkSize,
        chunkHashes: initialHashes,
        createdAt
      });
      await fs.promises.rm(bitmapPath, { force: true }).catch(() => { });
      await fs.promises.rm(dataPath, { force: true }).catch(() => { });
      await fs.promises.rm(getCompletedUploadPath(fileId), { force: true }).catch(() => { });
      await ensureUploadSessionBitmap({ bitmapPath, totalChunks: config.totalChunks });
      const initDataHandle = await openFileWithRetry(dataPath, 'a');
      await initDataHandle.close().catch(() => { });
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }

    let session = await readUploadSession(fileId);
    if (session && !createdMeta) {
      if (!(await statIfExists(session.dataPath)) || !(await statIfExists(session.bitmapPath))) {
        session = null;
      }
    }
    if (!session) {
      const freshHashes = new Array(config.totalChunks).fill(null);
      uploadSessionChunkHashes.set(fileId, freshHashes);
      uploadSessionsInMemory.set(fileId, {
        version: UPLOAD_SESSION_VERSION,
        totalChunks: config.totalChunks,
        totalSize: config.totalSize,
        chunkSize: config.chunkSize,
        chunkHashes: freshHashes,
        createdAt
      });
      await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => { });
      await fs.promises.mkdir(sessionDir, { recursive: true });
      await ensureUploadSessionBitmap({ bitmapPath, totalChunks: config.totalChunks });
      const freshDataHandle = await openFileWithRetry(dataPath, 'a');
      await freshDataHandle.close().catch(() => { });
      await fs.promises.writeFile(metaPath, sessionData, {
        encoding: 'utf8',
        flag: 'w'
      });
      createdMeta = true;
      session = await readUploadSession(fileId);
    }

    if (!uploadSessionMatches(session, config)) {
      throw new Error('Upload session metadata mismatch');
    }

    try {
      await ensureUploadSessionBitmap(session);
      const handle = await openFileWithRetry(session.dataPath, 'a');
      await handle.close().catch(() => { });
      return session;
    } catch (error) {
      if (createdMeta || !(await statIfExists(session.bitmapPath)) || !(await statIfExists(session.dataPath))) {
        uploadSessionsInMemory.delete(fileId);
        await fs.promises.rm(metaPath, { force: true }).catch(() => { });
      }
      throw error;
    }
  })();

  uploadSessionLocks.set(fileId, initPromise);
  try {
    return await initPromise;
  } finally {
    if (uploadSessionLocks.get(fileId) === initPromise) {
      uploadSessionLocks.delete(fileId);
    }
  }
}

async function readLegacyUploadedChunks(fileId) {
  const sessionDir = getUploadSessionDir(fileId);
  const stats = await statIfExists(sessionDir);
  if (!stats?.isDirectory()) {
    return [];
  }

  return (await fs.promises.readdir(sessionDir).catch(() => []))
    .filter(entry => /^chunk_\d+$/.test(entry))
    .map(entry => Number(entry.replace('chunk_', '')))
    .filter(Number.isInteger)
    .sort((a, b) => a - b);
}

async function inspectUploadBitmap(session, options = {}) {
  const includeUploadedChunks = options.includeUploadedChunks !== false;
  const buffer = await fs.promises.readFile(session.bitmapPath).catch(() => Buffer.alloc(0));
  const uploadedChunks = includeUploadedChunks ? [] : null;
  let firstMissingChunk = null;

  for (let index = 0; index < session.totalChunks; index++) {
    const uploaded = buffer[index] === 1;
    if (uploaded) {
      if (includeUploadedChunks) {
        uploadedChunks.push(index);
      }
      continue;
    }

    if (firstMissingChunk === null) {
      firstMissingChunk = index;
      if (!includeUploadedChunks) {
        break;
      }
    }
  }

  return {
    uploadedChunks,
    firstMissingChunk
  };
}

async function markUploadChunkReceived(session, chunkIndex) {
  const handle = await openFileWithRetry(session.bitmapPath, 'r+');
  try {
    await handle.write(Buffer.from([1]), 0, 1, chunkIndex);
  } finally {
    await handle.close().catch(() => { });
  }
}

async function writeReadableChunkToSession(readable, session, chunkStart, options = {}) {
  const expectedHash = options.expectedHash ? sanitizeSha256(options.expectedHash) : null;
  const hash = crypto.createHash('sha256');
  let handle;

  try {
    handle = await openFileWithRetry(session.dataPath, 'r+');
    let position = chunkStart;

    for await (const chunk of readable) {
      hash.update(chunk);

      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, position);
        offset += bytesWritten;
        position += bytesWritten;
      }
    }

    const actualHash = hash.digest('hex');
    if (expectedHash && actualHash !== expectedHash) {
      throw new Error('Chunk integrity check failed');
    }

    const chunkIndex = Number.isInteger(options.chunkIndex)
      ? options.chunkIndex
      : (session?.chunkSize > 0 ? Math.floor(chunkStart / session.chunkSize) : null);
    if (session && Number.isInteger(chunkIndex) && chunkIndex >= 0 && chunkIndex < session.totalChunks) {
      if (!Array.isArray(session.chunkHashes) || session.chunkHashes.length !== session.totalChunks) {
        session.chunkHashes = new Array(session.totalChunks).fill(null);
      }
      session.chunkHashes[chunkIndex] = actualHash;
      let memHashes = uploadSessionChunkHashes.get(session.fileId);
      if (!Array.isArray(memHashes) || memHashes.length !== session.totalChunks) {
        memHashes = session.chunkHashes.slice();
        uploadSessionChunkHashes.set(session.fileId, memHashes);
      } else {
        memHashes[chunkIndex] = actualHash;
      }
      await persistUploadSessionMeta(session);
    }

    return actualHash;
  } finally {
    if (handle) {
      await handle.close().catch(() => { });
    }
  }
}

async function finalizeUploadSession(fileId, destinationPath, expectedFingerprint = null, clientChunkHashes = null) {
  const pendingMeta = uploadSessionMetaLocks.get(fileId);
  if (pendingMeta) {
    await pendingMeta.catch(() => { });
  }

  const session = await readUploadSession(fileId);
  if (!session) {
    return null;
  }

  const inspection = await inspectUploadBitmap(session, { includeUploadedChunks: false });
  if (inspection.firstMissingChunk !== null) {
    throw new Error(`Missing chunk ${inspection.firstMissingChunk}`);
  }

  const dataStats = await fs.promises.stat(session.dataPath).catch(() => null);
  if (!dataStats?.isFile()) {
    throw new Error('Upload session data not found');
  }

  if (dataStats.size !== session.totalSize) {
    throw new Error('Upload session size mismatch');
  }

  const sessionChunkSize = session.chunkSize > 0 ? session.chunkSize : CHUNK_SIZE;
  const effectiveChunkHashes = [];
  let hasAllChunkHashes = session.totalChunks > 0;
  for (let i = 0; i < session.totalChunks; i++) {
    const h = sanitizeSha256(session.chunkHashes?.[i]) || sanitizeSha256(clientChunkHashes?.[i]);
    if (!h) {
      hasAllChunkHashes = false;
      break;
    }
    effectiveChunkHashes.push(h);
  }

  let hashes = null;
  if (hasAllChunkHashes) {
    if (session.totalSize === 0) {
      const emptyHash = crypto.createHash('sha256').digest('hex');
      hashes = { sha256: emptyHash, up2kHash: emptyHash };
    } else if (session.totalChunks === 1) {
      hashes = {
        sha256: effectiveChunkHashes[0],
        up2kHash: effectiveChunkHashes[0]
      };
    } else {
      const up2kHash = crypto.createHash('sha256').update(effectiveChunkHashes.join(':'), 'utf8').digest('hex');
      if (!expectedFingerprint || expectedFingerprint === up2kHash) {
        hashes = { sha256: null, up2kHash };
      } else {
        const sha256 = await streamWholeFileSha256(session.dataPath).catch(() => null);
        if (sha256) {
          hashes = { sha256, up2kHash };
        }
      }
    }
  }

  if (!hashes || (!hashes.sha256 && !hashes.up2kHash)) {
    hashes = await computeFileHashes(session.dataPath, sessionChunkSize).catch(() => null);
  }
  if (!hashes || (!hashes.sha256 && !hashes.up2kHash)) {
    throw new Error('Could not verify uploaded file');
  }
  if (expectedFingerprint && expectedFingerprint !== hashes.sha256 && expectedFingerprint !== hashes.up2kHash) {
    throw new Error('Fingerprint verification failed');
  }

  await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
  await fs.promises.rename(session.dataPath, destinationPath);
  uploadSessionChunkHashes.delete(fileId);
  uploadSessionsInMemory.delete(fileId);
  uploadSessionMetaLocks.delete(fileId);
  await fs.promises.rm(session.dirPath, { recursive: true, force: true }).catch(() => { });

  return {
    size: dataStats.size,
    fingerprint: hashes.sha256 || hashes.up2kHash,
    sha256: hashes.sha256,
    up2kHash: hashes.up2kHash,
    chunkSize: sessionChunkSize
  };
}

async function getUploadStatusState({ fileId, folderSessionId = null, fileName = null, config = null }) {
  const completed = await readCompletedUpload(fileId);
  if (completed) {
    return { uploadedChunks: [], merged: true, resetRequired: false };
  }

  let merged = false;
  if (folderSessionId && fileName) {
    const stagedFilePath = getStageFilePath(folderSessionId, fileName);
    const stagedStats = await fs.promises.stat(stagedFilePath).catch(() => null);
    merged = Boolean(stagedStats?.isFile());
    if (merged) {
      return { uploadedChunks: [], merged: true, resetRequired: false };
    }
  }

  const pendingInit = uploadSessionLocks.get(fileId);
  if (pendingInit) {
    await pendingInit.catch(() => { });
  }
  const session = await readUploadSession(fileId);
  if (session) {
    const hasDataFile = Boolean(await statIfExists(session.dataPath));
    const hasBitmapFile = Boolean(await statIfExists(session.bitmapPath));
    if (!hasDataFile || !hasBitmapFile) {
      return { uploadedChunks: [], merged: false, resetRequired: true };
    }

    if (config && !uploadSessionMatches(session, config)) {
      return { uploadedChunks: [], merged, resetRequired: true };
    }

    const inspection = await inspectUploadBitmap(session);
    return {
      uploadedChunks: inspection.uploadedChunks || [],
      merged,
      resetRequired: false
    };
  }

  if (uploadSessionLocks.has(fileId)) {
    await uploadSessionLocks.get(fileId).catch(() => { });
    const postLockSession = await readUploadSession(fileId);
    if (postLockSession) {
      const inspection = await inspectUploadBitmap(postLockSession);
      return {
        uploadedChunks: inspection.uploadedChunks || [],
        merged,
        resetRequired: false
      };
    }
  }

  const sessionDir = getUploadSessionDir(fileId);
  const sessionDirStats = await statIfExists(sessionDir);
  const uploadedChunks = sessionDirStats?.isDirectory() ? await readLegacyUploadedChunks(fileId) : [];
  const hasCorruptedSession = Boolean(sessionDirStats?.isDirectory() && uploadedChunks.length === 0);
  const resetRequired = hasCorruptedSession || Boolean(config && uploadedChunks.some(index => index >= config.totalChunks));
  return {
    uploadedChunks: resetRequired ? [] : uploadedChunks,
    merged,
    resetRequired
  };
}

async function loadExistingFiles() {
  filesCache = [];
  if (!storagePath) return;

  const root = storageRoot();
  if (!root || !(await statIfExists(root))) return;

  const completedByStoredId = new Map();
  const compDir = completedRoot();
  if (compDir && (await statIfExists(compDir))) {
    const markerFiles = await fs.promises.readdir(compDir).catch(() => []);
    await Promise.all(markerFiles.map(async markerFile => {
      if (!markerFile.endsWith('.json')) return;
      try {
        const raw = await fs.promises.readFile(path.join(compDir, markerFile), 'utf8');
        const data = JSON.parse(raw);
        if (!data?.storedId) return;
        const storedId = path.basename(data.storedId);
        const up2kHash = sanitizeSha256(data.up2kHash);
        const sha256 = sanitizeSha256(data.sha256 || (!up2kHash && data.hashVersion === 2 ? data.fingerprint : null));
        const chunkSize = Number(data.chunkSize) > 0 ? Number(data.chunkSize) : CHUNK_SIZE;
        const hasExtraMap = data.up2kByChunkSize && typeof data.up2kByChunkSize === 'object';
        if (!sha256 && !up2kHash && !hasExtraMap) return;
        let meta = completedByStoredId.get(storedId);
        if (!meta) {
          meta = { sha256: null, up2kByChunkSize: {}, lastChunkSize: CHUNK_SIZE, lastUp2k: null };
          completedByStoredId.set(storedId, meta);
        }
        if (sha256) meta.sha256 = sha256;
        if (hasExtraMap) {
          for (const [cs, val] of Object.entries(data.up2kByChunkSize)) {
            const numCs = Number(cs);
            const cleanVal = sanitizeSha256(val);
            if (numCs > 0 && cleanVal) {
              meta.up2kByChunkSize[numCs] = cleanVal;
              if (!meta.lastUp2k) {
                meta.lastChunkSize = numCs;
                meta.lastUp2k = cleanVal;
              }
            }
          }
        }
        if (up2kHash) {
          meta.up2kByChunkSize[chunkSize] = up2kHash;
          meta.lastChunkSize = chunkSize;
          meta.lastUp2k = up2kHash;
        }
      } catch {
        // Ignore invalid marker files
      }
    }));
  }

  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  const records = await Promise.all(entries.map(async entry => {
    if ([TMP_SUBDIR, STAGING_SUBDIR].includes(entry.name)) return null;

    const fullPath = path.join(root, entry.name);
    const stats = await fs.promises.stat(fullPath).catch(() => null);
    if (!stats) return null;

    if (stats.isFile()) {
      const completedMeta = completedByStoredId.get(entry.name);
      const effectiveFingerprint = completedMeta?.sha256 || completedMeta?.lastUp2k || null;
      const record = buildFileRecord(
        entry.name,
        extractOriginalName(entry.name, entry.name),
        stats.size,
        stats.mtime.toISOString(),
        {
          mtime: stats.mtime.getTime(),
          ...(effectiveFingerprint ? { fingerprint: effectiveFingerprint, hashVersion: 2 } : {}),
          ...(completedMeta?.sha256 ? { sha256: completedMeta.sha256 } : {}),
          ...(completedMeta?.lastUp2k ? { up2kHash: completedMeta.lastUp2k, _up2kChunkSize: completedMeta.lastChunkSize } : {})
        }
      );
      if (completedMeta?.up2kByChunkSize) {
        record._up2kByChunkSize = {
          ...(record._up2kByChunkSize || {}),
          ...completedMeta.up2kByChunkSize
        };
      }
      return record;
    }

    if (stats.isDirectory()) {
      return {
        ...buildFolderRecord(
          entry.name,
          extractOriginalName(entry.name, entry.name),
          await getFolderSize(fullPath),
          stats.mtime.toISOString()
        ),
        mtime: stats.mtime.getTime()
      };
    }

    return null;
  }));

  filesCache = records
    .filter(Boolean)
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
    .map(({ mtime, ...rest }) => rest);
}

function upsertFileRecord(record) {
  const index = filesCache.findIndex(item => item.id === record.id);
  if (index >= 0) {
    filesCache[index] = record;
  } else {
    filesCache.unshift(record);
  }
}

function findFileRecord(recordId) {
  return filesCache.find(item => item.id === recordId) || null;
}

async function sendFileResponse(request, reply, filePath, downloadName, options = {}) {
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats?.isFile()) {
    return reply.status(404).send({ error: 'File not found' });
  }

  const disposition = options.disposition || 'attachment';
  let mimeType = options.mimeType || guessMimeType(downloadName);
  if (
    disposition === 'inline' &&
    (/\.(html|htm|xml)$/i.test(String(downloadName || '')) || /^(text\/html|text\/xml|application\/(xhtml\+)?xml)\b/i.test(mimeType))
  ) {
    mimeType = 'text/plain; charset=utf-8';
  }

  reply.header('Accept-Ranges', 'bytes');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Disposition', safeContentDisposition(downloadName, disposition));
  reply.type(mimeType);

  if (stats.size === 0) {
    reply.header('Content-Length', 0);
    return reply.status(200).send(Buffer.alloc(0));
  }

  const range = parseRangeHeader(request.headers.range, stats.size);

  if (request.headers.range && !range) {
    reply.status(416);
    reply.header('Content-Range', `bytes */${stats.size}`);
    return reply.send();
  }

  const createTrackedStream = (streamOptions) => {
    const rs = fs.createReadStream(filePath, streamOptions);
    const resolvedFilePath = path.resolve(filePath);
    let resolveDone;
    const donePromise = new Promise(resolve => {
      resolveDone = resolve;
    });
    const abortStream = () => {
      try {
        rs.destroy();
      } catch {
        // Ignore stream destroy errors
      }
    };
    const tracker = { filePath: resolvedFilePath, abort: abortStream, donePromise };
    activeFileStreams.add(tracker);

    const cleanup = () => {
      request.raw.removeListener('close', abortStream);
      request.raw.removeListener('aborted', abortStream);
      reply.raw.removeListener('close', abortStream);
      reply.raw.removeListener('error', abortStream);
      activeFileStreams.delete(tracker);
      resolveDone();
    };

    request.raw.once('close', abortStream);
    request.raw.once('aborted', abortStream);
    reply.raw.once('close', abortStream);
    reply.raw.once('error', abortStream);
    rs.once('close', cleanup);
    rs.once('error', () => { });
    return rs;
  };

  if (range) {
    const { start, end } = range;
    reply.status(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${stats.size}`);
    reply.header('Content-Length', (end - start) + 1);
    return reply.send(createTrackedStream({ start, end, highWaterMark: STREAM_BUFFER_SIZE }));
  }

  reply.header('Content-Length', stats.size);
  return reply.send(createTrackedStream({ highWaterMark: STREAM_BUFFER_SIZE }));
}

async function writeReadableToFile(readable, destinationPath, options = {}) {
  const expectedHash = options.expectedHash ? sanitizeSha256(options.expectedHash) : null;
  const hash = crypto.createHash('sha256');
  let handle;
  let shouldRemove = false;

  await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.promises.rm(destinationPath, { force: true }).catch(() => { });

  try {
    handle = await fs.promises.open(destinationPath, 'w');

    for await (const chunk of readable) {
      hash.update(chunk);

      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
        offset += bytesWritten;
      }
    }

    const actualHash = hash.digest('hex');
    if (expectedHash && actualHash !== expectedHash) {
      throw new Error('Chunk integrity check failed');
    }

    return actualHash;
  } catch (error) {
    shouldRemove = true;
    throw error;
  } finally {
    if (handle) {
      await handle.close().catch(() => { });
    }
    if (shouldRemove) {
      await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
    }
  }
}

async function mergeChunkDirectory(tmpDir, destinationPath, totalChunks, expectedFingerprint = null) {
  await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
  const hash = crypto.createHash('sha256');
  const mergedChunkHashes = [];
  let bytesWritten = 0;
  let handle;
  let shouldRemove = false;

  try {
    handle = await fs.promises.open(destinationPath, 'w');

    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = path.join(tmpDir, `chunk_${i}`);
      const stats = await fs.promises.stat(chunkPath).catch(() => null);
      if (!stats?.isFile()) {
        throw new Error(`Missing chunk ${i}`);
      }

      const chunkHash = crypto.createHash('sha256');
      const readStream = fs.createReadStream(chunkPath, {
        highWaterMark: STREAM_BUFFER_SIZE
      });

      try {
        for await (const chunk of readStream) {
          hash.update(chunk);
          chunkHash.update(chunk);

          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten: chunkBytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
            offset += chunkBytesWritten;
          }

          bytesWritten += chunk.length;
        }
      } finally {
        readStream.destroy();
      }

      mergedChunkHashes.push(chunkHash.digest('hex'));
    }

    const mergedFileSha256 = hash.digest('hex');
    const mergedUp2kHash = mergedChunkHashes.length === 0
      ? mergedFileSha256
      : (mergedChunkHashes.length === 1
        ? mergedChunkHashes[0]
        : crypto.createHash('sha256').update(mergedChunkHashes.join(':'), 'utf8').digest('hex'));

    if (expectedFingerprint && expectedFingerprint !== mergedFileSha256 && expectedFingerprint !== mergedUp2kHash) {
      throw new Error('Fingerprint verification failed');
    }

    return {
      size: bytesWritten,
      fingerprint: mergedFileSha256,
      sha256: mergedFileSha256,
      up2kHash: mergedUp2kHash
    };
  } catch (error) {
    shouldRemove = true;
    throw error;
  } finally {
    if (handle) {
      await handle.close().catch(() => { });
    }
    if (shouldRemove) {
      await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
    }
  }
}

async function linkFileToPath(sourceId, destinationPath) {
  const safeSourceId = path.basename(sourceId);
  const sourcePath = path.join(storageRoot(), safeSourceId);
  const sourceStats = await fs.promises.stat(sourcePath).catch(() => null);
  if (!sourceStats?.isFile()) {
    throw new Error('Duplicate source not found');
  }

  await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
  try {
    await fs.promises.link(sourcePath, destinationPath);
  } catch (err) {
    if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS' || err?.code === 'EACCES') {
      await fs.promises.copyFile(sourcePath, destinationPath);
    } else {
      throw err;
    }
  }
}

function resolveCleanFolderName(fileId, explicitName = null) {
  const recordName = !explicitName ? findFileRecord(fileId)?.name : null;
  const candidate = (typeof explicitName === 'string' && explicitName.trim())
    ? path.basename(explicitName.trim())
    : ((typeof recordName === 'string' && recordName.trim())
      ? path.basename(recordName.trim())
      : path.basename(String(fileId || '').trim()));
  const extracted = extractOriginalName(candidate, 'folder');
  const cleaned = sanitizeDisplaySegment(extracted);
  return (!cleaned || cleaned === 'unnamed') ? 'folder' : cleaned;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32Chunk(chunk, crc = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(chunk, crc) >>> 0;
  }
  let c = (crc ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dateToDosDateTime(dateInput) {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime())
    ? dateInput
    : new Date();
  const year = d.getFullYear();
  if (year < 1980) {
    return { dosTime: 0, dosDate: (1 << 5) | 1 };
  }
  const clampedYear = Math.min(year, 2107);
  const dosTime =
    ((d.getHours() & 0x1F) << 11) |
    ((d.getMinutes() & 0x3F) << 5) |
    ((d.getSeconds() >> 1) & 0x1F);
  const dosDate =
    (((clampedYear - 1980) & 0x7F) << 9) |
    (((d.getMonth() + 1) & 0x0F) << 5) |
    (d.getDate() & 0x1F);
  return { dosTime, dosDate };
}

function buildZipLocalFileHeader(nameBuf, crc, size, dosTime, dosDate) {
  const useZip64 = size >= 0xFFFFFFFF;
  const extraLen = useZip64 ? 20 : 0;
  const buf = Buffer.allocUnsafe(30 + nameBuf.length + extraLen);
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(useZip64 ? 45 : 20, 4);
  buf.writeUInt16LE(0x0800, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt16LE(dosTime & 0xFFFF, 10);
  buf.writeUInt16LE(dosDate & 0xFFFF, 12);
  buf.writeUInt32LE(crc >>> 0, 14);
  buf.writeUInt32LE(useZip64 ? 0xFFFFFFFF : (size >>> 0), 18);
  buf.writeUInt32LE(useZip64 ? 0xFFFFFFFF : (size >>> 0), 22);
  buf.writeUInt16LE(nameBuf.length, 26);
  buf.writeUInt16LE(extraLen, 28);
  nameBuf.copy(buf, 30);
  if (useZip64) {
    const extraOffset = 30 + nameBuf.length;
    buf.writeUInt16LE(0x0001, extraOffset);
    buf.writeUInt16LE(16, extraOffset + 2);
    buf.writeBigUInt64LE(BigInt(size), extraOffset + 4);
    buf.writeBigUInt64LE(BigInt(size), extraOffset + 12);
  }
  return buf;
}

function buildZipCentralDirectoryHeader(entry) {
  const { nameBuf, crc, size, dosTime, dosDate, isDirectory } = entry;
  const offset = entry.localHeaderOffset !== undefined ? entry.localHeaderOffset : entry.offset;
  const externalAttr = entry.externalAttr !== undefined ? entry.externalAttr : (isDirectory ? 0x10 : 0x00);
  const needZip64Size = size >= 0xFFFFFFFF;
  const needZip64Offset = offset >= 0xFFFFFFFF;
  const useZip64 = needZip64Size || needZip64Offset;
  const extraDataLen = (needZip64Size ? 16 : 0) + (needZip64Offset ? 8 : 0);
  const extraLen = useZip64 ? (4 + extraDataLen) : 0;

  const buf = Buffer.allocUnsafe(46 + nameBuf.length + extraLen);
  buf.writeUInt32LE(0x02014b50, 0);
  buf.writeUInt16LE(useZip64 ? 45 : 20, 4);
  buf.writeUInt16LE(useZip64 ? 45 : 20, 6);
  buf.writeUInt16LE(0x0800, 8);
  buf.writeUInt16LE(0, 10);
  buf.writeUInt16LE(dosTime & 0xFFFF, 12);
  buf.writeUInt16LE(dosDate & 0xFFFF, 14);
  buf.writeUInt32LE(crc >>> 0, 16);
  buf.writeUInt32LE(needZip64Size ? 0xFFFFFFFF : (size >>> 0), 20);
  buf.writeUInt32LE(needZip64Size ? 0xFFFFFFFF : (size >>> 0), 24);
  buf.writeUInt16LE(nameBuf.length, 28);
  buf.writeUInt16LE(extraLen, 30);
  buf.writeUInt16LE(0, 32);
  buf.writeUInt16LE(0, 34);
  buf.writeUInt16LE(0, 36);
  buf.writeUInt32LE(externalAttr >>> 0, 38);
  buf.writeUInt32LE(needZip64Offset ? 0xFFFFFFFF : (offset >>> 0), 42);
  nameBuf.copy(buf, 46);
  if (useZip64) {
    let pos = 46 + nameBuf.length;
    buf.writeUInt16LE(0x0001, pos);
    buf.writeUInt16LE(extraDataLen, pos + 2);
    pos += 4;
    if (needZip64Size) {
      buf.writeBigUInt64LE(BigInt(size), pos);
      buf.writeBigUInt64LE(BigInt(size), pos + 8);
      pos += 16;
    }
    if (needZip64Offset) {
      buf.writeBigUInt64LE(BigInt(offset), pos);
    }
  }
  return buf;
}

function buildZipEndOfCentralDirectory(totalEntries, cdSize, cdOffset) {
  const needZip64 =
    totalEntries >= 0xFFFF ||
    cdSize >= 0xFFFFFFFF ||
    cdOffset >= 0xFFFFFFFF;

  if (!needZip64) {
    const eocd = Buffer.allocUnsafe(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(totalEntries & 0xFFFF, 8);
    eocd.writeUInt16LE(totalEntries & 0xFFFF, 10);
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    return eocd;
  }

  const buf = Buffer.allocUnsafe(56 + 20 + 22);
  buf.writeUInt32LE(0x06064b50, 0);
  buf.writeBigUInt64LE(44n, 4);
  buf.writeUInt16LE(45, 12);
  buf.writeUInt16LE(45, 14);
  buf.writeUInt32LE(0, 16);
  buf.writeUInt32LE(0, 20);
  buf.writeBigUInt64LE(BigInt(totalEntries), 24);
  buf.writeBigUInt64LE(BigInt(totalEntries), 32);
  buf.writeBigUInt64LE(BigInt(cdSize), 40);
  buf.writeBigUInt64LE(BigInt(cdOffset), 48);

  const locOffset = 56;
  buf.writeUInt32LE(0x07064b50, locOffset);
  buf.writeUInt32LE(0, locOffset + 4);
  buf.writeBigUInt64LE(BigInt(cdOffset) + BigInt(cdSize), locOffset + 8);
  buf.writeUInt32LE(1, locOffset + 16);

  const eocdOffset = 76;
  buf.writeUInt32LE(0x06054b50, eocdOffset);
  buf.writeUInt16LE(0, eocdOffset + 4);
  buf.writeUInt16LE(0, eocdOffset + 6);
  buf.writeUInt16LE(totalEntries >= 0xFFFF ? 0xFFFF : totalEntries, eocdOffset + 8);
  buf.writeUInt16LE(totalEntries >= 0xFFFF ? 0xFFFF : totalEntries, eocdOffset + 10);
  buf.writeUInt32LE(cdSize >= 0xFFFFFFFF ? 0xFFFFFFFF : (cdSize >>> 0), eocdOffset + 12);
  buf.writeUInt32LE(cdOffset >= 0xFFFFFFFF ? 0xFFFFFFFF : (cdOffset >>> 0), eocdOffset + 16);
  buf.writeUInt16LE(0, eocdOffset + 20);
  return buf;
}

async function collectFolderZipEntries(folderPath) {
  const storeRootPath = storageRoot();
  const storeRootReal = storeRootPath ? await fs.promises.realpath(storeRootPath).catch(() => null) : null;
  if (!storeRootReal) {
    return { error: 'Folder not found', statusCode: 404 };
  }
  const storeRootWithSep = storeRootReal.endsWith(path.sep) ? storeRootReal : storeRootReal + path.sep;

  const rootReal = await fs.promises.realpath(folderPath).catch(() => null);
  if (!rootReal) {
    return { error: 'Folder not found', statusCode: 404 };
  }
  if (!rootReal.startsWith(storeRootWithSep)) {
    return { error: 'Access denied: symlink escape detected', statusCode: 403 };
  }
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const rootStats = await fs.promises.stat(rootReal).catch(() => null);
  if (!rootStats?.isDirectory()) {
    return { error: 'Folder not found', statusCode: 404 };
  }

  const entries = [];
  let fileCount = 0;
  let dirCount = 0;
  const visitedDirs = new Set([rootReal]);

  const walk = async (currentDir, relPrefix) => {
    const children = await fs.promises.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    children.sort((a, b) => a.name.localeCompare(b.name));
    let validChildCount = 0;

    for (const child of children) {
      const fullPath = path.join(currentDir, child.name);
      const relPosixPath = relPrefix ? `${relPrefix}/${child.name}` : child.name;

      if (child.isSymbolicLink()) {
        const entryReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!entryReal || !entryReal.startsWith(rootWithSep)) {
          continue;
        }
        const targetStat = await fs.promises.stat(entryReal).catch(() => null);
        if (!targetStat) continue;

        if (targetStat.isDirectory()) {
          if (visitedDirs.has(entryReal)) continue;
          visitedDirs.add(entryReal);
          dirCount++;
          validChildCount++;
          const subCount = await walk(fullPath, relPosixPath);
          if (subCount === 0) {
            entries.push({
              type: 'dir',
              fullPath: entryReal,
              relPosixPath,
              size: 0,
              mtime: targetStat.mtime
            });
          }
        } else if (targetStat.isFile()) {
          fileCount++;
          validChildCount++;
          entries.push({
            type: 'file',
            fullPath: entryReal,
            relPosixPath,
            size: targetStat.size,
            mtime: targetStat.mtime
          });
        }
        continue;
      }

      if (child.isDirectory()) {
        const dirReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!dirReal || !dirReal.startsWith(rootWithSep) || visitedDirs.has(dirReal)) {
          continue;
        }
        const dirStat = await fs.promises.stat(dirReal).catch(() => null);
        visitedDirs.add(dirReal);
        dirCount++;
        validChildCount++;
        const subCount = await walk(fullPath, relPosixPath);
        if (subCount === 0) {
          entries.push({
            type: 'dir',
            fullPath: dirReal,
            relPosixPath,
            size: 0,
            mtime: dirStat?.mtime || new Date()
          });
        }
        continue;
      }

      if (child.isFile()) {
        const fileStat = await fs.promises.stat(fullPath).catch(() => null);
        if (!fileStat || !fileStat.isFile()) continue;
        fileCount++;
        validChildCount++;
        entries.push({
          type: 'file',
          fullPath,
          relPosixPath,
          size: fileStat.size,
          mtime: fileStat.mtime
        });
      }
    }

    return validChildCount;
  };

  await walk(rootReal, '');

  if (fileCount === 0 && dirCount === 0) {
    return { error: 'Folder is empty', statusCode: 400 };
  }

  return {
    rootReal,
    rootMtime: rootStats.mtime,
    entries,
    fileCount,
    dirCount
  };
}

function invalidateFolderZipEntryCache(fileId = null) {
  if (!fileId) {
    folderZipEntryCache.clear();
    return;
  }
  const prefix = `${fileId}:`;
  for (const key of folderZipEntryCache.keys()) {
    if (key.startsWith(prefix)) {
      folderZipEntryCache.delete(key);
    }
  }
}

async function getCachedFolderZipEntries(fileId, folderPath, folderStats = null) {
  const now = Date.now();
  for (const [key, entry] of folderZipEntryCache.entries()) {
    if (entry.expiresAt <= now) {
      folderZipEntryCache.delete(key);
    }
  }

  const stats = folderStats || await fs.promises.stat(folderPath).catch(() => null);
  const cacheKey = stats ? `${fileId}:${stats.mtimeMs}` : null;
  if (cacheKey) {
    const cached = folderZipEntryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.meta;
    }
  }

  const meta = await collectFolderZipEntries(folderPath);
  if (cacheKey && !meta.error) {
    folderZipEntryCache.set(cacheKey, {
      meta,
      expiresAt: Date.now() + FOLDER_ZIP_ENTRY_CACHE_TTL_MS
    });
  }
  return meta;
}

const SMALL_ZIP_FILE_BUFFER_LIMIT = 4 * 1024 * 1024;
const LARGE_ZIP_STREAM_CHUNK_SIZE = 64 * 1024;

async function streamFolderZip(request, reply, fileId, cleanRootName, folderMeta) {
  let aborted = false;
  let activeReadStream = null;
  let drainWakeup = null;
  const reqSocket = request.raw.socket || reply.raw.socket || null;

  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    if (activeReadStream) {
      try {
        activeReadStream.destroy();
      } catch {
        // Ignore stream destroy errors
      }
    }
    if (drainWakeup) {
      const wake = drainWakeup;
      drainWakeup = null;
      wake();
    }
  };

  const isConnectionDead = () => Boolean(
    aborted ||
    request.raw.aborted ||
    reply.raw.destroyed ||
    reply.raw.writableEnded ||
    reqSocket?.destroyed
  );

  request.raw.once('close', onAbort);
  request.raw.once('aborted', onAbort);
  request.raw.once('error', onAbort);
  reply.raw.once('close', onAbort);
  reply.raw.once('error', onAbort);
  if (reqSocket) {
    reqSocket.once('close', onAbort);
    reqSocket.once('error', onAbort);
  }
  if (isConnectionDead()) {
    onAbort();
  }

  let resolveDone;
  const donePromise = new Promise(resolve => {
    resolveDone = resolve;
  });

  let streamSet = activeFolderZipStreams.get(fileId);
  if (!streamSet) {
    streamSet = new Set();
    activeFolderZipStreams.set(fileId, streamSet);
  }
  const streamTracker = { abort: onAbort, donePromise };
  streamSet.add(streamTracker);

  const existingHeaders = typeof reply.getHeaders === 'function' ? reply.getHeaders() : {};
  reply.hijack();
  const rawRes = reply.raw;
  if (!aborted && !rawRes.headersSent && !rawRes.destroyed) {
    for (const [headerName, headerValue] of Object.entries(existingHeaders)) {
      if (headerValue !== undefined) {
        rawRes.setHeader(headerName, headerValue);
      }
    }
    rawRes.statusCode = 200;
    rawRes.setHeader('Content-Type', 'application/zip');
    rawRes.setHeader('Content-Disposition', safeContentDisposition(`${cleanRootName}.zip`, 'attachment'));
    rawRes.setHeader('Cache-Control', 'no-store, max-age=0');
    rawRes.setHeader('X-Content-Type-Options', 'nosniff');
    if (typeof rawRes.flushHeaders === 'function') {
      rawRes.flushHeaders();
    }
  }

  let streamOffset = 0;
  const cdEntries = [];

  const writeToOutput = async (buf) => {
    if (isConnectionDead()) {
      onAbort();
      return false;
    }
    streamOffset += buf.length;
    const canContinue = rawRes.write(buf);
    if (!canContinue && !isConnectionDead()) {
      await new Promise(resolve => {
        const cleanup = () => {
          drainWakeup = null;
          rawRes.removeListener('drain', onDrain);
          rawRes.removeListener('close', onClose);
          rawRes.removeListener('error', onClose);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          onAbort();
          cleanup();
          resolve();
        };
        drainWakeup = () => {
          cleanup();
          resolve();
        };
        rawRes.once('drain', onDrain);
        rawRes.once('close', onClose);
        rawRes.once('error', onClose);
      });
    }
    return !aborted;
  };

  const consumeFileStream = async (targetPath, highWaterMark, onChunk) => {
    if (isConnectionDead()) {
      onAbort();
      return false;
    }
    const rs = fs.createReadStream(targetPath, { highWaterMark });
    activeReadStream = rs;
    const closePromise = new Promise(resolve => {
      if (rs.closed) {
        resolve();
        return;
      }
      rs.once('close', resolve);
      rs.once('error', () => {});
    });

    try {
      for await (const chunk of rs) {
        if (isConnectionDead()) {
          onAbort();
          rs.destroy();
          break;
        }
        const shouldContinue = await onChunk(chunk);
        if (shouldContinue === false || isConnectionDead()) {
          if (isConnectionDead()) onAbort();
          rs.destroy();
          break;
        }
      }
      return !aborted;
    } catch (err) {
      if (!aborted) throw err;
      return false;
    } finally {
      try {
        rs.destroy();
      } catch {
        // Ignore destroy errors
      }
      if (activeReadStream === rs) {
        activeReadStream = null;
      }
      await closePromise;
    }
  };

  try {
    // 1. Write root directory Local File Header immediately (< 5ms TTFB)
    const rootNameBuf = Buffer.from(`${cleanRootName}/`, 'utf8');
    const rootDos = dateToDosDateTime(folderMeta.rootMtime);
    const rootOffset = streamOffset;
    const rootHeader = buildZipLocalFileHeader(rootNameBuf, 0, 0, rootDos.dosTime, rootDos.dosDate);
    if (await writeToOutput(rootHeader)) {
      cdEntries.push({
        nameBuf: rootNameBuf,
        crc: 0,
        size: 0,
        offset: rootOffset,
        localHeaderOffset: rootOffset,
        dosTime: rootDos.dosTime,
        dosDate: rootDos.dosDate,
        externalAttr: 0x10,
        isDirectory: true
      });
    }

    // 2. Stream each directory/file entry in deterministic order
    for (const entry of folderMeta.entries) {
      if (isConnectionDead()) {
        onAbort();
        break;
      }

      if (entry.type === 'dir') {
        const dirNameBuf = Buffer.from(`${cleanRootName}/${entry.relPosixPath}/`, 'utf8');
        const dirDos = dateToDosDateTime(entry.mtime);
        const localOffset = streamOffset;
        const localHeader = buildZipLocalFileHeader(dirNameBuf, 0, 0, dirDos.dosTime, dirDos.dosDate);
        if (!(await writeToOutput(localHeader))) break;
        cdEntries.push({
          nameBuf: dirNameBuf,
          crc: 0,
          size: 0,
          offset: localOffset,
          localHeaderOffset: localOffset,
          dosTime: dirDos.dosTime,
          dosDate: dirDos.dosDate,
          externalAttr: 0x10,
          isDirectory: true
        });
        continue;
      }

      const fileNameBuf = Buffer.from(`${cleanRootName}/${entry.relPosixPath}`, 'utf8');
      const fileDos = dateToDosDateTime(entry.mtime);

      if (entry.size === 0) {
        const localOffset = streamOffset;
        const localHeader = buildZipLocalFileHeader(fileNameBuf, 0, 0, fileDos.dosTime, fileDos.dosDate);
        if (!(await writeToOutput(localHeader))) break;
        cdEntries.push({
          nameBuf: fileNameBuf,
          crc: 0,
          size: 0,
          offset: localOffset,
          localHeaderOffset: localOffset,
          dosTime: fileDos.dosTime,
          dosDate: fileDos.dosDate,
          externalAttr: 0x00,
          isDirectory: false
        });
        continue;
      }

      if (entry.size <= SMALL_ZIP_FILE_BUFFER_LIMIT) {
        const chunks = [];
        let crc = 0;
        let readOk = true;
        try {
          readOk = await consumeFileStream(
            entry.fullPath,
            Math.min(Math.max(entry.size, 4096), 256 * 1024),
            (chunk) => {
              crc = computeCrc32Chunk(chunk, crc);
              chunks.push(chunk);
              return true;
            }
          );
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          throw err;
        }
        if (!readOk || aborted) break;

        const fileBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        const actualSize = fileBuf.length;
        const localOffset = streamOffset;
        const localHeader = buildZipLocalFileHeader(fileNameBuf, crc, actualSize, fileDos.dosTime, fileDos.dosDate);
        if (!(await writeToOutput(localHeader))) break;
        if (actualSize > 0 && !(await writeToOutput(fileBuf))) break;

        cdEntries.push({
          nameBuf: fileNameBuf,
          crc,
          size: actualSize,
          offset: localOffset,
          localHeaderOffset: localOffset,
          dosTime: fileDos.dosTime,
          dosDate: fileDos.dosDate,
          externalAttr: 0x00,
          isDirectory: false
        });
      } else {
        let crc = 0;
        let actualSize = 0;
        let pass1Ok = true;
        try {
          pass1Ok = await consumeFileStream(
            entry.fullPath,
            LARGE_ZIP_STREAM_CHUNK_SIZE,
            (chunk) => {
              crc = computeCrc32Chunk(chunk, crc);
              actualSize += chunk.length;
              return true;
            }
          );
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          throw err;
        }
        if (!pass1Ok || aborted) break;

        const localOffset = streamOffset;
        const localHeader = buildZipLocalFileHeader(fileNameBuf, crc, actualSize, fileDos.dosTime, fileDos.dosDate);
        if (!(await writeToOutput(localHeader))) break;

        let bytesSent = 0;
        const pass2Ok = await consumeFileStream(
          entry.fullPath,
          LARGE_ZIP_STREAM_CHUNK_SIZE,
          async (chunk) => {
            const remaining = actualSize - bytesSent;
            if (remaining <= 0) return false;
            const toWrite = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            bytesSent += toWrite.length;
            return writeToOutput(toWrite);
          }
        );
        if (!pass2Ok || aborted) break;

        if (bytesSent < actualSize && !aborted) {
          const padSize = actualSize - bytesSent;
          const zeroChunk = Buffer.alloc(Math.min(padSize, LARGE_ZIP_STREAM_CHUNK_SIZE));
          let rem = padSize;
          while (rem > 0 && !aborted) {
            const slice = rem >= zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, rem);
            if (!(await writeToOutput(slice))) break;
            rem -= slice.length;
          }
        }
        if (aborted) break;

        cdEntries.push({
          nameBuf: fileNameBuf,
          crc,
          size: actualSize,
          offset: localOffset,
          localHeaderOffset: localOffset,
          dosTime: fileDos.dosTime,
          dosDate: fileDos.dosDate,
          externalAttr: 0x00,
          isDirectory: false
        });
      }
    }

    // 3. Write Central Directory and End of Central Directory Record
    if (!isConnectionDead()) {
      const cdOffset = streamOffset;
      let cdSize = 0;
      for (const cdEntry of cdEntries) {
        if (isConnectionDead()) {
          onAbort();
          break;
        }
        const cdHeader = buildZipCentralDirectoryHeader(cdEntry);
        cdSize += cdHeader.length;
        if (!(await writeToOutput(cdHeader))) break;
      }
      if (!aborted) {
        const eocdBuf = buildZipEndOfCentralDirectory(cdEntries.length, cdSize, cdOffset);
        await writeToOutput(eocdBuf);
      }
      if (!isConnectionDead()) {
        rawRes.end();
      }
    }
  } catch {
    onAbort();
    if (!rawRes.destroyed) {
      try {
        rawRes.destroy();
      } catch {
        // Ignore response destroy errors
      }
    }
  } finally {
    if (activeReadStream) {
      try {
        activeReadStream.destroy();
      } catch {
        // Ignore stream destroy errors
      }
      activeReadStream = null;
    }
    request.raw.removeListener('close', onAbort);
    request.raw.removeListener('aborted', onAbort);
    request.raw.removeListener('error', onAbort);
    reply.raw.removeListener('close', onAbort);
    reply.raw.removeListener('error', onAbort);
    if (reqSocket) {
      reqSocket.removeListener('close', onAbort);
      reqSocket.removeListener('error', onAbort);
    }

    const set = activeFolderZipStreams.get(fileId);
    if (set) {
      set.delete(streamTracker);
      if (set.size === 0) {
        activeFolderZipStreams.delete(fileId);
      }
    }
    resolveDone();
  }
}

async function removePathWithRetry(targetPath, isDirectory = false, maxRetries = 5, backoffMs = 25) {
  let attempt = 0;
  while (true) {
    try {
      if (isDirectory) {
        await fs.promises.rm(targetPath, { recursive: true, force: true });
      } else {
        await fs.promises.unlink(targetPath);
      }
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      const isRetryable =
        err?.code === 'EBUSY' ||
        err?.code === 'EPERM' ||
        err?.code === 'EACCES' ||
        err?.code === 'ENOTEMPTY';
      if (isRetryable && attempt < maxRetries) {
        attempt++;
        await new Promise(resolve => setTimeout(resolve, backoffMs * attempt));
        continue;
      }
      throw err;
    }
  }
}

fastify.setErrorHandler((error, _request, reply) => {
  if (error.validation) {
    return reply.status(400).send({ error: error.message });
  }

  if (reply.sent) {
    return;
  }

  return reply.status(error.statusCode || 500).send({ error: error.message || 'Internal server error' });
});

function getHostLocalAddresses() {
  const ips = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
  const hostnames = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  return { ips, hostnames };
}

function extractHeaderHostname(rawHost) {
  if (typeof rawHost !== 'string') return '';
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return '';
  if (trimmed === '::1' || trimmed === '[::1]') return trimmed;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      (parsed.pathname && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      return '';
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function checkAdminRequest(request) {
  const hostAddresses = getHostLocalAddresses();
  const rawIp = typeof request.ip === 'string' ? request.ip.trim().toLowerCase() : '';
  const cleanIp = rawIp.split('%')[0];
  if (!rawIp || (!hostAddresses.ips.has(rawIp) && !hostAddresses.ips.has(cleanIp))) {
    return {
      allowed: false,
      statusCode: 403,
      error: 'Only the host machine (localhost) can perform this action.'
    };
  }

  const hostHeaderHostname = extractHeaderHostname(request.headers?.host);
  if (!hostHeaderHostname || !hostAddresses.hostnames.has(hostHeaderHostname)) {
    return {
      allowed: false,
      statusCode: 403,
      error: 'Only the host machine (localhost) can perform this action.'
    };
  }

  const secFetchSite = typeof request.headers['sec-fetch-site'] === 'string'
    ? request.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite === 'cross-site') {
    return {
      allowed: false,
      statusCode: 403,
      error: 'Cross-site admin requests are forbidden.'
    };
  }

  const origin = request.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string' || !origin.trim() || origin.trim().toLowerCase() === 'null') {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Invalid Origin header.'
      };
    }
    try {
      const parsedOrigin = new URL(origin);
      if (
        (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
        parsedOrigin.username ||
        parsedOrigin.password ||
        (parsedOrigin.pathname && parsedOrigin.pathname !== '/') ||
        parsedOrigin.search ||
        parsedOrigin.hash
      ) {
        return {
          allowed: false,
          statusCode: 403,
          error: 'Invalid Origin header.'
        };
      }
      if (!hostAddresses.hostnames.has(parsedOrigin.hostname.toLowerCase())) {
        return {
          allowed: false,
          statusCode: 403,
          error: 'Cross-origin admin requests are forbidden.'
        };
      }
    } catch {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Invalid Origin header.'
      };
    }
  }

  return { allowed: true };
}

fastify.decorate('verifyAdmin', async (request, reply) => {
  const check = checkAdminRequest(request);
  if (!check.allowed) {
    return reply.status(check.statusCode || 403).send({ error: check.error || 'Forbidden' });
  }
});

fastify.register(fastifyCors, { origin: '*' });

fastify.get('/', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('text/html');
  return reply.send(indexHtml);
});

fastify.get('/index.html', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('text/html');
  return reply.send(indexHtml);
});

fastify.get('/app.js', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('application/javascript');
  return reply.send(appJs);
});

fastify.get('/hash-worker.js', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('application/javascript');
  return reply.send(hashWorkerJs);
});

fastify.get('/manifest.json', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('application/json');
  return reply.send(manifestJson);
});

fastify.get('/sw.js', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('application/javascript');
  return reply.send(swJs);
});

const serveFavicon = async (_request, reply) => {
  reply.header('Cache-Control', 'public, max-age=86400');
  if (faviconBuffer && faviconBuffer.length > 0) {
    reply.type('image/x-icon');
    return reply.send(faviconBuffer);
  }
  return reply.status(204).send();
};

fastify.get('/favicon.ico', serveFavicon);
fastify.get('/favicon128.ico', serveFavicon);

fastify.get('/socket.io/socket.io.js', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store, max-age=0');
  reply.type('application/javascript; charset=utf-8');
  return reply.send(socketIoClientJs);
});

fastify.register(fastifyMultipart, {
  limits: {
    fileSize: MAX_FILE_SIZE,
    fields: 20,
    files: 1
  }
});

fastify.register(fastifySocketIo, {
  cors: { origin: '*' },
  serveClient: false
});

fastify.addHook('onReady', async () => {
  const existingRequestListeners = fastify.server.listeners('request').slice(0);
  fastify.server.removeAllListeners('request');
  fastify.server.on('request', (req, res) => {
    if (req.url && /^\/socket\.io\/socket\.io\.js(\?|$)/.test(req.url)) {
      fastify.routing(req, res);
      return;
    }
    for (let i = 0; i < existingRequestListeners.length; i++) {
      existingRequestListeners[i].call(fastify.server, req, res);
    }
  });

  fastify.io.on('connection', socket => {
    if (isStorageConfigured) {
      const publicFiles = toPublicFileList();
      socket.emit('storage-configured', { storageConfigured: true, files: publicFiles });
      socket.emit('file-updated', publicFiles);
    }
  });
});

fastify.get('/api/status', {
  schema: {
    response: {
      200: {
        type: 'object',
        properties: {
          storageConfigured: { type: 'boolean' },
          isAdmin: { type: 'boolean' },
          files: { type: 'array', items: fileRecordSchema },
          lastStoragePath: { type: 'string' },
          recentStoragePaths: { type: 'array', items: { type: 'string' } }
        },
        required: ['storageConfigured', 'isAdmin', 'files']
      }
    }
  }
}, async (request) => {
  const isAdmin = checkAdminRequest(request).allowed;
  const response = {
    storageConfigured: isStorageConfigured,
    isAdmin,
    files: toPublicFileList()
  };
  if (isAdmin) {
    const recentStoragePaths = await getRecentStoragePaths();
    response.lastStoragePath = recentStoragePaths[0] || '';
    response.recentStoragePaths = recentStoragePaths;
  }
  return response;
});

fastify.post('/api/set-storage', {
  preHandler: fastify.verifyAdmin,
  schema: {
    body: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 }
      },
      required: ['path'],
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          storagePath: { type: 'string' },
          lastStoragePath: { type: 'string' },
          recentStoragePaths: { type: 'array', items: { type: 'string' } },
          files: { type: 'array', items: fileRecordSchema }
        },
        required: ['success', 'files']
      },
      400: errorSchema,
      401: errorSchema,
      403: errorSchema
    }
  }
}, async (request, reply) => {
  const body = request.body;
  const requestedPath = typeof body.path === 'string' ? body.path.trim() : '';
  if (!requestedPath) {
    return reply.status(400).send({ error: 'Path is required' });
  }

  const resolvedPath = normalizeStoragePath(requestedPath);
  if (!resolvedPath) {
    return reply.status(400).send({ error: 'Invalid storage path' });
  }

  const existingStat = await statIfExists(resolvedPath);
  if (existingStat && !existingStat.isDirectory()) {
    return reply.status(400).send({ error: 'Storage path must be a directory' });
  }

  try {
    await ensureStorageLayout(resolvedPath);
  } catch (err) {
    const detail = err?.code === 'ENOTDIR' || err?.code === 'EEXIST'
      ? 'Storage path must be a directory'
      : 'Could not initialize storage directory';
    return reply.status(400).send({ error: detail, code: err?.code || 'INVALID_STORAGE_PATH' });
  }

  if (storagePath !== resolvedPath) {
    uploadSessionChunkHashes.clear();
    uploadSessionsInMemory.clear();
    uploadSessionMetaLocks.clear();
  }
  storagePath = resolvedPath;
  isStorageConfigured = true;
  invalidateFolderZipEntryCache();
  await loadExistingFiles();
  const recentStoragePaths = await recordRecentStoragePath(resolvedPath);
  const publicFiles = toPublicFileList();
  fastify.io.emit('storage-configured', { storageConfigured: true, files: publicFiles });
  fastify.io.emit('file-updated', publicFiles);

  return {
    success: true,
    storagePath: resolvedPath,
    lastStoragePath: recentStoragePaths[0] || resolvedPath,
    recentStoragePaths,
    files: publicFiles
  };
});

const recentStorageMutationResponseSchema = {
  200: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      lastStoragePath: { type: 'string' },
      recentStoragePaths: { type: 'array', items: { type: 'string' } }
    },
    required: ['success', 'lastStoragePath', 'recentStoragePaths']
  },
  400: errorSchema,
  401: errorSchema,
  403: errorSchema
};

fastify.post('/api/recent-storage/remove', {
  preHandler: fastify.verifyAdmin,
  schema: {
    body: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 }
      },
      required: ['path'],
      additionalProperties: false
    },
    response: recentStorageMutationResponseSchema
  }
}, async (request, reply) => {
  const targetPath = typeof request.body?.path === 'string' ? request.body.path.trim() : '';
  if (!targetPath) {
    return reply.status(400).send({ error: 'Path is required' });
  }
  const recentStoragePaths = await removeRecentStoragePath(targetPath);
  return {
    success: true,
    lastStoragePath: recentStoragePaths[0] || '',
    recentStoragePaths
  };
});

fastify.delete('/api/recent-storage', {
  preParsing: async (request, _reply, payload) => {
    const contentLength = request.headers['content-length'];
    if (contentLength === '0' || (!contentLength && !request.headers['transfer-encoding'])) {
      delete request.headers['content-type'];
    }
    return payload;
  },
  preValidation: async (request) => {
    if (!request.body || typeof request.body !== 'object') {
      request.body = {};
    }
  },
  preHandler: fastify.verifyAdmin,
  schema: {
    querystring: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 }
      },
      additionalProperties: false
    },
    body: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 }
      },
      additionalProperties: false
    },
    response: recentStorageMutationResponseSchema
  }
}, async (request, reply) => {
  const rawPath = (typeof request.body?.path === 'string' && request.body.path.trim())
    ? request.body.path.trim()
    : (typeof request.query?.path === 'string' ? request.query.path.trim() : '');
  if (!rawPath) {
    return reply.status(400).send({ error: 'Path is required' });
  }
  const recentStoragePaths = await removeRecentStoragePath(rawPath);
  return {
    success: true,
    lastStoragePath: recentStoragePaths[0] || '',
    recentStoragePaths
  };
});

const uploadCheckResponseSchema = {
  200: {
    type: 'object',
    properties: {
      exists: { type: 'boolean' },
      hasSameSizeCandidate: { type: 'boolean' },
      fileId: { type: 'string' },
      sourceId: { type: 'string' },
      fileName: { type: 'string' },
      size: { type: 'number' },
      sha256: { type: 'string' },
      up2kHash: { type: 'string' },
      fingerprint: { type: 'string' },
      file: fileRecordSchema
    },
    required: ['exists'],
    additionalProperties: false
  },
  400: errorSchema
};

async function handleUploadCheck(input, reply) {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const normalizedHash = sanitizeSha256(input?.hash || input?.fingerprint || input?.up2kHash || input?.sha256);
  const explicitSha256 = sanitizeSha256(input?.sha256);
  const size = Number(input?.size);
  let clientUp2k = sanitizeSha256(input?.up2kHash);
  if (!clientUp2k && Array.isArray(input?.chunkHashes) && input.chunkHashes.length > 0) {
    const clientChunkHashes = input.chunkHashes.map(h => String(h).toLowerCase());
    clientUp2k = clientChunkHashes.length === 1
      ? clientChunkHashes[0]
      : crypto.createHash('sha256').update(clientChunkHashes.join(':'), 'utf8').digest('hex');
  }

  if (!Number.isFinite(size) || size < 0) {
    return { exists: false, hasSameSizeCandidate: false };
  }

  const sameSizeEntries = [];
  for (const entry of filesCache) {
    if (entry.type === 'folder' || entry.size !== size) continue;
    const candidatePath = path.join(storageRoot(), entry.id);
    const candidateStat = await fs.promises.stat(candidatePath).catch(() => null);
    if (!candidateStat || !candidateStat.isFile() || candidateStat.size !== size) {
      continue;
    }
    sameSizeEntries.push({ entry, candidatePath });
  }

  const hasSameSizeCandidate = sameSizeEntries.length > 0;
  if ((!normalizedHash && !clientUp2k) || !hasSameSizeCandidate) {
    return { exists: false, hasSameSizeCandidate };
  }

  const explicitChunkSize = Number(input?.chunkSize);
  const chunkSize = explicitChunkSize > 0 ? explicitChunkSize : CHUNK_SIZE;

  for (const { entry, candidatePath } of sameSizeEntries) {
    if (!entry._up2kByChunkSize || typeof entry._up2kByChunkSize !== 'object') {
      entry._up2kByChunkSize = {};
    }
    if (entry.up2kHash && entry._up2kChunkSize && !entry._up2kByChunkSize[entry._up2kChunkSize]) {
      entry._up2kByChunkSize[entry._up2kChunkSize] = entry.up2kHash;
    }

    let cachedUp2kForChunkSize = entry._up2kByChunkSize[chunkSize] ||
      (((entry._up2kChunkSize || CHUNK_SIZE) === chunkSize) ? entry.up2kHash : null);

    if (!cachedUp2kForChunkSize && entry.sha256 && entry.size <= chunkSize) {
      cacheRecordUp2k(entry, chunkSize, entry.sha256);
      cachedUp2kForChunkSize = entry.sha256;
    }

    const preCachedValues = Object.values(entry._up2kByChunkSize);
    const matchesKnown = (target) => Boolean(
      target && (
        (entry.sha256 && target === entry.sha256) ||
        (cachedUp2kForChunkSize && target === cachedUp2kForChunkSize) ||
        (entry.up2kHash && target === entry.up2kHash) ||
        preCachedValues.includes(target)
      )
    );
    const alreadyMatchedInCache = Boolean(
      matchesKnown(normalizedHash) ||
      matchesKnown(explicitSha256) ||
      matchesKnown(clientUp2k)
    );

    const needsLazyHashCompute = !alreadyMatchedInCache && (
      !cachedUp2kForChunkSize ||
      Boolean((explicitSha256 || (normalizedHash && !clientUp2k)) && !entry.sha256)
    );

    if (needsLazyHashCompute) {
      const hashes = await computeFileHashes(candidatePath, chunkSize).catch(() => null);
      if (!hashes) continue;
      entry.sha256 = hashes.sha256;
      entry.fingerprint = hashes.sha256;
      entry.hashVersion = 2;
      cacheRecordUp2k(entry, chunkSize, hashes.up2kHash);
      cachedUp2kForChunkSize = hashes.up2kHash;
      const markerId = crypto.createHash('sha256').update(`stored:${entry.id}`).digest('hex');
      await writeCompletedUpload(markerId, entry.id, entry.fingerprint, {
        sha256: entry.sha256,
        up2kHash: entry.up2kHash,
        chunkSize,
        up2kByChunkSize: entry._up2kByChunkSize
      }).catch(() => { });
    }

    const knownUp2kValues = Object.values(entry._up2kByChunkSize);
    const matchesAfter = (target) => Boolean(
      target && (
        target === entry.sha256 ||
        target === cachedUp2kForChunkSize ||
        target === entry.up2kHash ||
        knownUp2kValues.includes(target)
      )
    );
    const isMatch = Boolean(
      matchesAfter(normalizedHash) ||
      matchesAfter(explicitSha256) ||
      matchesAfter(clientUp2k)
    );

    if (isMatch) {
      const matchedUp2k = (clientUp2k && knownUp2kValues.includes(clientUp2k))
        ? clientUp2k
        : ((normalizedHash && knownUp2kValues.includes(normalizedHash))
          ? normalizedHash
          : (cachedUp2kForChunkSize || entry.up2kHash || entry.sha256));
      const effectiveSha256 = entry.sha256 || matchedUp2k;
      return {
        exists: true,
        hasSameSizeCandidate: true,
        fileId: entry.id,
        sourceId: entry.id,
        fileName: entry.name,
        size: entry.size,
        sha256: effectiveSha256,
        up2kHash: matchedUp2k,
        fingerprint: effectiveSha256,
        file: toPublicFileRecord(entry)
      };
    }
  }

  return { exists: false, hasSameSizeCandidate };
}

fastify.get('/api/upload/check', {
  schema: {
    querystring: {
      type: 'object',
      properties: {
        fingerprint: { type: 'string', nullable: true },
        hash: { type: 'string', nullable: true },
        up2kHash: { type: 'string', nullable: true },
        sha256: { type: 'string', nullable: true },
        fileName: { type: 'string', nullable: true },
        fileId: { type: 'string', nullable: true },
        size: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        chunkSize: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] }
      },
      required: ['size'],
      additionalProperties: false
    },
    response: uploadCheckResponseSchema
  }
}, async (request, reply) => handleUploadCheck(request.query, reply));

fastify.post('/api/upload/check', {
  schema: {
    body: {
      type: 'object',
      properties: {
        hash: { type: 'string', nullable: true },
        fingerprint: { type: 'string', nullable: true },
        up2kHash: { type: 'string', nullable: true },
        sha256: { type: 'string', nullable: true },
        fileName: { type: 'string', nullable: true },
        fileId: { type: 'string', nullable: true },
        size: { type: 'integer', minimum: 0 },
        chunkHashes: {
          type: 'array',
          nullable: true,
          items: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
          maxItems: 65536
        },
        chunkSize: {
          type: 'integer',
          nullable: true,
          minimum: 1,
          maximum: 134217728
        }
      },
      required: ['size'],
      additionalProperties: false
    },
    response: uploadCheckResponseSchema
  }
}, async (request, reply) => handleUploadCheck(request.body, reply));

fastify.get('/api/upload/status/:fileId', {
  schema: {
    params: {
      type: 'object',
      properties: {
        fileId: { type: 'string', minLength: 1 }
      },
      required: ['fileId'],
      additionalProperties: false
    },
    querystring: {
      type: 'object',
      properties: {
        folderSessionId: { type: 'string', nullable: true },
        fileName: { type: 'string', nullable: true },
        totalChunks: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        totalSize: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        chunkSize: { anyOf: [{ type: 'string' }, { type: 'integer' }] }
      },
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          uploadedChunks: { type: 'array', items: { type: 'integer' } },
          merged: { type: 'boolean' },
          resetRequired: { type: 'boolean' }
        },
        required: ['uploadedChunks', 'merged', 'resetRequired']
      },
      400: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const fileId = sanitizeUploadId(request.params.fileId);
  if (!fileId) {
    return { uploadedChunks: [], merged: false, resetRequired: false };
  }

  const folderSessionId = sanitizeUploadId(request.query.folderSessionId);
  const safeRelativePath = sanitizeRelativePath(request.query.fileName);
  const config = normalizeUploadSessionConfig(request.query);

  return getUploadStatusState({
    fileId,
    folderSessionId,
    fileName: safeRelativePath,
    config
  });
});

fastify.post('/api/upload/status-batch', {
  schema: {
    body: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 500,
          items: {
            type: 'object',
            properties: {
              fileId: { type: 'string', minLength: 1 },
              folderSessionId: { type: 'string', nullable: true },
              fileName: { type: 'string', nullable: true },
              totalChunks: { type: 'integer', minimum: 1 },
              totalSize: { type: 'number', minimum: 0 },
              chunkSize: { type: 'integer', minimum: 1 }
            },
            required: ['fileId', 'totalChunks', 'totalSize', 'chunkSize'],
            additionalProperties: false
          }
        }
      },
      required: ['items'],
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fileId: { type: 'string' },
                uploadedChunks: { type: 'array', items: { type: 'integer' } },
                merged: { type: 'boolean' },
                resetRequired: { type: 'boolean' }
              },
              required: ['fileId', 'uploadedChunks', 'merged', 'resetRequired'],
              additionalProperties: false
            }
          }
        },
        required: ['items'],
        additionalProperties: false
      },
      400: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const items = await Promise.all(request.body.items.map(async item => {
    const fileId = sanitizeUploadId(item.fileId);
    const folderSessionId = sanitizeUploadId(item.folderSessionId);
    const fileName = sanitizeRelativePath(item.fileName);
    const config = normalizeUploadSessionConfig(item);

    if (!fileId || !config) {
      return {
        fileId: item.fileId,
        uploadedChunks: [],
        merged: false,
        resetRequired: false
      };
    }

    const status = await getUploadStatusState({
      fileId,
      folderSessionId,
      fileName,
      config
    });

    return {
      fileId,
      uploadedChunks: status.uploadedChunks,
      merged: status.merged,
      resetRequired: status.resetRequired
    };
  }));

  return { items };
});

fastify.post('/api/upload/chunk', {
  schema: {
    querystring: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        chunkIndex: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        chunkHash: { type: 'string' },
        chunkStart: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        totalChunks: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        totalSize: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        chunkSize: { anyOf: [{ type: 'string' }, { type: 'integer' }] }
      },
      additionalProperties: false
    },
    response: {
      200: successSchema,
      400: errorSchema,
      409: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const parts = request.parts();
  let fileId = sanitizeUploadId(request.query?.fileId);
  let chunkIndex = null;
  let chunkHash = sanitizeSha256(request.query?.chunkHash);
  let chunkStart = parsePositiveInteger(request.query?.chunkStart);
  const queryChunkIndex = Number(request.query?.chunkIndex);
  if (Number.isInteger(queryChunkIndex) && queryChunkIndex >= 0) {
    chunkIndex = queryChunkIndex;
  }
  const sessionConfig = normalizeUploadSessionConfig(request.query);
  let chunkHandled = false;

  for await (const part of parts) {
    if (part.type === 'field') {
      if (!fileId && part.fieldname === 'fileId') {
        fileId = sanitizeUploadId(part.value);
      } else if (chunkIndex === null && part.fieldname === 'chunkIndex') {
        const parsed = Number(part.value);
        if (Number.isInteger(parsed) && parsed >= 0) {
          chunkIndex = parsed;
        }
      } else if (chunkStart === null && part.fieldname === 'chunkStart') {
        const parsed = Number(part.value);
        if (Number.isInteger(parsed) && parsed >= 0) {
          chunkStart = parsed;
        }
      } else if (!chunkHash && part.fieldname === 'chunkHash') {
        chunkHash = sanitizeSha256(part.value);
      }
      continue;
    }

    if (part.type !== 'file') {
      continue;
    }

    if (!fileId || chunkIndex === null) {
      part.file.resume();
      return reply.status(400).send({ error: 'Invalid upload metadata' });
    }

    if (!chunkHash) {
      part.file.resume();
      return reply.status(400).send({ error: 'Chunk hash is required' });
    }

    const pendingInit = uploadSessionLocks.get(fileId);
    if (pendingInit) {
      await pendingInit.catch(() => { });
    }
    const existingSession = await readUploadSession(fileId);
    const legacyUploadedChunks = existingSession ? [] : await readLegacyUploadedChunks(fileId);
    const useLegacyChunkStore = !existingSession && legacyUploadedChunks.length > 0;

    if (useLegacyChunkStore) {
      const chunkDir = getUploadSessionDir(fileId);
      await fs.promises.mkdir(chunkDir, { recursive: true });

      const chunkPath = path.join(chunkDir, `chunk_${chunkIndex}`);
      try {
        await writeReadableToFile(part.file, chunkPath, {
          expectedHash: chunkHash
        });
      } catch (error) {
        error.statusCode = error.message === 'Chunk integrity check failed' ? 400 : (error.statusCode || 500);
        throw error;
      }
    } else {
      if (chunkStart === null || !sessionConfig) {
        part.file.resume();
        return reply.status(400).send({ error: 'Upload session metadata is required' });
      }

      if (chunkIndex >= sessionConfig.totalChunks || chunkStart !== (chunkIndex * sessionConfig.chunkSize) || chunkStart > sessionConfig.totalSize) {
        part.file.resume();
        return reply.status(400).send({ error: 'Invalid upload session chunk placement' });
      }

      let session;
      try {
        const hasSessionFiles = existingSession &&
          Boolean(await statIfExists(existingSession.dataPath)) &&
          Boolean(await statIfExists(existingSession.bitmapPath));
        session = hasSessionFiles ? existingSession : await ensureUploadSession(fileId, sessionConfig);

        if (!uploadSessionMatches(session, sessionConfig)) {
          throw new Error('Upload session metadata mismatch');
        }
      } catch (error) {
        error.statusCode = error.message === 'Upload session metadata mismatch' ? 409 : (error.statusCode || 500);
        throw error;
      }

      try {
        await writeReadableChunkToSession(part.file, session, chunkStart, {
          expectedHash: chunkHash,
          chunkIndex
        });
        await markUploadChunkReceived(session, chunkIndex);
      } catch (error) {
        error.statusCode = error.message === 'Chunk integrity check failed' ? 400 : (error.statusCode || 500);
        throw error;
      }
    }
    chunkHandled = true;
  }

  if (!chunkHandled) {
    return reply.status(400).send({ error: 'Chunk file is required' });
  }

  return { success: true };
});

fastify.post('/api/upload/merge', {
  schema: {
    body: {
      type: 'object',
      properties: {
        fileId: { type: 'string', nullable: true },
        fileName: { type: 'string', minLength: 1 },
        totalChunks: { type: 'integer', minimum: 1, nullable: true },
        totalSize: { type: 'integer', minimum: 0, nullable: true },
        folderSessionId: { type: 'string', nullable: true },
        dedupSourceId: { type: 'string', nullable: true },
        fingerprint: { type: 'string', nullable: true },
        fileHash: { type: 'string', nullable: true },
        hash: { type: 'string', nullable: true },
        expectedFileHash: { type: 'string', nullable: true },
        up2kHash: { type: 'string', nullable: true },
        sha256: { type: 'string', nullable: true },
        chunkHashes: {
          type: 'array',
          nullable: true,
          items: { type: 'string' },
          maxItems: 65536
        },
        chunkSize: { type: 'integer', minimum: 1, nullable: true }
      },
      required: ['fileName'],
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          merged: { type: 'boolean' },
          file: fileRecordSchema
        },
        required: ['success', 'merged'],
        additionalProperties: false
      },
      400: errorSchema,
      404: errorSchema,
      500: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const body = request.body;

  const fileId = body.fileId ? sanitizeUploadId(body.fileId) : null;
  const folderSessionId = body.folderSessionId ? sanitizeUploadId(body.folderSessionId) : null;
  const fileName = folderSessionId ? sanitizeRelativePath(body.fileName) : sanitizeFileName(body.fileName);
  const hasDedupSource = typeof body.dedupSourceId === 'string' && body.dedupSourceId.length > 0;
  const rawDedupBase = hasDedupSource ? path.basename(body.dedupSourceId.trim()) : '';
  const dedupSourceId = rawDedupBase && rawDedupBase !== '.' && rawDedupBase !== '..' ? rawDedupBase : null;
  const rawExpectedCandidates = [
    body.fingerprint,
    body.fileHash,
    body.hash,
    body.expectedFileHash,
    body.up2kHash,
    body.sha256
  ];
  const rawExpectedHash = rawExpectedCandidates.find(v => typeof v === 'string' && v.trim().length > 0);
  const hasExpectedHashField = rawExpectedHash !== undefined;

  const hasChunkHashesField = Array.isArray(body.chunkHashes) && body.chunkHashes.length > 0;
  let validChunkHashes = false;
  let clientChunkUp2k = null;
  if (hasChunkHashesField) {
    validChunkHashes = body.chunkHashes.every(h => typeof h === 'string' && /^[a-f0-9]{64}$/i.test(h));
    if (validChunkHashes) {
      const normalizedChunks = body.chunkHashes.map(h => h.toLowerCase());
      clientChunkUp2k = normalizedChunks.length === 1
        ? normalizedChunks[0]
        : crypto.createHash('sha256').update(normalizedChunks.join(':'), 'utf8').digest('hex');
    }
  }

  const clientFingerprint = hasExpectedHashField
    ? sanitizeSha256(rawExpectedHash.trim())
    : clientChunkUp2k;

  if (!fileName) {
    return reply.status(400).send({ error: 'Invalid fileName' });
  }

  const explicitMergeChunkSize = Number(body.chunkSize);
  const mergeChunkSize = explicitMergeChunkSize > 0 ? explicitMergeChunkSize : CHUNK_SIZE;
  let sourceHashes = null;
  let sourceUp2kChunkSize = null;
  let sourceEntry = null;
  if (hasDedupSource) {
    if (!dedupSourceId) {
      return reply.code(404).send({ error: 'Dedup source file no longer exists', code: 'DEDUP_SOURCE_MISSING' });
    }
    const sourcePath = path.join(storageRoot(), dedupSourceId);
    const sourceStats = await fs.promises.stat(sourcePath).catch(() => null);
    if (!sourceStats || !sourceStats.isFile()) {
      return reply.code(404).send({ error: 'Dedup source file no longer exists', code: 'DEDUP_SOURCE_MISSING' });
    }

    if ((hasExpectedHashField && !clientFingerprint) || (hasChunkHashesField && !validChunkHashes)) {
      return reply.status(400).send({ error: 'Fingerprint verification failed' });
    }

    sourceEntry = findFileRecord(dedupSourceId);
    if (sourceEntry) {
      if (!sourceEntry._up2kByChunkSize || typeof sourceEntry._up2kByChunkSize !== 'object') {
        sourceEntry._up2kByChunkSize = {};
      }
      if (sourceEntry.up2kHash && sourceEntry._up2kChunkSize && !sourceEntry._up2kByChunkSize[sourceEntry._up2kChunkSize]) {
        sourceEntry._up2kByChunkSize[sourceEntry._up2kChunkSize] = sourceEntry.up2kHash;
      }
    }

    const effectiveDedupChunkSize = !(explicitMergeChunkSize > 0) && sourceEntry?._up2kChunkSize > 0
      ? sourceEntry._up2kChunkSize
      : mergeChunkSize;
    let cachedUp2kForChunkSize = sourceEntry?._up2kByChunkSize?.[effectiveDedupChunkSize] ||
      ((sourceEntry && (sourceEntry._up2kChunkSize || CHUNK_SIZE) === effectiveDedupChunkSize) ? sourceEntry.up2kHash : null);

    if (!cachedUp2kForChunkSize && sourceEntry?.sha256 && sourceStats.size <= effectiveDedupChunkSize) {
      cacheRecordUp2k(sourceEntry, effectiveDedupChunkSize, sourceEntry.sha256);
      cachedUp2kForChunkSize = sourceEntry.sha256;
    }

    if (sourceEntry && (cachedUp2kForChunkSize || sourceEntry.up2kHash || sourceEntry.sha256)) {
      sourceHashes = {
        sha256: sourceEntry.sha256 || null,
        up2kHash: cachedUp2kForChunkSize || sourceEntry.up2kHash || sourceEntry.sha256
      };
      sourceUp2kChunkSize = cachedUp2kForChunkSize
        ? effectiveDedupChunkSize
        : (sourceEntry._up2kChunkSize || effectiveDedupChunkSize);
    } else {
      sourceHashes = await computeFileHashes(sourcePath, effectiveDedupChunkSize).catch(() => null);
      if (!sourceHashes) {
        return reply.code(404).send({ error: 'Dedup source file no longer exists', code: 'DEDUP_SOURCE_MISSING' });
      }
      sourceUp2kChunkSize = effectiveDedupChunkSize;
      if (sourceEntry) {
        sourceEntry.sha256 = sourceHashes.sha256;
        sourceEntry.fingerprint = sourceHashes.sha256;
        sourceEntry.hashVersion = 2;
        cacheRecordUp2k(sourceEntry, effectiveDedupChunkSize, sourceHashes.up2kHash);
        const markerId = crypto.createHash('sha256').update(`stored:${sourceEntry.id}`).digest('hex');
        await writeCompletedUpload(markerId, sourceEntry.id, sourceEntry.fingerprint, {
          sha256: sourceEntry.sha256,
          up2kHash: sourceEntry.up2kHash,
          chunkSize: effectiveDedupChunkSize,
          up2kByChunkSize: sourceEntry._up2kByChunkSize
        }).catch(() => { });
      }
    }

    if (hasExpectedHashField || hasChunkHashesField || clientChunkUp2k) {
      const getKnownUp2kValues = () => (sourceEntry?._up2kByChunkSize ? Object.values(sourceEntry._up2kByChunkSize) : []);
      const matchesCandidate = (targetHash) => {
        const knownUp2kValues = getKnownUp2kValues();
        return Boolean(
          targetHash && (
            (sourceHashes.sha256 && targetHash === sourceHashes.sha256) ||
            (sourceHashes.up2kHash && targetHash === sourceHashes.up2kHash) ||
            knownUp2kValues.includes(targetHash)
          )
        );
      };
      const verifyProvidedHashes = () => {
        const fpOk = !hasExpectedHashField || matchesCandidate(clientFingerprint);
        const chunksOk = !clientChunkUp2k || matchesCandidate(clientChunkUp2k);
        return Boolean((hasExpectedHashField || clientChunkUp2k) && fpOk && chunksOk);
      };
      let hashMatched = verifyProvidedHashes();
      if (
        !hashMatched &&
        (clientFingerprint || clientChunkUp2k) &&
        sourceEntry &&
        (!sourceEntry._up2kByChunkSize?.[mergeChunkSize] || !sourceEntry.sha256)
      ) {
        const recomputed = await computeFileHashes(sourcePath, mergeChunkSize).catch(() => null);
        if (recomputed) {
          sourceHashes = recomputed;
          sourceUp2kChunkSize = mergeChunkSize;
          sourceEntry.sha256 = recomputed.sha256;
          sourceEntry.fingerprint = recomputed.sha256;
          sourceEntry.hashVersion = 2;
          cacheRecordUp2k(sourceEntry, mergeChunkSize, recomputed.up2kHash);
          const markerId = crypto.createHash('sha256').update(`stored:${sourceEntry.id}`).digest('hex');
          await writeCompletedUpload(markerId, sourceEntry.id, sourceEntry.fingerprint, {
            sha256: sourceEntry.sha256,
            up2kHash: sourceEntry.up2kHash,
            chunkSize: mergeChunkSize,
            up2kByChunkSize: sourceEntry._up2kByChunkSize
          }).catch(() => { });
          hashMatched = verifyProvidedHashes();
        }
      }
      if (!hashMatched) {
        return reply.status(400).send({ error: 'Fingerprint verification failed' });
      }
    }
  } else {
    if (!fileId || !Number.isInteger(body.totalChunks) || body.totalChunks <= 0) {
      return reply.status(400).send({ error: 'Invalid upload configuration' });
    }
    if ((hasExpectedHashField && !clientFingerprint) || (hasChunkHashesField && !validChunkHashes)) {
      return reply.status(400).send({ error: 'Fingerprint verification failed' });
    }
  }

  if (!folderSessionId && !fileId && !dedupSourceId) {
    return reply.status(400).send({ error: 'Invalid fileId' });
  }

  const mergeLockKey = folderSessionId
    ? `folder:${folderSessionId}:${fileId || fileName}`
    : (dedupSourceId ? `dedup:${dedupSourceId}:${fileId || fileName}` : `file:${fileId}`);

  let mergePromise = uploadMergeLocks.get(mergeLockKey);
  if (!mergePromise) {
    mergePromise = (async () => {
      let mergedSha256 = null;
      let mergedUp2kHash = null;
      let mergedChunkSize = (hasDedupSource && !(explicitMergeChunkSize > 0) && sourceUp2kChunkSize > 0)
        ? sourceUp2kChunkSize
        : mergeChunkSize;

      if (folderSessionId) {
        const destinationPath = getStageFilePath(folderSessionId, fileName);
        try {
          const existingStats = await fs.promises.stat(destinationPath).catch(() => null);
          if (existingStats?.isFile()) {
            return { statusCode: 200, payload: { success: true, merged: true } };
          }

          if (dedupSourceId) {
            await linkFileToPath(dedupSourceId, destinationPath);
            mergedSha256 = sourceHashes?.sha256 || null;
            mergedUp2kHash = sourceHashes?.up2kHash || clientChunkUp2k || clientFingerprint;
            if (fileId) {
              uploadSessionChunkHashes.delete(fileId);
              uploadSessionsInMemory.delete(fileId);
              uploadSessionMetaLocks.delete(fileId);
              await fs.promises.rm(getUploadSessionDir(fileId), { recursive: true, force: true }).catch(() => { });
            }
          } else {
            const sessionResult = await finalizeUploadSession(
              fileId,
              destinationPath,
              clientFingerprint,
              validChunkHashes ? body.chunkHashes : null
            ).catch(error => {
              if (error?.message === 'Upload session data not found') {
                return null;
              }
              throw error;
            });

            if (!sessionResult) {
              const chunkDir = getUploadSessionDir(fileId);
              if (!(await statIfExists(chunkDir))) {
                return { statusCode: 400, payload: { error: 'Chunks not found' } };
              }
              const mergeResult = await mergeChunkDirectory(chunkDir, destinationPath, body.totalChunks, clientFingerprint);
              mergedSha256 = mergeResult.sha256;
              mergedUp2kHash = mergeResult.up2kHash;
              uploadSessionChunkHashes.delete(fileId);
              uploadSessionsInMemory.delete(fileId);
              uploadSessionMetaLocks.delete(fileId);
              await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => { });
            } else {
              mergedSha256 = sessionResult.sha256;
              mergedUp2kHash = sessionResult.up2kHash;
              mergedChunkSize = sessionResult.chunkSize || mergeChunkSize;
            }
          }

          return { statusCode: 200, payload: { success: true, merged: true } };
        } catch (err) {
          await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
          if (dedupSourceId && (err.message === 'Duplicate source not found' || err.code === 'ENOENT')) {
            return {
              statusCode: 404,
              payload: { error: 'Dedup source file no longer exists', code: 'DEDUP_SOURCE_MISSING' }
            };
          }
          const isClientError =
            err.message?.startsWith('Missing chunk') ||
            err.message === 'Fingerprint verification failed' ||
            err.message === 'Upload session size mismatch';
          return {
            statusCode: isClientError ? 400 : 500,
            payload: { error: err.message || 'Merge failed' }
          };
        }
      }

      if (fileId && !dedupSourceId) {
        const hasPendingSession = Boolean(await statIfExists(getUploadSessionDir(fileId)));
        const completed = hasPendingSession ? null : await readCompletedUpload(fileId);
        if (completed) {
          const existingRecord = findFileRecord(completed.storedId);
          if (existingRecord) {
            return { statusCode: 200, payload: { success: true, file: toPublicFileRecord(existingRecord), merged: true } };
          }

          const existingPath = path.join(storageRoot(), completed.storedId);
          const existingStats = await fs.promises.stat(existingPath).catch(() => null);
          if (existingStats?.isFile()) {
            const effectiveCompletedFingerprint = completed.fingerprint || completed.sha256 || completed.up2kHash;
            const fileRecord = buildFileRecord(
              completed.storedId,
              extractOriginalName(completed.storedId, fileName),
              existingStats.size,
              existingStats.mtime.toISOString(),
              {
                ...(effectiveCompletedFingerprint ? { fingerprint: effectiveCompletedFingerprint, hashVersion: completed.hashVersion || 2 } : {}),
                ...(completed.sha256 ? { sha256: completed.sha256 } : {}),
                ...(completed.up2kHash ? { up2kHash: completed.up2kHash, _up2kChunkSize: completed.chunkSize || CHUNK_SIZE } : {})
              }
            );
            if (completed.up2kByChunkSize) {
              fileRecord._up2kByChunkSize = {
                ...(fileRecord._up2kByChunkSize || {}),
                ...completed.up2kByChunkSize
              };
            }
            upsertFileRecord(fileRecord);
            const publicFileRecord = toPublicFileRecord(fileRecord);
            fastify.io.emit('file-added', publicFileRecord);
            return { statusCode: 200, payload: { success: true, file: publicFileRecord, merged: true } };
          }
        }
      }

      const storedId = createStoredFileId(fileName);
      const destinationPath = path.join(storageRoot(), storedId);
      let mergedBytes = null;

      try {
        if (dedupSourceId) {
          await linkFileToPath(dedupSourceId, destinationPath);
          mergedSha256 = sourceHashes?.sha256 || null;
          mergedUp2kHash = (
            (clientFingerprint && sourceEntry?._up2kByChunkSize && Object.values(sourceEntry._up2kByChunkSize).includes(clientFingerprint))
              ? clientFingerprint
              : (sourceHashes?.up2kHash || clientChunkUp2k || clientFingerprint)
          );
          if (mergedUp2kHash && sourceEntry?._up2kByChunkSize) {
            if (sourceEntry._up2kByChunkSize[mergedChunkSize] === mergedUp2kHash) {
              // mergedChunkSize already matches mergedUp2kHash
            } else {
              const matchedEntry = Object.entries(sourceEntry._up2kByChunkSize).find(([, val]) => val === mergedUp2kHash);
              if (matchedEntry && Number(matchedEntry[0]) > 0) {
                mergedChunkSize = Number(matchedEntry[0]);
              }
            }
          }
          if (fileId) {
            uploadSessionChunkHashes.delete(fileId);
            uploadSessionsInMemory.delete(fileId);
            uploadSessionMetaLocks.delete(fileId);
            await fs.promises.rm(getUploadSessionDir(fileId), { recursive: true, force: true }).catch(() => { });
          }
        } else {
          const sessionResult = await finalizeUploadSession(
            fileId,
            destinationPath,
            clientFingerprint,
            validChunkHashes ? body.chunkHashes : null
          ).catch(error => {
            if (error?.message === 'Upload session data not found') {
              return null;
            }
            throw error;
          });

          if (sessionResult) {
            mergedBytes = sessionResult.size;
            mergedSha256 = sessionResult.sha256;
            mergedUp2kHash = sessionResult.up2kHash;
            mergedChunkSize = sessionResult.chunkSize || mergeChunkSize;
          } else {
            const chunkDir = getUploadSessionDir(fileId);
            if (!(await statIfExists(chunkDir))) {
              return { statusCode: 400, payload: { error: 'Chunks not found' } };
            }
            const mergeResult = await mergeChunkDirectory(chunkDir, destinationPath, body.totalChunks, clientFingerprint);
            mergedBytes = mergeResult.size;
            mergedSha256 = mergeResult.sha256;
            mergedUp2kHash = mergeResult.up2kHash;
            uploadSessionChunkHashes.delete(fileId);
            uploadSessionsInMemory.delete(fileId);
            uploadSessionMetaLocks.delete(fileId);
            await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => { });
          }
        }

        const stats = await fs.promises.stat(destinationPath);
        if (mergedBytes !== null && stats.size !== mergedBytes) {
          throw new Error('Merged file size mismatch');
        }

        const verifiedSha256 = mergedSha256 || null;
        const verifiedUp2kHash = mergedUp2kHash || verifiedSha256 || clientFingerprint;
        const verifiedFingerprint = verifiedSha256 || verifiedUp2kHash || clientFingerprint;
        const fileRecord = buildFileRecord(
          storedId,
          fileName,
          stats.size,
          stats.mtime.toISOString(),
          {
            ...(verifiedFingerprint ? { fingerprint: verifiedFingerprint, hashVersion: 2 } : {}),
            ...(verifiedSha256 ? { sha256: verifiedSha256 } : {}),
            ...(verifiedUp2kHash ? { up2kHash: verifiedUp2kHash, _up2kChunkSize: mergedChunkSize } : {})
          }
        );
        if (dedupSourceId && sourceEntry?._up2kByChunkSize) {
          fileRecord._up2kByChunkSize = {
            ...sourceEntry._up2kByChunkSize,
            ...(fileRecord._up2kByChunkSize || {})
          };
        }

        upsertFileRecord(fileRecord);
        const markerId = fileId || crypto.createHash('sha256').update(`stored:${storedId}`).digest('hex');
        await writeCompletedUpload(markerId, storedId, verifiedFingerprint, {
          sha256: verifiedSha256,
          up2kHash: verifiedUp2kHash,
          chunkSize: mergedChunkSize,
          up2kByChunkSize: fileRecord._up2kByChunkSize
        });
        const publicFileRecord = toPublicFileRecord(fileRecord);
        fastify.io.emit('file-added', publicFileRecord);

        return { statusCode: 200, payload: { success: true, file: publicFileRecord, merged: true } };
      } catch (err) {
        await fs.promises.rm(destinationPath, { force: true }).catch(() => { });
        if (dedupSourceId && (err.message === 'Duplicate source not found' || err.code === 'ENOENT')) {
          return {
            statusCode: 404,
            payload: { error: 'Dedup source file no longer exists', code: 'DEDUP_SOURCE_MISSING' }
          };
        }
        const isClientError =
          err.message?.startsWith('Missing chunk') ||
          err.message === 'Fingerprint verification failed' ||
          err.message === 'Upload session size mismatch';
        return {
          statusCode: isClientError ? 400 : 500,
          payload: { error: err.message || 'Merge failed' }
        };
      }
    })();

    uploadMergeLocks.set(mergeLockKey, mergePromise);
  }

  try {
    const result = await mergePromise;
    return reply.status(result.statusCode).send(result.payload);
  } finally {
    if (uploadMergeLocks.get(mergeLockKey) === mergePromise) {
      uploadMergeLocks.delete(mergeLockKey);
    }
  }
});

fastify.post('/api/upload/folder/finalize', {
  schema: {
    body: {
      type: 'object',
      properties: {
        folderSessionId: { type: 'string', minLength: 1 },
        folderName: { type: 'string', minLength: 1 }
      },
      required: ['folderSessionId', 'folderName'],
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          file: fileRecordSchema
        },
        required: ['success', 'file'],
        additionalProperties: false
      },
      400: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const body = request.body;

  const folderSessionId = sanitizeUploadId(body.folderSessionId);
  const folderName = sanitizeDisplaySegment(body.folderName);
  if (!folderSessionId || !folderName) {
    return reply.status(400).send({ error: 'Invalid folder finalize payload' });
  }

  const stagePath = path.join(getStageDir(folderSessionId), folderName);
  const stagedStats = await fs.promises.stat(stagePath).catch(() => null);
  if (!stagedStats?.isDirectory()) {
    return reply.status(400).send({ error: 'Folder staging not found' });
  }

  const finalId = createStoredFolderId(folderName);
  const finalPath = path.join(storageRoot(), finalId);

  await fs.promises.rename(stagePath, finalPath);
  await fs.promises.rm(getStageDir(folderSessionId), { recursive: true, force: true }).catch(() => { });

  const folderRecord = buildFolderRecord(
    finalId,
    folderName,
    await getFolderSize(finalPath),
    new Date().toISOString()
  );

  upsertFileRecord(folderRecord);
  const publicFolderRecord = toPublicFileRecord(folderRecord);
  fastify.io.emit('file-added', publicFolderRecord);

  return { success: true, file: publicFolderRecord };
});

fastify.delete('/api/upload/cancel/:fileId', {
  schema: {
    params: {
      type: 'object',
      properties: {
        fileId: { type: 'string', minLength: 1 }
      },
      required: ['fileId'],
      additionalProperties: false
    },
    response: {
      200: successSchema,
      400: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const fileId = sanitizeUploadId(request.params.fileId);
  if (!fileId) {
    return { success: true };
  }

  uploadSessionChunkHashes.delete(fileId);
  uploadSessionsInMemory.delete(fileId);
  uploadSessionMetaLocks.delete(fileId);
  await fs.promises.rm(getUploadSessionDir(fileId), { recursive: true, force: true }).catch(() => { });
  return { success: true };
});

fastify.delete('/api/upload/folder/:folderSessionId', {
  schema: {
    params: {
      type: 'object',
      properties: {
        folderSessionId: { type: 'string', minLength: 1 }
      },
      required: ['folderSessionId'],
      additionalProperties: false
    },
    response: {
      200: successSchema,
      400: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const folderSessionId = sanitizeUploadId(request.params.folderSessionId);
  if (!folderSessionId) {
    return { success: true };
  }

  await fs.promises.rm(getStageDir(folderSessionId), { recursive: true, force: true }).catch(() => { });
  return { success: true };
});

fastify.get('/files/:id', async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const fileId = path.basename(request.params.id);
  const filePath = path.join(storageRoot(), fileId);
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats?.isFile()) {
    return reply.status(404).send({ error: 'File not found' });
  }

  const originalName = extractOriginalName(fileId, fileId);
  const disposition = request.query.preview === 'true' ? 'inline' : 'attachment';
  return sendFileResponse(request, reply, filePath, originalName, {
    disposition,
    mimeType: guessMimeType(originalName)
  });
});

const MAX_TREE_ITEMS = 2000;

function isValidStoredFolderId(id) {
  if (typeof id !== 'string' || !id) return false;
  if (id === '.' || id === '..' || id === TMP_SUBDIR || id === STAGING_SUBDIR || id === COMPLETED_SUBDIR) {
    return false;
  }
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) {
    return false;
  }
  return path.basename(id) === id;
}

fastify.get('/api/folders/:id/tree', async (request, reply) => {
  if (!isStorageConfigured || !storagePath) {
    return reply.code(400).send({ error: 'Storage directory not configured' });
  }

  const id = request.params?.id;
  if (!isValidStoredFolderId(id)) {
    return reply.code(400).send({ error: 'Invalid folder ID' });
  }

  const storeRootPath = storageRoot();
  const storeRootReal = storeRootPath ? await fs.promises.realpath(storeRootPath).catch(() => null) : null;
  if (!storeRootReal) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  const storeRootWithSep = storeRootReal.endsWith(path.sep) ? storeRootReal : storeRootReal + path.sep;

  const folderPath = path.join(storeRootPath, id);
  const stats = await fs.promises.stat(folderPath).catch(() => null);
  if (!stats) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  if (!stats.isDirectory()) {
    return reply.code(400).send({ error: 'Target is not a directory' });
  }

  const rootReal = await fs.promises.realpath(folderPath).catch(() => null);
  if (!rootReal) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  if (!rootReal.startsWith(storeRootWithSep)) {
    return reply.code(403).send({ error: 'Access denied: symlink escape detected' });
  }
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;

  const items = [];
  let totalCount = 0;
  let truncated = false;
  const visitedDirs = new Set([rootReal]);

  const walk = async (currentDir) => {
    if (truncated) return;
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) return;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        const entryReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!entryReal || !entryReal.startsWith(rootWithSep)) {
          continue;
        }
        const targetStat = await fs.promises.stat(entryReal).catch(() => null);
        if (!targetStat) continue;

        if (targetStat.isDirectory()) {
          if (visitedDirs.has(entryReal)) continue;
          visitedDirs.add(entryReal);
          await walk(fullPath);
        } else if (targetStat.isFile()) {
          if (items.length >= MAX_TREE_ITEMS) {
            truncated = true;
            return;
          }
          const relPosixPath = path.relative(rootReal, fullPath).split(path.sep).join('/');
          items.push({
            path: relPosixPath,
            name: entry.name,
            size: targetStat.size,
            mtime: targetStat.mtimeMs
          });
          totalCount = items.length;
        }
        continue;
      }

      if (entry.isDirectory()) {
        const dirReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (!dirReal || !dirReal.startsWith(rootWithSep) || visitedDirs.has(dirReal)) {
          continue;
        }
        visitedDirs.add(dirReal);
        await walk(fullPath);
        continue;
      }

      if (entry.isFile()) {
        const fileStat = await fs.promises.stat(fullPath).catch(() => null);
        if (!fileStat || !fileStat.isFile()) continue;
        if (items.length >= MAX_TREE_ITEMS) {
          truncated = true;
          return;
        }
        const relPosixPath = path.relative(rootReal, fullPath).split(path.sep).join('/');
        items.push({
          path: relPosixPath,
          name: entry.name,
          size: fileStat.size,
          mtime: fileStat.mtimeMs
        });
        totalCount = items.length;
      }
    }
  };

  await walk(rootReal);

  const displayName = findFileRecord(id)?.name || extractOriginalName(id, id);
  reply.header('Cache-Control', 'no-store, max-age=0');
  return reply.code(200).send({
    id,
    name: displayName,
    items,
    totalCount: items.length,
    truncated,
    maxItems: MAX_TREE_ITEMS
  });
});

fastify.get('/api/folders/:id/file', async (request, reply) => {
  if (!isStorageConfigured || !storagePath) {
    return reply.code(400).send({ error: 'Storage directory not configured' });
  }

  const id = request.params?.id;
  if (!isValidStoredFolderId(id)) {
    return reply.code(400).send({ error: 'Invalid folder ID' });
  }

  const rawRelPath = request.query?.path;
  if (typeof rawRelPath !== 'string' || rawRelPath.includes('\0')) {
    return reply.code(400).send({ error: 'Invalid file path' });
  }
  const relPath = String(rawRelPath || '').trim();
  if (
    !relPath ||
    relPath.includes('\0') ||
    /^[a-zA-Z]:/.test(relPath) ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\')
  ) {
    return reply.code(400).send({ error: 'Invalid file path' });
  }

  const segments = relPath.split(/[\\/]+/);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    return reply.code(400).send({ error: 'Invalid relative path' });
  }

  const storeRootPath = storageRoot();
  const storeRootReal = storeRootPath ? await fs.promises.realpath(storeRootPath).catch(() => null) : null;
  if (!storeRootReal) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  const storeRootWithSep = storeRootReal.endsWith(path.sep) ? storeRootReal : storeRootReal + path.sep;

  const folderPath = path.join(storeRootPath, id);
  const folderStats = await fs.promises.stat(folderPath).catch(() => null);
  if (!folderStats) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  if (!folderStats.isDirectory()) {
    return reply.code(400).send({ error: 'Target is not a directory' });
  }

  const rootReal = await fs.promises.realpath(folderPath).catch(() => null);
  if (!rootReal) {
    return reply.code(404).send({ error: 'Folder not found' });
  }
  if (!rootReal.startsWith(storeRootWithSep)) {
    return reply.code(403).send({ error: 'Access denied: symlink escape detected' });
  }
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;

  const candidatePath = path.resolve(rootReal, ...segments);
  if (!candidatePath.startsWith(rootWithSep)) {
    return reply.code(403).send({ error: 'Access denied: path traversal detected' });
  }

  let targetReal;
  try {
    targetReal = await fs.promises.realpath(candidatePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const cleanRoot = rootReal.replace(/^(\\\\\?\\|\\\?\?\\)/, '');
      const cleanRootWithSep = cleanRoot.endsWith(path.sep) ? cleanRoot : cleanRoot + path.sep;
      let cur = candidatePath;
      while (cur.startsWith(rootWithSep) && cur !== rootReal) {
        const curReal = await fs.promises.realpath(cur).catch(() => null);
        if (curReal) {
          if (curReal !== rootReal && !curReal.startsWith(rootWithSep)) {
            return reply.code(403).send({ error: 'Access denied: symlink escape detected' });
          }
          break;
        }
        const linkTarget = await fs.promises.readlink(cur).catch(() => null);
        if (linkTarget !== null) {
          const cleanLink = String(linkTarget).replace(/^(\\\\\?\\|\\\?\?\\)/, '');
          const resolvedLink = path.resolve(path.dirname(cur), cleanLink);
          if (resolvedLink !== cleanRoot && !resolvedLink.startsWith(cleanRootWithSep)) {
            return reply.code(403).send({ error: 'Access denied: symlink escape detected' });
          }
        }
        cur = path.dirname(cur);
      }
      return reply.code(404).send({ error: 'File not found' });
    }
    return reply.code(403).send({ error: 'Access denied' });
  }

  if (!targetReal.startsWith(rootWithSep)) {
    return reply.code(403).send({ error: 'Access denied: symlink escape detected' });
  }

  const targetStats = await fs.promises.stat(targetReal).catch(() => null);
  if (!targetStats) {
    return reply.code(404).send({ error: 'File not found' });
  }
  if (!targetStats.isFile()) {
    return reply.code(400).send({ error: 'Target is not a file' });
  }

  return sendFileResponse(request, reply, targetReal, path.basename(targetReal), {
    disposition: request.query?.preview === 'true' ? 'inline' : 'attachment'
  });
});

fastify.get('/api/extract/:id', async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const fileId = path.basename(request.params.id);
  const isPrepare = request.query?.prepare === '1' || request.query?.prepare === 'true';
  if (!fileId || fileId === '.' || fileId === '..' || fileId === TMP_SUBDIR || fileId === STAGING_SUBDIR || fileId === COMPLETED_SUBDIR) {
    return reply.status(404).send({ error: isPrepare ? 'Folder not found' : 'File not found' });
  }
  const filePath = path.join(storageRoot(), fileId);
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats || (isPrepare && !stats.isDirectory())) {
    return reply.status(404).send({ error: isPrepare ? 'Folder not found' : 'File not found' });
  }

  if (stats.isDirectory()) {
    try {
      const cleanFolderName = resolveCleanFolderName(fileId);
      const folderMeta = await getCachedFolderZipEntries(fileId, filePath, stats);
      if (folderMeta.error) {
        return reply.status(folderMeta.statusCode || 400).send({ error: folderMeta.error });
      }

      if (isPrepare) {
        reply.header('Cache-Control', 'no-store, max-age=0');
        return reply.code(200).send({
          ready: true,
          streaming: true,
          fileName: `${cleanFolderName}.zip`
        });
      }

      return await streamFolderZip(request, reply, fileId, cleanFolderName, folderMeta);
    } catch (err) {
      if (!reply.sent && !reply.raw.headersSent) {
        return reply.status(500).send({ error: err.message || 'Could not prepare folder download' });
      }
      return;
    }
  }

  const MAX_TOTAL_UNCOMPRESSED_SIZE = 500 * 1024 * 1024;
  if (stats.size > MAX_TOTAL_UNCOMPRESSED_SIZE) {
    return reply.status(400).send({ error: 'ZIP extract is limited to 500MB source files' });
  }

  try {
    const zip = new AdmZip(filePath);
    const rawEntries = zip.getEntries();
    const entries = rawEntries.filter(entry => {
      const n = String(entry.entryName || '').replace(/\\/g, '/');
      return !n.startsWith('__MACOSX/') && !n.includes('/__MACOSX/');
    });

    let totalUncompressedSize = 0;
    for (const entry of entries) {
      const rawEntryName = String(entry.entryName || '');
      const normEntryName = rawEntryName.replace(/\\/g, '/');
      const trimmedEntryName = normEntryName.replace(/\/+$/, '');
      const entrySegments = trimmedEntryName ? trimmedEntryName.split('/') : [];
      if (
        !rawEntryName ||
        rawEntryName.includes('\0') ||
        normEntryName.startsWith('/') ||
        /^[a-zA-Z]:/.test(normEntryName) ||
        entrySegments.length === 0 ||
        entrySegments.some(seg => !seg || seg === '.' || seg === '..')
      ) {
        return reply.status(400).send({ error: 'Invalid ZIP entry path' });
      }

      const declaredSize = Number(entry.header?.size ?? 0);
      const compressedSize = Number(entry.header?.compressedSize ?? 0);
      if (!Number.isFinite(declaredSize) || declaredSize < 0 || (declaredSize === 0 && compressedSize > 2)) {
        return reply.status(400).send({ error: 'Archive exceeds maximum allowed uncompressed size (500MB)' });
      }
      totalUncompressedSize += declaredSize;
      if (totalUncompressedSize > MAX_TOTAL_UNCOMPRESSED_SIZE) {
        return reply.status(400).send({ error: 'Archive exceeds maximum allowed uncompressed size (500MB)' });
      }
    }

    const fileEntries = entries.filter(entry => {
      const n = String(entry.entryName || '').replace(/\\/g, '/');
      return !entry.isDirectory && Boolean(n) && !n.endsWith('/');
    });

    if (fileEntries.length === 0) {
      return reply.status(400).send({ error: 'ZIP file is empty' });
    }

    const normalizedFileEntries = fileEntries.map(entry => ({
      entry,
      normName: String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '')
    })).filter(item => Boolean(item.normName));

    const allEntryRoots = new Set(
      entries
        .map(entry => String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').split('/')[0])
        .filter(Boolean)
    );
    const rootNames = new Set(
      normalizedFileEntries
        .map(item => item.normName.split('/')[0])
        .filter(Boolean)
    );
    const singleRoot = (rootNames.size === 1 && allEntryRoots.size === 1) ? Array.from(rootNames)[0] : null;
    const isSingleRootFolder = Boolean(
      singleRoot &&
      singleRoot !== '.' &&
      singleRoot !== '..' &&
      sanitizeDisplaySegment(singleRoot) === singleRoot &&
      normalizedFileEntries.every(item => {
        if (!item.normName.startsWith(`${singleRoot}/`)) return false;
        const relInside = item.normName.slice(singleRoot.length + 1);
        return Boolean(relInside && sanitizeRelativePath(relInside));
      })
    );

    if (isSingleRootFolder) {
      const originalName = extractOriginalName(fileId, fileId);
      return sendFileResponse(request, reply, filePath, originalName);
    }

    let actualExtractedBytes = 0;

    if (fileEntries.length === 1) {
      const entry = fileEntries[0];
      const normName = String(entry.entryName || '').replace(/\\/g, '/');
      const fileBuffer = entry.getData();
      actualExtractedBytes += fileBuffer.length;
      if (actualExtractedBytes > MAX_TOTAL_UNCOMPRESSED_SIZE) {
        return reply.status(400).send({ error: 'Archive exceeds maximum allowed uncompressed size (500MB)' });
      }
      const fileName = sanitizeFileName(path.posix.basename(normName));
      reply.header('Content-Disposition', safeContentDisposition(fileName, 'attachment'));
      reply.header('Content-Length', fileBuffer.length);
      reply.type(guessMimeType(fileName));
      return reply.send(fileBuffer);
    }

    const baseName = sanitizeDisplaySegment(extractOriginalName(fileId, 'archive').replace(/\.zip$/i, ''));
    const repackedZip = new AdmZip();
    let addedFiles = 0;

    for (const { entry, normName } of normalizedFileEntries) {
      const safeEntryName = sanitizeRelativePath(normName);
      if (!safeEntryName) continue;

      const fileBuffer = entry.getData();
      actualExtractedBytes += fileBuffer.length;
      if (actualExtractedBytes > MAX_TOTAL_UNCOMPRESSED_SIZE) {
        return reply.status(400).send({ error: 'Archive exceeds maximum allowed uncompressed size (500MB)' });
      }

      repackedZip.addFile(`${baseName}/${safeEntryName}`, fileBuffer);
      addedFiles++;
    }

    if (addedFiles === 0) {
      return reply.status(400).send({ error: 'ZIP file is empty' });
    }

    const zipBuffer = repackedZip.toBuffer();
    reply.header('Content-Disposition', safeContentDisposition(`${baseName}.zip`, 'attachment'));
    reply.header('Content-Length', zipBuffer.length);
    reply.type('application/zip');
    return reply.send(zipBuffer);
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than/i.test(err?.message || '')) {
      return reply.status(400).send({ error: 'Archive exceeds maximum allowed uncompressed size (500MB)' });
    }
    return reply.status(500).send({ error: err.message || 'Could not extract ZIP file' });
  }
});

fastify.delete('/api/files/:id', {
  preHandler: fastify.verifyAdmin,
  schema: {
    params: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 }
      },
      required: ['id'],
      additionalProperties: false
    },
    response: {
      200: successSchema,
      400: errorSchema,
      401: errorSchema,
      403: errorSchema,
      404: errorSchema
    }
  }
}, async (request, reply) => {
  if (!isStorageConfigured) {
    return reply.status(400).send({ error: 'Storage not configured' });
  }

  const fileId = path.basename(request.params.id);
  if (!fileId || fileId === '.' || fileId === '..' || fileId === TMP_SUBDIR || fileId === STAGING_SUBDIR || fileId === COMPLETED_SUBDIR) {
    return reply.status(404).send({ error: 'File not found' });
  }
  const filePath = path.join(storageRoot(), fileId);
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats) {
    return reply.status(404).send({ error: 'File not found' });
  }

  const resolvedTargetPath = path.resolve(filePath);
  if (stats.isDirectory()) {
    const activeStreams = activeFolderZipStreams.get(fileId);
    if (activeStreams && activeStreams.size > 0) {
      for (const streamTracker of activeStreams) {
        try {
          streamTracker.abort();
        } catch {
          // Ignore abort errors
        }
      }
      await Promise.allSettled(Array.from(activeStreams, s => s.donePromise));
    }
    const targetPrefix = resolvedTargetPath.endsWith(path.sep) ? resolvedTargetPath : resolvedTargetPath + path.sep;
    const matchingFileStreams = Array.from(activeFileStreams).filter(
      s => s.filePath === resolvedTargetPath || s.filePath.startsWith(targetPrefix)
    );
    if (matchingFileStreams.length > 0) {
      for (const s of matchingFileStreams) {
        try {
          s.abort();
        } catch {
          // Ignore abort errors
        }
      }
      await Promise.allSettled(matchingFileStreams.map(s => s.donePromise));
    }
    await removePathWithRetry(filePath, true, 5, 25);
    invalidateFolderZipEntryCache(fileId);
  } else {
    const matchingFileStreams = Array.from(activeFileStreams).filter(
      s => s.filePath === resolvedTargetPath
    );
    if (matchingFileStreams.length > 0) {
      for (const s of matchingFileStreams) {
        try {
          s.abort();
        } catch {
          // Ignore abort errors
        }
      }
      await Promise.allSettled(matchingFileStreams.map(s => s.donePromise));
    }
    await removePathWithRetry(filePath, false, 5, 25);
  }

  filesCache = filesCache.filter(record => record.id !== fileId);
  fastify.io.emit('file-deleted', fileId);
  return { success: true };
});

fastify.post('/api/shutdown', {
  preValidation: async (request) => {
    if (!request.body || typeof request.body !== 'object') {
      request.body = {};
    }
  },
  preHandler: fastify.verifyAdmin,
  schema: {
    body: {
      type: 'object',
      properties: {
        deleteData: { type: 'boolean' }
      },
      additionalProperties: false
    },
    response: {
      200: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          deleteData: { type: 'boolean' },
          mode: { type: 'string' }
        },
        required: ['success']
      },
      400: errorSchema,
      401: errorSchema,
      403: errorSchema
    }
  }
}, async (request, reply) => {
  const deleteData = request.body?.deleteData !== undefined ? Boolean(request.body.deleteData) : true;

  if (storagePath) {
    try {
      const donePromises = [];
      for (const streamSet of activeFolderZipStreams.values()) {
        for (const streamTracker of streamSet) {
          if (streamTracker?.donePromise) {
            donePromises.push(streamTracker.donePromise);
          }
          try {
            streamTracker.abort();
          } catch {
            // Ignore abort errors
          }
        }
      }
      activeFolderZipStreams.clear();
      for (const fileStreamTracker of activeFileStreams) {
        if (fileStreamTracker?.donePromise) {
          donePromises.push(fileStreamTracker.donePromise);
        }
        try {
          fileStreamTracker.abort();
        } catch {
          // Ignore abort errors
        }
      }
      activeFileStreams.clear();
      await Promise.allSettled(donePromises);
      invalidateFolderZipEntryCache();
      if (deleteData) {
        filesCache = [];
        uploadSessionChunkHashes.clear();
        uploadSessionsInMemory.clear();
        uploadSessionMetaLocks.clear();
        await removePathWithRetry(storageRoot(), true, 5, 25).catch(() => { });
      } else {
        await Promise.allSettled(Array.from(uploadSessionMetaLocks.values()));
      }
    } catch (err) {
      console.error('Error deleting files:', err);
    }
  }

  reply.send({
    success: true,
    deleteData,
    mode: deleteData ? 'delete-all' : 'keep-files'
  });

  setTimeout(() => {
    console.log('Server cleaned up and terminating.');
    process.exit(0);
  }, 500);
});

async function getLatestMtimeMs(targetPath, visited = new Set()) {
  const lstats = await fs.promises.lstat(targetPath).catch(() => null);
  if (!lstats || lstats.isSymbolicLink()) return 0;
  let latest = lstats.mtimeMs || 0;
  if (lstats.isDirectory()) {
    const realCurrent = await fs.promises.realpath(targetPath).catch(() => path.resolve(targetPath));
    if (visited.has(realCurrent)) return latest;
    visited.add(realCurrent);

    const entries = await fs.promises.readdir(targetPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childMtime = await getLatestMtimeMs(path.join(targetPath, entry.name), visited);
      if (childMtime > latest) {
        latest = childMtime;
      }
    }
  }
  return latest;
}

async function cleanupChildren(dirPath, maxAgeMs = CLEANUP_AGE_MS, shouldSkip = null) {
  if (!dirPath || !(await statIfExists(dirPath))) return;
  const now = Date.now();
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (shouldSkip && shouldSkip(entry.name, fullPath)) continue;
    const latestMtimeMs = entry.isDirectory()
      ? await getLatestMtimeMs(fullPath)
      : (await statIfExists(fullPath))?.mtimeMs || 0;
    if (latestMtimeMs > 0 && (now - latestMtimeMs > maxAgeMs)) {
      await fs.promises.rm(fullPath, { recursive: true, force: true }).catch(() => { });
    }
  }
}

setInterval(async () => {
  if (!storagePath) return;

  const tmp = tempRoot();
  const stage = stagingRoot();
  const now = Date.now();

  await cleanupChildren(
    tmp,
    CLEANUP_AGE_MS,
    (name) =>
      name === COMPLETED_SUBDIR ||
      uploadSessionLocks.has(name) ||
      uploadMergeLocks.has(`file:${name}`) ||
      Array.from(uploadMergeLocks.keys()).some(k => k.startsWith('folder:') && k.endsWith(`:${name}`))
  );
  await cleanupChildren(
    stage,
    CLEANUP_AGE_MS,
    (name) => Array.from(uploadMergeLocks.keys()).some(k => k.startsWith(`folder:${name}:`))
  );

  const completed = completedRoot();
  if (completed && await statIfExists(completed)) {
    const markerFiles = await fs.promises.readdir(completed).catch(() => []);
    for (const markerFile of markerFiles) {
      const markerPath = path.join(completed, markerFile);
      const stats = await fs.promises.stat(markerPath).catch(() => null);
      if (stats && (now - stats.mtimeMs > CLEANUP_AGE_MS)) {
        await fs.promises.rm(markerPath, { force: true }).catch(() => { });
      }
    }
  }
}, 60 * 60 * 1000);

const start = async () => {
  function isPortFree(port) {
    return new Promise(resolve => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => server.close(() => resolve(true)));
      server.listen(port, '0.0.0.0');
    });
  }

  let actualPort = PORT;
  while (!(await isPortFree(actualPort))) {
    console.warn(`Port ${actualPort} is busy, trying ${actualPort + 1}...`);
    actualPort++;
    if (actualPort > 3999) {
      console.error('No available port found between 3000 and 3999. Exiting.');
      process.exit(1);
    }
  }

  try {
    await fastify.listen({ port: actualPort, host: '0.0.0.0' });
    const networkIp = getNetworkIp();

    console.log('\nSERVER STARTED SUCCESSFULLY (Bun + Fastify)');
    console.log('=================================================');
    console.log(`Web interface: http://localhost:${actualPort}`);
    console.log(`LAN access URL: http://${networkIp}:${actualPort}`);
    console.log('=================================================\n');

    if (networkIp && networkIp !== 'localhost') {
      console.log('QR Code for LAN access:');
      displayQr(`http://${networkIp}:${actualPort}`, 'Access from mobile devices');
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
};

start();
