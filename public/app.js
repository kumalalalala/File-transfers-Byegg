const escapeHTML = (value) => String(value).replace(/[&<>'"]/g, token => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '\'': '&#39;',
  '"': '&quot;'
}[token]));

const IS_MOBILE_CLIENT = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const CHUNK_SIZE = IS_MOBILE_CLIENT ? 3 * 1024 * 1024 : 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = IS_MOBILE_CLIENT ? 60000 : 45000;
const FILE_CHUNK_CONCURRENCY = IS_MOBILE_CLIENT ? 2 : Math.min(4, Math.max(2, navigator.hardwareConcurrency || 4));
const FOLDER_CHUNK_CONCURRENCY = IS_MOBILE_CLIENT ? 3 : Math.min(8, Math.max(FILE_CHUNK_CONCURRENCY, navigator.hardwareConcurrency || 4));
const MULTI_FILE_CONCURRENCY = IS_MOBILE_CLIENT ? 1 : 2;
const PREPARE_CONCURRENCY = IS_MOBILE_CLIENT ? 2 : 4;
const FOLDER_MERGE_CONCURRENCY = IS_MOBILE_CLIENT ? 4 : 8;
const STATUS_BATCH_SIZE = IS_MOBILE_CLIENT ? 40 : 120;
const HASH_WORKER_POOL_SIZE = typeof Worker === 'undefined'
  ? 0
  : (IS_MOBILE_CLIENT ? 1 : Math.min(2, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 4))));
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];
const FOLDER_ICON_SVG = `
  <svg class="file-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H10l2 2h6.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"></path>
    <path d="M3 10h18"></path>
  </svg>
`;

const textEncoder = new TextEncoder();
let volatileDeviceId = null;
let hashWorkerPool = null;

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    return false;
  }

  return true;
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    return false;
  }

  return true;
}

const LAST_STORAGE_PATH_KEY = 'ft_last_storage_path';
const RECENT_STORAGE_PATHS_KEY = 'ft_recent_storage_paths';
const MAX_RECENT_STORAGE_PATHS = 5;

function normalizeStoragePathForCompare(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let cleaned = rawPath.trim();
  if (!cleaned) return '';
  if (/^[a-zA-Z]:[\\/]*$/.test(cleaned)) {
    return `${cleaned[0].toLowerCase()}:\\`;
  }
  if (/^\/+$/.test(cleaned)) {
    return '/';
  }
  const isUnc = /^\\\\[^\\]/.test(cleaned);
  cleaned = cleaned.replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.includes('\\')) {
    const body = isUnc ? cleaned.slice(2) : cleaned;
    const collapsed = body.replace(/[\\/]+/g, '\\').toLowerCase();
    return isUnc ? `\\\\${collapsed}` : collapsed;
  }
  return cleaned.replace(/\/+/g, '/');
}

function deduplicateStoragePaths(candidates, maxCount = MAX_RECENT_STORAGE_PATHS) {
  const result = [];
  const seen = new Set();
  if (!Array.isArray(candidates)) return result;

  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = normalizeStoragePathForCompare(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= maxCount) break;
  }
  return result;
}

function loadLocalRecentStoragePaths() {
  const rawList = safeStorageGet(RECENT_STORAGE_PATHS_KEY);
  let parsedList = [];
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        parsedList = parsed;
      }
    } catch {
      parsedList = [];
    }
  }
  const lastPath = safeStorageGet(LAST_STORAGE_PATH_KEY);
  const combined = typeof lastPath === 'string' && lastPath.trim()
    ? [lastPath.trim(), ...parsedList]
    : parsedList;
  return deduplicateStoragePaths(combined, MAX_RECENT_STORAGE_PATHS);
}

function persistRecentStoragePaths(candidates) {
  const deduped = deduplicateStoragePaths(candidates, MAX_RECENT_STORAGE_PATHS);
  if (deduped.length > 0) {
    safeStorageSet(LAST_STORAGE_PATH_KEY, deduped[0]);
    safeStorageSet(RECENT_STORAGE_PATHS_KEY, JSON.stringify(deduped));
  } else {
    safeStorageRemove(LAST_STORAGE_PATH_KEY);
    safeStorageRemove(RECENT_STORAGE_PATHS_KEY);
  }
  return deduped;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    let timer = null;

    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

function rotr(value, shift) {
  return (value >>> shift) | (value << (32 - shift));
}

function toUint8Array(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  return new Uint8Array(bufferLike);
}

function sha256Fallback(bufferLike) {
  const bytes = toUint8Array(bufferLike);
  const bitLength = bytes.length * 8;
  const schedule = new Uint32Array(64);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

  function processBlock(view, offset) {
    for (let index = 0; index < 16; index++) {
      schedule[index] = view.getUint32(offset + (index * 4));
    }
    for (let index = 16; index < 64; index++) {
      const s0 = rotr(schedule[index - 15], 7) ^ rotr(schedule[index - 15], 18) ^ (schedule[index - 15] >>> 3);
      const s1 = rotr(schedule[index - 2], 17) ^ rotr(schedule[index - 2], 19) ^ (schedule[index - 2] >>> 10);
      schedule[index] = (schedule[index - 16] + s0 + schedule[index - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let index = 0; index < 64; index++) {
      const sum1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + ch + SHA256_K[index] + schedule[index]) >>> 0;
      const sum0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const fullBlocks = Math.floor(bytes.length / 64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);

  for (let offset = 0; offset < fullBlocks * 64; offset += 64) {
    processBlock(view, offset);
  }

  const remLength = bytes.length - fullBlocks * 64;
  const remBlock = new Uint8Array(128);
  for (let i = 0; i < remLength; i++) remBlock[i] = bytes[fullBlocks * 64 + i];
  remBlock[remLength] = 0x80;

  const paddedRemLength = Math.ceil((remLength + 9) / 64) * 64;
  const remView = new DataView(remBlock.buffer);
  remView.setUint32(paddedRemLength - 8, Math.floor(bitLength / 0x100000000));
  remView.setUint32(paddedRemLength - 4, bitLength >>> 0);

  for (let offset = 0; offset < paddedRemLength; offset += 64) {
    processBlock(remView, offset);
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0'))
    .join('');
}

async function sha256Hex(bufferLike) {
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bufferLike);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  return sha256Fallback(bufferLike);
}

async function hashArrayBuffer(bufferLike) {
  return sha256Hex(bufferLike);
}

async function sha256Text(value) {
  return sha256Hex(textEncoder.encode(value));
}

function createHashWorkerPool() {
  if (HASH_WORKER_POOL_SIZE < 1) {
    return null;
  }

  const workers = Array.from({ length: HASH_WORKER_POOL_SIZE }, () => {
    const worker = new Worker('/hash-worker.js');
    const pending = new Map();

    worker.addEventListener('message', event => {
      const { id, hash, error } = event.data || {};
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      if (error) {
        task.reject(new Error(error));
        return;
      }
      task.resolve(hash);
    });

    worker.addEventListener('error', event => {
      const failure = new Error(event.message || 'Hash worker failed');
      pending.forEach(task => task.reject(failure));
      pending.clear();
    });

    return {
      worker,
      pending
    };
  });

  let nextWorkerIndex = 0;
  let nextTaskId = 0;

  return {
    async hashBuffer(buffer) {
      const slot = workers[nextWorkerIndex];
      nextWorkerIndex = (nextWorkerIndex + 1) % workers.length;
      const taskId = ++nextTaskId;

      return new Promise((resolve, reject) => {
        slot.pending.set(taskId, { resolve, reject });
        slot.worker.postMessage({ id: taskId, buffer }, [buffer]);
      });
    },
    destroy() {
      workers.forEach(slot => {
        slot.pending.forEach(task => task.reject(new Error('Hash worker stopped')));
        slot.pending.clear();
        slot.worker.terminate();
      });
    }
  };
}

async function hashChunkBlob(chunkBlob) {
  if (HASH_WORKER_POOL_SIZE < 1) {
    return sha256Hex(await chunkBlob.arrayBuffer());
  }

  if (!hashWorkerPool) {
    hashWorkerPool = createHashWorkerPool();
  }

  const buffer = await chunkBlob.arrayBuffer();

  if (!hashWorkerPool) {
    return sha256Hex(buffer);
  }

  try {
    return await hashWorkerPool.hashBuffer(buffer);
  } catch {
    hashWorkerPool?.destroy();
    hashWorkerPool = null;
    return sha256Hex(await chunkBlob.arrayBuffer());
  }
}

async function deriveUp2kFileHash(chunkHashes, fileSize) {
  if (!fileSize || fileSize === 0 || !Array.isArray(chunkHashes) || chunkHashes.length === 0) {
    return 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  }
  if (chunkHashes.length === 1) {
    return String(chunkHashes[0]).toLowerCase();
  }
  const encoded = new TextEncoder().encode(chunkHashes.join(':'));
  return (await hashArrayBuffer(encoded.buffer)).toLowerCase();
}

async function computeFileUp2kHashes(file, signal = null, onProgress = null) {
  if (signal && signal.aborted) {
    throw new DOMException('Upload cancelled', 'AbortError');
  }

  if (!file || file.size === 0) {
    return {
      fileHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      chunkHashes: []
    };
  }

  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
  const chunkHashes = new Array(totalChunks);
  const chunkIndices = Array.from({ length: totalChunks }, (_, i) => i);
  const concurrency = Math.max(1, HASH_WORKER_POOL_SIZE);
  let completedCount = 0;

  await runPool(chunkIndices, concurrency, async chunkIndex => {
    if (signal && signal.aborted) {
      throw new DOMException('Upload cancelled', 'AbortError');
    }

    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    const chunkBlob = file.slice(start, end);
    const chunkHash = (await hashChunkBlob(chunkBlob)).toLowerCase();

    if (signal && signal.aborted) {
      throw new DOMException('Upload cancelled', 'AbortError');
    }

    chunkHashes[chunkIndex] = chunkHash;
    completedCount++;

    if (typeof onProgress === 'function') {
      onProgress(completedCount, totalChunks);
    }
  });

  const fileHash = await deriveUp2kFileHash(chunkHashes, file.size);

  if (signal && signal.aborted) {
    throw new DOMException('Upload cancelled', 'AbortError');
  }

  return { fileHash, chunkHashes };
}

function buildUploadConfig(file) {
  return {
    totalChunks: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
    totalSize: file.size,
    chunkSize: CHUNK_SIZE
  };
}

function getDeviceId() {
  if (volatileDeviceId) {
    return volatileDeviceId;
  }

  let deviceId = safeStorageGet('deviceId');
  if (!deviceId) {
    if (globalThis.crypto?.randomUUID) {
      deviceId = crypto.randomUUID();
    } else if (globalThis.crypto?.getRandomValues) {
      const randomBytes = crypto.getRandomValues(new Uint8Array(16));
      deviceId = Array.from(randomBytes, byte => byte.toString(16).padStart(2, '0')).join('');
    } else {
      deviceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }
    safeStorageSet('deviceId', deviceId);
  }

  volatileDeviceId = deviceId;
  return deviceId;
}

async function createUploadId(file, relativePath) {
  return sha256Text([getDeviceId(), relativePath, file.size, file.lastModified].join('\0'));
}

async function createFolderSessionId(entries, rootName) {
  const manifest = entries
    .map(entry => `${entry.relativePath}\0${entry.file.size}\0${entry.file.lastModified}`)
    .sort()
    .join('\u0001');
  return sha256Text(`${getDeviceId()}\0${rootName}\0${manifest}`);
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : await response.text().catch(() => '');

  if (!response.ok) {
    const message = typeof payload === 'string'
      ? payload
      : payload?.error || `Request failed with status ${response.status}`;
    throw new Error(message || `Request failed with status ${response.status}`);
  }

  return payload;
}

function waitUntilOnline(signal) {
  if (navigator.onLine) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => {
      window.removeEventListener('online', onOnline);
      signal?.removeEventListener('abort', onAbort);
    };

    window.addEventListener('online', onOnline, { once: true });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function withTimeout(parentSignal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);

  const abortParent = () => controller.abort(new DOMException('Aborted', 'AbortError'));
  if (parentSignal) {
    if (parentSignal.aborted) {
      abortParent();
    } else {
      parentSignal.addEventListener('abort', abortParent, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeoutId);
      parentSignal?.removeEventListener('abort', abortParent);
    }
  };
}

async function runPool(items, concurrency, worker) {
  let nextIndex = 0;
  const runnerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: runnerCount }, async () => {
    while (true) {
      const currentIndex = nextIndex++;
      if (currentIndex >= items.length) return;
      await worker(items[currentIndex], currentIndex);
    }
  });
  await Promise.all(runners);
}

const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_RENDERED_FOLDER_ITEMS = 200;
const TEXT_PREVIEW_EXTENSIONS = new Set([
  '.txt', '.json', '.md', '.log', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.rs', '.go', '.c', '.cpp', '.h', '.hpp',
  '.java', '.cs', '.php', '.rb', '.lua', '.sql',
  '.sh', '.bash', '.bat', '.cmd', '.ps1',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg',
  '.env', '.xml', '.html', '.htm', '.css', '.scss',
  '.gitignore'
]);
const TEXT_PREVIEW_BASENAMES = new Set([
  'dockerfile', 'makefile', 'license', 'readme', '.gitignore', '.env'
]);
const NON_TEXT_EXTENSION_REGEX = /\.(mp4|webm|ogg|mp3|wav|flac|aac|m4a|jpg|jpeg|png|gif|webp|bmp|ico|avif|zip|rar|7z|tar|gz|bz2|xz|zst|exe|msi|dll|so|dylib|bin|apk|deb|rpm|pdf|doc|docx|xls|xlsx|ppt|pptx|iso|dmg|img|wasm|pyc|class|o|obj|sqlite|sqlite3|db|woff|woff2|ttf|otf|eot)$/i;

function isTextPreviewable(fileName) {
  if (typeof fileName !== 'string') return false;
  const base = fileName.trim().split(/[\\/]/).pop().toLowerCase();
  if (!base) return false;
  if (TEXT_PREVIEW_BASENAMES.has(base)) return true;
  const dotIndex = base.lastIndexOf('.');
  if (dotIndex >= 0) {
    const ext = base.slice(dotIndex);
    if (TEXT_PREVIEW_EXTENSIONS.has(ext)) return true;
  }
  if (
    /^(dockerfile|makefile|license|readme|\.gitignore|\.env)([._-].+)$/i.test(base) &&
    !NON_TEXT_EXTENSION_REGEX.test(base)
  ) {
    return true;
  }
  return false;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, index)).toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

function trimIncompleteUtf8Tail(bytes) {
  const len = bytes.byteLength;
  if (len === 0) return bytes;
  let i = len - 1;
  while (i >= 0 && i >= len - 4 && (bytes[i] & 0xc0) === 0x80) {
    i--;
  }
  if (i < 0 || i < len - 4) {
    return bytes;
  }
  const lead = bytes[i];
  let expectedLength = 1;
  if ((lead & 0x80) === 0x00) expectedLength = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLength = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLength = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLength = 4;
  else return bytes.subarray(0, i);

  const actualLength = len - i;
  if (actualLength < expectedLength) {
    return bytes.subarray(0, i);
  }
  return bytes;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to hidden textarea copy for non-secure LAN HTTP contexts
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  if (typeof textarea.setSelectionRange === 'function') {
    textarea.setSelectionRange(0, textarea.value.length);
  }
  let copied = false;
  try {
    if (typeof document.execCommand === 'function') {
      const result = document.execCommand('copy');
      copied = result !== false;
    }
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    } else if (typeof textarea.remove === 'function') {
      textarea.remove();
    }
  }
  return copied;
}

document.addEventListener('DOMContentLoaded', () => {
  const adminWarning = document.getElementById('adminWarning');
  const hostDirSetupCard = document.getElementById('hostDirSetupCard');
  const mainContent = document.getElementById('mainContent');
  const notConfigured = document.getElementById('notConfigured');
  const fileTransfer = document.getElementById('fileTransfer');
  const adminShutdownGroup = document.getElementById('adminShutdownGroup');
  const stopKeepFilesBtn = document.getElementById('stopKeepFilesBtn');
  const shutdownBtn = document.getElementById('shutdownBtn');
  const hostDirectoryInput = document.getElementById('hostDirectoryInput');
  const setStorageBtn = document.getElementById('setStorageBtn');
  const recentStoragePathsContainer = document.getElementById('recentStoragePathsContainer');
  const recentStoragePathsList = document.getElementById('recentStoragePathsList');
  const uploadArea = document.getElementById('uploadArea');
  const fileInput = document.getElementById('fileInput');
  const folderInput = document.getElementById('folderInput');
  const filesContainer = document.getElementById('filesContainer');
  const fileCount = document.getElementById('fileCount');
  const uploadList = document.getElementById('uploadList');
  const globalMessage = document.getElementById('globalMessage');
  const modal = document.getElementById('preview-modal');
  const modalContent = document.getElementById('preview-content');
  let storageConfigured = false;
  const isLocalHostFallback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname) || window.location.hostname === '';
  let isAdminClient = isLocalHostFallback;
  let recentStoragePaths = loadLocalRecentStoragePaths();
  let hostInputEditedByUser = false;
  let lastAutoFilledPath = '';
  let lastClientSavedPath = null;
  const removedRecentStoragePathKeys = new Set();
  const activeUploadIds = new Set();
  const knownUploadedFileSizes = new Set();
  let filesList = [];
  let renderQueued = false;
  let activePreviewRequestId = 0;

  function syncActiveRecentPathChip() {
    if (!recentStoragePathsList) return;
    const currentKey = normalizeStoragePathForCompare(hostDirectoryInput ? hostDirectoryInput.value : '');
    const chips = recentStoragePathsList.querySelectorAll('.recent-path-chip');
    chips.forEach(chip => {
      const chipPath = chip.getAttribute('data-path') || '';
      const isMatch = Boolean(currentKey && normalizeStoragePathForCompare(chipPath) === currentKey);
      chip.classList.toggle('active', isMatch);
    });
  }

  function renderRecentStoragePaths() {
    if (!recentStoragePathsContainer || !recentStoragePathsList) return;
    if (!isAdminClient || storageConfigured || !Array.isArray(recentStoragePaths) || recentStoragePaths.length === 0) {
      recentStoragePathsContainer.style.display = 'none';
      recentStoragePathsList.innerHTML = '';
      return;
    }

    recentStoragePathsContainer.style.display = 'flex';
    recentStoragePathsList.innerHTML = '';
    const currentKey = normalizeStoragePathForCompare(hostDirectoryInput ? hostDirectoryInput.value : '');

    recentStoragePaths.forEach(pathValue => {
      const chip = document.createElement('div');
      chip.className = 'recent-path-chip';
      chip.setAttribute('data-path', pathValue);
      if (currentKey && normalizeStoragePathForCompare(pathValue) === currentKey) {
        chip.classList.add('active');
      }

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'recent-path-select';
      selectBtn.textContent = pathValue;
      selectBtn.title = pathValue;
      selectBtn.setAttribute('data-path', pathValue);
      selectBtn.addEventListener('click', () => {
        if (hostDirectoryInput) {
          hostDirectoryInput.value = pathValue;
          hostInputEditedByUser = true;
          syncActiveRecentPathChip();
          hostDirectoryInput.focus();
        }
        const storageErrorEl = document.getElementById('storageError');
        if (storageErrorEl) {
          storageErrorEl.style.display = 'none';
        }
        if (globalMessage && globalMessage.classList.contains('message-error')) {
          globalMessage.style.display = 'none';
        }
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'recent-path-remove';
      removeBtn.textContent = '×';
      removeBtn.title = 'Remove from recent folders';
      removeBtn.setAttribute('aria-label', `Remove ${pathValue} from recent folders`);
      removeBtn.setAttribute('data-path', pathValue);
      removeBtn.addEventListener('click', event => {
        event.stopPropagation();
        event.preventDefault();
        const removeKey = normalizeStoragePathForCompare(pathValue);
        if (removeKey) {
          removedRecentStoragePathKeys.add(removeKey);
          if (lastClientSavedPath && normalizeStoragePathForCompare(lastClientSavedPath) === removeKey) {
            lastClientSavedPath = null;
          }
        }
        const remaining = recentStoragePaths.filter(item => normalizeStoragePathForCompare(item) !== removeKey);
        recentStoragePaths = persistRecentStoragePaths(remaining);
        try {
          Promise.resolve(
            fetch('/api/recent-storage/remove', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: pathValue })
            })
          ).catch(() => {});
        } catch {
          // Ignore network/mock errors when syncing recent path removal
        }

        if (hostDirectoryInput && normalizeStoragePathForCompare(hostDirectoryInput.value) === removeKey) {
          const fallbackPath = recentStoragePaths[0] || '';
          hostDirectoryInput.value = fallbackPath;
          lastAutoFilledPath = fallbackPath;
        }
        renderRecentStoragePaths();
      });

      chip.appendChild(selectBtn);
      chip.appendChild(removeBtn);
      recentStoragePathsList.appendChild(chip);
    });
  }

  function syncKnownUploadedFileSizes() {
    knownUploadedFileSizes.clear();
    if (!Array.isArray(filesList)) return;
    for (const item of filesList) {
      if (item && !item.isDirectory && item.type !== 'folder' && Number.isFinite(Number(item.size))) {
        knownUploadedFileSizes.add(Number(item.size));
      }
    }
  }

  function showMessage(message, type = 'success') {
    globalMessage.textContent = message;
    globalMessage.className = `message message-${type}`;
    globalMessage.style.display = 'block';
    clearTimeout(showMessage.timer);
    showMessage.timer = setTimeout(() => {
      globalMessage.style.display = 'none';
    }, 5000);
  }

  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderFiles();
    });
  }

  function upsertFile(file) {
    const index = filesList.findIndex(item => item.id === file.id);
    if (index >= 0) {
      filesList[index] = file;
    } else {
      filesList.unshift(file);
    }
    if (file && !file.isDirectory && file.type !== 'folder' && Number.isFinite(Number(file.size))) {
      knownUploadedFileSizes.add(Number(file.size));
    }
  }

  function isMedia(name) {
    return /\.(mp4|webm|ogg|mp3|wav|jpg|jpeg|png|gif|webp)$/i.test(name);
  }

  function formatSize(bytes) {
    return formatBytes(bytes);
  }

  function renderHeaderTitle(title, iconMarkup = '') {
    return `
      <div class="file-header-content">
        ${iconMarkup || ''}
        <span class="file-header-label">${escapeHTML(title)}</span>
      </div>
    `;
  }

  function updateUI() {
    const isLocalHost = isAdminClient;

    if (!storageConfigured) {
      if (adminShutdownGroup) adminShutdownGroup.style.display = 'none';
      if (stopKeepFilesBtn) stopKeepFilesBtn.style.display = 'none';
      if (shutdownBtn) shutdownBtn.style.display = 'none';
      if (isLocalHost) {
        hostDirSetupCard.style.display = 'block';
        adminWarning.style.display = 'block';
        mainContent.style.display = 'none';
        if (hostDirectoryInput && !hostInputEditedByUser && !hostDirectoryInput.value.trim() && recentStoragePaths.length > 0) {
          hostDirectoryInput.value = recentStoragePaths[0];
          lastAutoFilledPath = recentStoragePaths[0];
        }
      } else {
        hostDirSetupCard.style.display = 'none';
        adminWarning.style.display = 'none';
        mainContent.style.display = 'block';
        notConfigured.style.display = 'block';
        fileTransfer.style.display = 'none';
      }
      renderRecentStoragePaths();
      return;
    }

    hostDirSetupCard.style.display = 'none';
    adminWarning.style.display = 'none';
    renderRecentStoragePaths();
    mainContent.style.display = 'block';
    notConfigured.style.display = 'none';
    fileTransfer.style.display = 'block';
    if (adminShutdownGroup) adminShutdownGroup.style.display = isLocalHost ? 'flex' : 'none';
    if (stopKeepFilesBtn) stopKeepFilesBtn.style.display = isLocalHost ? 'block' : 'none';
    if (shutdownBtn) shutdownBtn.style.display = isLocalHost ? 'block' : 'none';
    queueRender();
  }

  async function fetchStatus() {
    try {
      const data = await fetchJson('/api/status');
      storageConfigured = Boolean(data.storageConfigured ?? data.isConfigured);
      if (typeof data.isAdmin === 'boolean') {
        isAdminClient = isLocalHostFallback && Boolean(data.isAdmin);
      } else {
        isAdminClient = isLocalHostFallback;
      }
      if (isAdminClient) {
        const serverPaths = [];
        if (lastClientSavedPath) {
          serverPaths.push(lastClientSavedPath);
        }
        if (typeof data.storagePath === 'string' && data.storagePath.trim()) {
          serverPaths.push(data.storagePath.trim());
        }
        if (typeof data.lastStoragePath === 'string' && data.lastStoragePath.trim()) {
          serverPaths.push(data.lastStoragePath.trim());
        }
        if (Array.isArray(data.recentStoragePaths)) {
          for (const item of data.recentStoragePaths) {
            if (typeof item === 'string' && item.trim()) {
              serverPaths.push(item.trim());
            }
          }
        }
        const filteredServerPaths = serverPaths.filter(item => {
          const key = normalizeStoragePathForCompare(item);
          return key && !removedRecentStoragePathKeys.has(key);
        });
        const localPaths = loadLocalRecentStoragePaths().filter(item => {
          const key = normalizeStoragePathForCompare(item);
          return key && !removedRecentStoragePathKeys.has(key);
        });
        recentStoragePaths = persistRecentStoragePaths([...filteredServerPaths, ...localPaths]);
        const currentInputVal = hostDirectoryInput ? hostDirectoryInput.value.trim() : '';
        if (
          !storageConfigured &&
          hostDirectoryInput &&
          !hostInputEditedByUser &&
          (!currentInputVal || hostDirectoryInput.value === lastAutoFilledPath)
        ) {
          const serverLast = (typeof data.lastStoragePath === 'string' && data.lastStoragePath.trim() && !removedRecentStoragePathKeys.has(normalizeStoragePathForCompare(data.lastStoragePath)))
            ? data.lastStoragePath.trim()
            : '';
          const preferredPath = serverLast || (recentStoragePaths[0] || '');
          if (preferredPath) {
            hostDirectoryInput.value = preferredPath;
            lastAutoFilledPath = preferredPath;
          }
        }
      }
      filesList = Array.isArray(data.files) ? data.files : [];
      syncKnownUploadedFileSizes();
    } catch (error) {
      console.error(error);
      showMessage(error.message || 'Unable to fetch status', 'error');
    } finally {
      updateUI();
    }
  }

  function createBackToFolderButton(onBackToFolder) {
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn-sm back-to-folder-btn';
    backBtn.textContent = '← Back to Folder';
    backBtn.addEventListener('click', () => {
      onBackToFolder();
    });
    return backBtn;
  }

  function createMediaTopBar(title, onBackToFolder) {
    const topBar = document.createElement('div');
    topBar.className = 'text-preview-toolbar preview-media-topbar';
    topBar.appendChild(createBackToFolderButton(onBackToFolder));
    const titleEl = document.createElement('span');
    titleEl.className = 'text-preview-title';
    titleEl.textContent = title;
    topBar.appendChild(titleEl);
    return topBar;
  }

  async function showPreviewModal(id, name, knownSize, options = {}) {
    const requestId = ++activePreviewRequestId;
    modal.style.display = 'flex';
    modalContent.innerHTML = '';
    const url = options?.customPreviewUrl || `/files/${encodeURIComponent(id)}?preview=true`;
    const hasBackCallback = typeof options?.onBackToFolder === 'function';

    if (/\.(mp4|webm|ogg)$/i.test(name)) {
      modalContent.innerHTML = `<video controls autoplay style="max-width:100%; max-height:90vh; border-radius:8px;"><source src="${escapeHTML(url)}"></video>`;
      if (hasBackCallback) {
        modalContent.prepend(createMediaTopBar(name, options.onBackToFolder));
      }
      return;
    } else if (/\.(jpg|jpeg|png|gif|webp)$/i.test(name)) {
      modalContent.innerHTML = `<img src="${escapeHTML(url)}" style="max-width:100%; max-height:90vh; object-fit:contain; border-radius:8px;">`;
      if (hasBackCallback) {
        modalContent.prepend(createMediaTopBar(name, options.onBackToFolder));
      }
      return;
    } else if (/\.(mp3|wav)$/i.test(name)) {
      modalContent.innerHTML = `<audio controls autoplay><source src="${escapeHTML(url)}"></audio>`;
      if (hasBackCallback) {
        modalContent.prepend(createMediaTopBar(name, options.onBackToFolder));
      }
      return;
    } else if (!isTextPreviewable(name)) {
      if (hasBackCallback) {
        modalContent.appendChild(createMediaTopBar(name, options.onBackToFolder));
      }
      return;
    }

    try {
      const res = await fetch(url, {
        headers: { Range: 'bytes=0-262143' },
        cache: 'no-store'
      });
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }
      if (!res.ok && res.status !== 206) {
        throw new Error(`Preview request failed (${res.status})`);
      }

      const contentRange = res.headers?.get?.('Content-Range') ||
        res.headers?.get?.('content-range') ||
        res.headers?.['Content-Range'] ||
        res.headers?.['content-range'] ||
        '';
      const rangeMatch = /\/(\d+)\s*$/.exec(contentRange);
      const parsedTotal = rangeMatch ? Number(rangeMatch[1]) : NaN;
      const buffer = await res.arrayBuffer();
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }

      const rawBytes = new Uint8Array(buffer);
      const bytes = rawBytes.byteLength > MAX_TEXT_PREVIEW_BYTES
        ? rawBytes.subarray(0, MAX_TEXT_PREVIEW_BYTES)
        : rawBytes;
      const fallbackSize = Number.isFinite(Number(knownSize)) && Number(knownSize) > 0
        ? Number(knownSize)
        : rawBytes.byteLength;
      const totalSize = Number.isFinite(parsedTotal) && parsedTotal >= 0
        ? parsedTotal
        : Math.max(fallbackSize, rawBytes.byteLength);

      let hasNullByte = false;
      for (let i = 0; i < bytes.byteLength; i++) {
        if (bytes[i] === 0) {
          hasNullByte = true;
          break;
        }
      }

      modalContent.innerHTML = '';

      if (hasNullByte) {
        if (hasBackCallback) {
          modalContent.appendChild(createMediaTopBar(name, options.onBackToFolder));
        }
        const binaryWarning = document.createElement('div');
        binaryWarning.className = 'preview-binary-warning';
        binaryWarning.textContent = 'Binary file detected — cannot preview as raw text';
        modalContent.appendChild(binaryWarning);
        return;
      }

      const isTruncated = totalSize > MAX_TEXT_PREVIEW_BYTES ||
        (bytes.byteLength >= MAX_TEXT_PREVIEW_BYTES && totalSize > bytes.byteLength) ||
        totalSize > bytes.byteLength;
      const safeBytes = (isTruncated || bytes.byteLength >= MAX_TEXT_PREVIEW_BYTES)
        ? trimIncompleteUtf8Tail(bytes)
        : bytes;
      let decodedText = new TextDecoder('utf-8', { fatal: false }).decode(safeBytes);
      decodedText = decodedText.replace(/\uFFFD+$/, '');

      const container = document.createElement('div');
      container.className = 'text-preview-container';

      const toolbar = document.createElement('div');
      toolbar.className = 'text-preview-toolbar';

      if (hasBackCallback) {
        toolbar.appendChild(createBackToFolderButton(options.onBackToFolder));
      }

      const titleEl = document.createElement('span');
      titleEl.className = 'text-preview-title';
      titleEl.textContent = name;
      toolbar.appendChild(titleEl);

      const actionsEl = document.createElement('div');
      actionsEl.className = 'text-preview-actions';

      const preEl = document.createElement('pre');
      preEl.className = 'text-preview-pre';
      const codeEl = document.createElement('code');
      codeEl.className = 'text-preview-code';
      codeEl.textContent = decodedText;
      preEl.appendChild(codeEl);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-sm copy-preview-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          const copied = await copyTextToClipboard(codeEl.textContent);
          if (!copied) {
            throw new Error('Copy command failed');
          }
          copyBtn.textContent = 'Copied!';
          showMessage('Copied to clipboard!');
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 2000);
        } catch {
          showMessage('Failed to copy to clipboard', 'error');
        }
      });
      actionsEl.appendChild(copyBtn);

      if (/\.json$/i.test(name)) {
        const formatJsonBtn = document.createElement('button');
        formatJsonBtn.type = 'button';
        formatJsonBtn.className = 'btn-sm format-json-btn';
        formatJsonBtn.textContent = 'Format JSON';
        formatJsonBtn.addEventListener('click', () => {
          try {
            const formatted = JSON.stringify(JSON.parse(codeEl.textContent), null, 2);
            codeEl.textContent = formatted;
            showMessage('JSON formatted.');
          } catch (err) {
            showMessage('Invalid JSON syntax: ' + err.message, 'error');
          }
        });
        actionsEl.appendChild(formatJsonBtn);
      }

      toolbar.appendChild(actionsEl);
      container.appendChild(toolbar);

      if (totalSize > MAX_TEXT_PREVIEW_BYTES || (bytes.byteLength >= MAX_TEXT_PREVIEW_BYTES && totalSize > bytes.byteLength)) {
        const bannerEl = document.createElement('div');
        bannerEl.className = 'preview-truncation-banner';
        bannerEl.textContent = `Showing first 256 KB of ${formatBytes(totalSize)} — Download to view full file`;
        container.appendChild(bannerEl);
      }

      container.appendChild(preEl);
      modalContent.appendChild(container);
    } catch (error) {
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }
      modalContent.innerHTML = '';
      if (hasBackCallback) {
        modalContent.appendChild(createMediaTopBar(name, options.onBackToFolder));
      }
      const errBox = document.createElement('div');
      errBox.className = 'preview-binary-warning';
      errBox.textContent = error.message || 'Unable to preview file';
      modalContent.appendChild(errBox);
      showMessage(error.message || 'Unable to preview file', 'error');
    }
  }

  async function showFolderBrowseModal(folderId, folderName, initialFilter = '', cachedTreeData = null) {
    const resolvedFolderName = folderName || cachedTreeData?.name || 'folder';

    function renderFolderBrowser(data, filterText = '') {
      ++activePreviewRequestId;
      modal.style.display = 'flex';
      modalContent.innerHTML = '';

      const items = Array.isArray(data?.items) ? data.items : [];
      const displayTitle = folderName || data?.name || resolvedFolderName;

      const container = document.createElement('div');
      container.className = 'folder-browser-container';

      const header = document.createElement('div');
      header.className = 'folder-browser-header';

      const titleEl = document.createElement('span');
      titleEl.className = 'folder-browser-title';
      titleEl.textContent = `📁 ${displayTitle}`;

      const badgeEl = document.createElement('span');
      badgeEl.className = 'folder-browser-badge';
      badgeEl.textContent = `${items.length} file${items.length === 1 ? '' : 's'}${data?.truncated ? ' (capped at 2,000)' : ''}`;

      const downloadZipBtn = document.createElement('button');
      downloadZipBtn.type = 'button';
      downloadZipBtn.className = 'btn-sm download-btn folder-download-zip-btn';
      downloadZipBtn.textContent = 'Download ZIP';
      downloadZipBtn.title = 'Download Folder ZIP';
      downloadZipBtn.addEventListener('click', async () => {
        if (downloadZipBtn.disabled) return;
        const originalText = downloadZipBtn.textContent;
        downloadZipBtn.disabled = true;
        downloadZipBtn.textContent = 'Preparing...';

        try {
          const prepareUrl = `/api/extract/${encodeURIComponent(folderId)}?prepare=1`;
          const res = await fetch(prepareUrl, { cache: 'no-store' });
          if (!res.ok) {
            const errData = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : {};
            throw new Error(errData?.error || `Failed to prepare folder download (${res.status})`);
          }

          const prepData = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : {};
          const zipName = prepData?.fileName || `${displayTitle}.zip`;
          triggerBackgroundDownload('/api/extract/' + encodeURIComponent(folderId) + '?stream=1', zipName);
        } catch (err) {
          console.error(err);
          showMessage(err.message || 'Failed to prepare folder download.', 'error');
        } finally {
          downloadZipBtn.disabled = false;
          downloadZipBtn.textContent = originalText;
        }
      });

      header.appendChild(titleEl);
      header.appendChild(badgeEl);
      header.appendChild(downloadZipBtn);
      container.appendChild(header);

      if (data?.truncated) {
        const bannerEl = document.createElement('div');
        bannerEl.className = 'preview-truncation-banner';
        bannerEl.textContent = 'Folder has more than 2,000 files — showing first 2,000 items. Download ZIP for full folder.';
        container.appendChild(bannerEl);
      }

      const searchWrap = document.createElement('div');
      searchWrap.className = 'folder-browser-search-wrap';

      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'folder-search-input';
      searchInput.placeholder = 'Filter files by name or path...';
      searchInput.autocomplete = 'off';
      searchInput.value = filterText || '';

      searchWrap.appendChild(searchInput);
      container.appendChild(searchWrap);

      const listEl = document.createElement('div');
      listEl.className = 'folder-tree-list';
      container.appendChild(listEl);

      function renderRows(query) {
        listEl.innerHTML = '';
        const normalizedQuery = String(query || '').trim().toLowerCase();
        const filtered = normalizedQuery
          ? items.filter(item => String(item.path || item.name || '').toLowerCase().includes(normalizedQuery))
          : items;

        if (filtered.length === 0) {
          const emptyEl = document.createElement('div');
          emptyEl.className = 'folder-tree-empty';
          emptyEl.textContent = 'No matching files found.';
          listEl.appendChild(emptyEl);
          return;
        }

        const fragment = document.createDocumentFragment();
        const renderCount = Math.min(filtered.length, MAX_RENDERED_FOLDER_ITEMS);

        for (let i = 0; i < renderCount; i++) {
          const item = filtered[i];
          const itemPath = String(item.path || item.name || '');
          const itemName = String(item.name || itemPath.split('/').pop() || '');

          const row = document.createElement('div');
          row.className = 'folder-tree-row';

          const info = document.createElement('div');
          info.className = 'folder-tree-info';

          const pathEl = document.createElement('span');
          pathEl.className = 'folder-tree-path';
          pathEl.textContent = itemPath;
          pathEl.title = itemPath;

          const sizeEl = document.createElement('span');
          sizeEl.className = 'folder-tree-size';
          sizeEl.textContent = formatBytes(Number(item.size) || 0);

          info.appendChild(pathEl);
          info.appendChild(sizeEl);

          const actions = document.createElement('div');
          actions.className = 'folder-tree-actions';

          const isSubfilePreviewable = /\.(mp4|webm|ogg|mp3|wav|jpg|jpeg|png|gif|webp)$/i.test(itemName) || isTextPreviewable(itemName);
          if (isSubfilePreviewable) {
            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'preview-btn btn-sm folder-item-view-btn';
            viewBtn.textContent = 'View';
            viewBtn.addEventListener('click', () => {
              const activeQuery = searchInput.value;
              const subfilePreviewUrl = `/api/folders/${encodeURIComponent(folderId)}/file?path=${encodeURIComponent(itemPath)}&preview=true`;
              showPreviewModal(folderId, itemName, item.size, {
                customPreviewUrl: subfilePreviewUrl,
                onBackToFolder: () => {
                  renderFolderBrowser(data, activeQuery);
                }
              });
            });
            actions.appendChild(viewBtn);
          }

          const downloadBtn = document.createElement('button');
          downloadBtn.type = 'button';
          downloadBtn.className = 'download-btn btn-sm folder-item-download-btn';
          downloadBtn.textContent = 'Download';
          downloadBtn.addEventListener('click', () => {
            triggerBackgroundDownload(
              '/api/folders/' + encodeURIComponent(folderId) + '/file?path=' + encodeURIComponent(itemPath) + '&preview=false',
              itemName
            );
          });
          actions.appendChild(downloadBtn);

          row.appendChild(info);
          row.appendChild(actions);
          fragment.appendChild(row);
        }

        if (filtered.length > MAX_RENDERED_FOLDER_ITEMS) {
          const capNotice = document.createElement('div');
          capNotice.className = 'folder-tree-cap-notice';
          capNotice.textContent = `Showing first 200 of ${filtered.length} matching files — refine filter to see specific files.`;
          fragment.appendChild(capNotice);
        }

        listEl.appendChild(fragment);
      }

      const onFilterInput = () => {
        renderRows(searchInput.value);
      };
      searchInput.addEventListener('input', onFilterInput);
      searchInput.addEventListener('search', onFilterInput);

      renderRows(filterText);
      modalContent.appendChild(container);
    }

    if (cachedTreeData && typeof cachedTreeData === 'object') {
      renderFolderBrowser(cachedTreeData, initialFilter);
      return;
    }

    const requestId = ++activePreviewRequestId;
    modal.style.display = 'flex';
    modalContent.innerHTML = '';
    const loadingEl = document.createElement('div');
    loadingEl.className = 'folder-browser-loading';
    loadingEl.textContent = 'Loading folder contents...';
    modalContent.appendChild(loadingEl);

    try {
      const res = await fetch(`/api/folders/${encodeURIComponent(folderId)}/tree`, {
        cache: 'no-store'
      });
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }
      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        throw new Error(errPayload?.error || `Failed to load folder contents (${res.status})`);
      }
      const data = await res.json();
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }
      renderFolderBrowser(data, initialFilter);
    } catch (error) {
      if (requestId !== activePreviewRequestId || modal.style.display === 'none') {
        return;
      }
      modalContent.innerHTML = '';
      const errBox = document.createElement('div');
      errBox.className = 'preview-binary-warning';
      errBox.textContent = error.message || 'Unable to load folder contents';
      modalContent.appendChild(errBox);
      showMessage(error.message || 'Unable to load folder contents', 'error');
    }
  }

  function closePreviewModal() {
    activePreviewRequestId++;
    modal.style.display = 'none';
    modalContent.innerHTML = '';
  }

  document.querySelector('.close-modal').addEventListener('click', closePreviewModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closePreviewModal();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && modal.style.display === 'flex') {
      closePreviewModal();
    }
  });

  function triggerBackgroundDownload(url, fileName = '') {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || '';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function renderFiles() {
    filesContainer.innerHTML = '';
    if (filesList.length === 0) {
      fileCount.textContent = 'No files available';
      return;
    }

    filesList.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    fileCount.textContent = `${filesList.length} file(s) available`;

    const fragment = document.createDocumentFragment();

    filesList.forEach(file => {
      const isFolder = Boolean(file.isDirectory) || file.type === 'folder';
      const displayName = file.name || (isFolder ? 'folder' : '');
      const isLocalHost = isAdminClient;
      const isPreviewable = !isFolder && (/\.(mp4|webm|ogg|jpg|jpeg|png|gif|webp|mp3|wav)$/i.test(file.name) || isTextPreviewable(file.name));
      const fileCard = document.createElement('div');
      fileCard.className = 'file-card';
      const dt = new Date(file.timestamp);
      const timeLabel = `${dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${dt.toLocaleDateString()}`;
      const folderAttrs = isFolder
        ? ` data-folder-id="${escapeHTML(file.id)}" data-href="/api/extract/${encodeURIComponent(file.id)}" data-download="${escapeHTML(`${file.name || 'folder'}.zip`)}"`
        : '';

      fileCard.innerHTML = `
        <div class="file-header" title="${escapeHTML(file.name)}">
          ${renderHeaderTitle(file.name, isFolder ? FOLDER_ICON_SVG : '')}
        </div>
        <div class="file-body">
          <div class="file-info">
            <span class="file-size">${formatSize(file.size)}</span>
            <span class="file-time">${timeLabel}</span>
          </div>
          <div class="file-actions">
            ${/\.zip$/i.test(file.name) && !isFolder ? '<button class="action-btn extract-btn">Extract</button>' : ''}
            ${isPreviewable ? '<button class="action-btn preview-btn">View</button>' : ''}
            ${isFolder ? `<button class="action-btn browse-btn" data-id="${escapeHTML(file.id)}" data-name="${escapeHTML(displayName)}">Browse</button>` : ''}
            <button class="action-btn download-btn"${folderAttrs}>Download</button>
            ${isLocalHost ? '<button class="action-btn delete-btn">Del</button>' : ''}
          </div>
        </div>
      `;

      const extractBtn = fileCard.querySelector('.extract-btn');
      if (extractBtn) {
        extractBtn.addEventListener('click', () => {
          if (file.size > 500 * 1024 * 1024) {
            showMessage('ZIP extract in browser mode is limited to 500MB.', 'error');
            return;
          }
          triggerBackgroundDownload(`/api/extract/${encodeURIComponent(file.id)}`);
        });
      }

      const previewBtn = fileCard.querySelector('.preview-btn');
      if (previewBtn) {
        previewBtn.addEventListener('click', () => showPreviewModal(file.id, file.name, file.size));
      }

      const browseBtn = fileCard.querySelector('.browse-btn');
      if (browseBtn) {
        browseBtn.addEventListener('click', () => showFolderBrowseModal(file.id, displayName));
      }

      const downloadBtn = fileCard.querySelector('.download-btn');
      downloadBtn.addEventListener('click', async () => {
        if (isFolder) {
          if (downloadBtn.disabled) return;
          const originalText = downloadBtn.textContent;
          downloadBtn.disabled = true;
          downloadBtn.textContent = 'Preparing...';

          try {
            const prepareUrl = `/api/extract/${encodeURIComponent(file.id)}?prepare=1`;
            const res = await fetch(prepareUrl, { cache: 'no-store' });
            if (!res.ok) {
              const errData = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : {};
              throw new Error(errData?.error || `Failed to prepare folder download (${res.status})`);
            }

            const prepData = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : {};
            const zipName = prepData?.fileName || `${displayName}.zip`;
            triggerBackgroundDownload('/api/extract/' + encodeURIComponent(file.id) + '?stream=1', zipName);
          } catch (err) {
            console.error(err);
            showMessage(err.message || 'Failed to prepare folder download.', 'error');
          } finally {
            downloadBtn.disabled = false;
            downloadBtn.textContent = originalText;
          }
          return;
        }

        triggerBackgroundDownload(`/files/${encodeURIComponent(file.id)}`);
      });

      const deleteBtn = fileCard.querySelector('.delete-btn');
      if (deleteBtn) {
        deleteBtn.addEventListener('click', async () => {
          const targetLabel = isFolder ? 'folder' : 'file';
          if (!confirm(`Delete ${targetLabel} ${file.name} permanently?`)) return;

          try {
            await fetchJson(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
            filesList = filesList.filter(item => item.id !== file.id);
            syncKnownUploadedFileSizes();
            queueRender();
          } catch (error) {
            showMessage(error.message || `Could not delete ${targetLabel}`, 'error');
          }
        });
      }

      fragment.appendChild(fileCard);
    });

    filesContainer.appendChild(fragment);
  }

  function createProgressCard(title, size, icon = '') {
    const uploadItem = document.createElement('div');
    uploadItem.className = 'file-card';
    uploadItem.innerHTML = `
      <div class="file-header" title="${escapeHTML(title)}">${renderHeaderTitle(title, icon)}</div>
      <div class="file-body">
        <div class="file-info">
          <span class="file-size">${formatSize(size)}</span>
          <span class="file-time">Queued...</span>
        </div>
        <div class="progress-container">
          <div class="progress-bar" style="width:0%"></div>
        </div>
        <div class="file-actions">
          <button class="action-btn cancel-btn">Cancel</button>
        </div>
      </div>
    `;
    uploadList.prepend(uploadItem);
    return {
      root: uploadItem,
      progressBar: uploadItem.querySelector('.progress-bar'),
      timeEl: uploadItem.querySelector('.file-time'),
      cancelBtn: uploadItem.querySelector('.cancel-btn')
    };
  }

  function chunkByteSize(fileSize, chunkIndex) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, fileSize);
    return Math.max(0, end - start);
  }

  function updateProgressUi(progressBar, timeEl, uploadedBytes, totalBytes) {
    const percent = totalBytes === 0 ? 100 : Math.min(100, Math.round((uploadedBytes * 100) / totalBytes));
    progressBar.style.width = `${percent}%`;
    timeEl.textContent = `${percent}%`;
    timeEl.style.color = 'var(--text-muted)';
  }

  async function getUploadStatus(fileId, options = {}) {
    const query = new URLSearchParams();
    if (options.folderSessionId) query.set('folderSessionId', options.folderSessionId);
    if (options.fileName) query.set('fileName', options.fileName);
    if (Number.isInteger(options.totalChunks)) query.set('totalChunks', String(options.totalChunks));
    if (Number.isFinite(options.totalSize)) query.set('totalSize', String(options.totalSize));
    if (Number.isInteger(options.chunkSize)) query.set('chunkSize', String(options.chunkSize));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return fetchJson(`/api/upload/status/${fileId}${suffix}`);
  }

  async function getUploadStatuses(items) {
    if (!items.length) {
      return [];
    }

    const result = await fetchJson('/api/upload/status-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items })
    });

    return Array.isArray(result.items) ? result.items : [];
  }

  async function sendChunk(file, fileId, uploadConfig, chunkIndex, abortSignal, onRetry, onProgress, precomputedChunkHash = null) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    const chunkBlob = file.slice(start, end);
    const chunkHash = (typeof precomputedChunkHash === 'string' && /^[a-f0-9]{64}$/i.test(precomputedChunkHash))
      ? precomputedChunkHash.toLowerCase()
      : (await hashChunkBlob(chunkBlob)).toLowerCase();
    let backoff = 1500;

    while (!abortSignal.aborted) {
      await waitUntilOnline(abortSignal);
      const timeout = withTimeout(abortSignal);

      try {
        const formData = new FormData();
        const query = new URLSearchParams({
          fileId,
          chunkIndex: String(chunkIndex),
          chunkHash,
          chunkStart: String(start),
          totalChunks: String(uploadConfig.totalChunks),
          totalSize: String(uploadConfig.totalSize),
          chunkSize: String(uploadConfig.chunkSize)
        });
        formData.append('fileId', fileId);
        formData.append('chunkIndex', String(chunkIndex));
        formData.append('chunkHash', chunkHash);
        formData.append('chunkStart', String(start));
        formData.append('file', chunkBlob, 'chunk.bin');

        const response = await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          const onAbort = () => {
            xhr.abort();
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (timeout.signal.aborted) return onAbort();
          timeout.signal.addEventListener('abort', onAbort, { once: true });

          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && onProgress) {
              onProgress(event.loaded);
            }
          };
          xhr.onload = () => {
            timeout.signal.removeEventListener('abort', onAbort);
            resolve({
              ok: xhr.status >= 200 && xhr.status < 300,
              status: xhr.status,
              text: () => Promise.resolve(xhr.responseText),
              json: () => {
                try { return Promise.resolve(JSON.parse(xhr.responseText)); }
                catch (err) { return Promise.reject(err); }
              },
              headers: {
                get: (name) => {
                  const val = xhr.getResponseHeader(name);
                  return val ? val.toLowerCase() : '';
                }
              }
            });
          };
          xhr.onerror = () => {
            timeout.signal.removeEventListener('abort', onAbort);
            reject(new TypeError('Network Error'));
          };
          xhr.open('POST', `/api/upload/chunk?${query.toString()}`);
          xhr.send(formData);
        });
        timeout.cleanup();

        if (!response.ok) {
          const contentType = response.headers.get('content-type') || '';
          const payload = contentType.includes('application/json')
            ? await response.json().catch(() => ({}))
            : await response.text().catch(() => '');
          const message = typeof payload === 'string' ? payload : payload?.error || '';
          throw new Error(message || `Chunk upload failed (${response.status})`);
        }

        return chunkBlob.size;
      } catch (error) {
        timeout.cleanup();
        if (abortSignal.aborted) throw error;
        if (/Invalid upload metadata|Chunk file is required|Chunk hash is required|Upload session metadata is required|Upload session metadata mismatch|Invalid upload session chunk placement|Missing chunk/i.test(error.message)) {
          throw error;
        }
        onRetry?.(backoff);
        await delay(backoff, abortSignal);
        backoff = Math.min(backoff * 1.5, 10000);
      }
    }

    throw new DOMException('Aborted', 'AbortError');
  }

  async function mergeUpload(payload, abortSignal) {
    let backoff = 1500;
    while (!abortSignal.aborted) {
      await waitUntilOnline(abortSignal);
      const timeout = withTimeout(abortSignal, Math.max(REQUEST_TIMEOUT_MS * 2, 10 * 60 * 1000));

      try {
        const result = await fetchJson('/api/upload/merge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: timeout.signal
        });
        timeout.cleanup();
        return result;
      } catch (error) {
        timeout.cleanup();
        if (abortSignal.aborted) throw error;
        if (/Invalid|Chunks not found|Missing chunk|Duplicate source not found|Fingerprint verification failed|Upload session|Merged file size mismatch|Could not verify uploaded file/i.test(error.message)) {
          throw error;
        }
        await delay(backoff, abortSignal);
        backoff = Math.min(backoff * 1.5, 10000);
      }
    }

    throw new DOMException('Aborted', 'AbortError');
  }

  async function uploadSingleFile(file) {
    const syncUploadKey = `file:${getDeviceId()}\0${file.name}\0${file.size}\0${file.lastModified}`;
    if (activeUploadIds.has(syncUploadKey)) {
      showMessage(`File "${file.name}" is already being uploaded.`, 'info');
      return;
    }
    activeUploadIds.add(syncUploadKey);

    let fileId = null;
    let card = null;
    let cancelPromise = null;
    let uploadFinished = false;

    try {
      fileId = await createUploadId(file, file.name);
      if (activeUploadIds.has(fileId)) {
        showMessage(`File "${file.name}" is already being uploaded.`, 'info');
        return;
      }
      activeUploadIds.add(fileId);

      card = createProgressCard(file.name, file.size);
      const abortController = new AbortController();
      const uploadConfig = buildUploadConfig(file);

      let uploadedBytes = 0;
      const setStatus = (text, type) => {
        card.timeEl.textContent = text;
        card.timeEl.style.color = type === 'error' ? 'var(--error)' : type === 'warning' ? '#ffca28' : '#4fc3f7';
      };

      card.cancelBtn.addEventListener('click', () => {
        if (cancelPromise || card.cancelBtn.disabled) return;
        card.cancelBtn.disabled = true;
        if (uploadFinished) {
          card.root.remove();
          return;
        }
        abortController.abort();
        setStatus('Cancelled', 'warning');
        cancelPromise = (async () => {
          if (fileId) {
            await fetch(`/api/upload/cancel/${fileId}`, { method: 'DELETE' }).catch(() => { });
          }
          setTimeout(() => card.root.remove(), 2000);
        })();
      });

      try {
        setStatus('Checking resume...', 'info');
        let status = await getUploadStatus(fileId, {
          ...uploadConfig,
          fileName: file.name
        });
        if (status.resetRequired) {
          setStatus('Resetting old upload state...', 'warning');
          await fetch(`/api/upload/cancel/${fileId}`, { method: 'DELETE' }).catch(() => { });
          status = { uploadedChunks: [], merged: false, resetRequired: false };
        }

        if (status.merged) {
          knownUploadedFileSizes.add(file.size);
          card.cancelBtn.disabled = true;
          setStatus('Uploaded!', 'info');
          card.progressBar.style.width = '100%';
          setTimeout(() => card.root.remove(), 1500);
          return;
        }

        const totalChunks = uploadConfig.totalChunks;
        const uploadedChunkSet = new Set(status.uploadedChunks || []);
        uploadedBytes = Array.from(uploadedChunkSet).reduce((sum, index) => sum + chunkByteSize(file.size, index), 0);
        updateProgressUi(card.progressBar, card.timeEl, uploadedBytes, file.size);

        const missingChunks = [];
        for (let index = 0; index < totalChunks; index++) {
          if (!uploadedChunkSet.has(index)) missingChunks.push(index);
        }

        const isResuming = uploadedChunkSet.size > 0;
        let fileHash = null;
        let chunkHashes = null;

        if (!isResuming) {
          const hasSameSizeCandidate = file.size === 0
            || knownUploadedFileSizes.has(file.size)
            || (Array.isArray(filesList) && filesList.some(f => !f.isDirectory && f.type !== 'folder' && Number(f.size) === file.size));

          if (hasSameSizeCandidate) {
            setStatus('Hashing chunks...', 'info');
            const computed = await computeFileUp2kHashes(
              file,
              abortController.signal,
              (doneChunks, total) => {
                if (total > 1) {
                  setStatus(`Hashing chunks (${doneChunks}/${total})...`, 'info');
                }
              }
            );
            fileHash = computed.fileHash;
            chunkHashes = computed.chunkHashes;

            if (file.size > 0) {
              setStatus('Checking duplicate...', 'info');
              let checkData = null;
              try {
                const checkRes = await fetch('/api/upload/check', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    hash: fileHash,
                    size: file.size,
                    chunkHashes,
                    chunkSize: CHUNK_SIZE
                  }),
                  signal: abortController.signal
                });
                if (checkRes.ok) {
                  checkData = await checkRes.json().catch(() => null);
                }
              } catch (err) {
                if (abortController.signal.aborted) throw err;
                checkData = null;
              }

              const dedupSourceId = checkData?.fileId || checkData?.sourceId;
              if (checkData?.exists && dedupSourceId) {
                setStatus('Linking existing file...', 'info');
                let linkedDuplicate = false;
                let dedupPayload = null;
                try {
                  const mergeRes = await fetch('/api/upload/merge', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      fileId,
                      fileName: file.name,
                      totalChunks,
                      dedupSourceId,
                      expectedFileHash: fileHash,
                      fingerprint: fileHash,
                      fileHash,
                      chunkHashes,
                      chunkSize: CHUNK_SIZE,
                      totalSize: file.size
                    }),
                    signal: abortController.signal
                  });
                  if (mergeRes.ok) {
                    linkedDuplicate = true;
                    dedupPayload = await mergeRes.json().catch(() => null);
                  } else {
                    console.warn(`Dedup merge fallback for ${file.name} (status ${mergeRes.status}); proceeding with chunk upload.`);
                  }
                } catch (dedupError) {
                  if (abortController.signal.aborted) throw dedupError;
                  console.warn(`Dedup merge fallback for ${file.name}:`, dedupError);
                }

                if (linkedDuplicate) {
                  knownUploadedFileSizes.add(file.size);
                  if (dedupPayload?.file?.id) {
                    upsertFile(dedupPayload.file);
                    queueRender();
                  }
                  card.cancelBtn.disabled = true;
                  setStatus('Uploaded!', 'info');
                  card.progressBar.style.width = '100%';
                  setTimeout(() => card.root.remove(), 1500);
                  return;
                }
              }
            }
          } else {
            chunkHashes = new Array(totalChunks);
          }
        }

        if (missingChunks.length > 0) {
          setStatus('Uploading...', 'info');
        }

        const activeChunkProgress = new Map();

        await runPool(missingChunks, FILE_CHUNK_CONCURRENCY, async chunkIndex => {
          let precomputedHash = chunkHashes?.[chunkIndex] ?? (file.size === 0 ? fileHash : null);
          if (!precomputedHash) {
            const start = chunkIndex * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE, file.size);
            const chunkBlob = file.slice(start, end);
            precomputedHash = (await hashChunkBlob(chunkBlob)).toLowerCase();
            if (abortController.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            if (Array.isArray(chunkHashes)) {
              chunkHashes[chunkIndex] = precomputedHash;
            }
          }

          const bytes = await sendChunk(
            file,
            fileId,
            uploadConfig,
            chunkIndex,
            abortController.signal,
            null,
            (loadedBytes) => {
              activeChunkProgress.set(chunkIndex, loadedBytes);
              let activeSum = 0;
              activeChunkProgress.forEach((val) => { activeSum += val; });
              updateProgressUi(card.progressBar, card.timeEl, Math.min(uploadedBytes + activeSum, file.size), file.size);
            },
            precomputedHash
          );
          activeChunkProgress.delete(chunkIndex);
          uploadedBytes += bytes;
          updateProgressUi(card.progressBar, card.timeEl, uploadedBytes, file.size);
        });

        if (!isResuming && !fileHash && Array.isArray(chunkHashes)) {
          fileHash = await deriveUp2kFileHash(chunkHashes, file.size);
        }

        setStatus('Merging...', 'info');
        const mergeResult = await mergeUpload({
          fileId,
          fileName: file.name,
          totalChunks,
          totalSize: file.size,
          chunkSize: CHUNK_SIZE,
          ...(Array.isArray(chunkHashes) && chunkHashes.length === totalChunks ? { chunkHashes } : {}),
          ...(fileHash ? {
            expectedFileHash: fileHash,
            fingerprint: fileHash,
            fileHash
          } : {})
        }, abortController.signal);
        knownUploadedFileSizes.add(file.size);
        if (mergeResult?.file?.id) {
          upsertFile(mergeResult.file);
          queueRender();
        }

        card.cancelBtn.disabled = true;
        setStatus('Uploaded!', 'info');
        card.progressBar.style.width = '100%';
        setTimeout(() => card.root.remove(), 1500);
      } catch (error) {
        if (abortController.signal.aborted) return;
        console.error(error);
        setStatus(error.message || 'Upload failed', 'error');
        showMessage(error.message || `Upload failed for ${file.name}`, 'error');
      }
    } finally {
      uploadFinished = true;
      if (cancelPromise) {
        await cancelPromise.catch(() => { });
      }
      activeUploadIds.delete(syncUploadKey);
      if (fileId) {
        activeUploadIds.delete(fileId);
      }
    }
  }

  async function uploadFolder(entries, rootName) {
    if (!entries.length) return;

    const deviceId = getDeviceId();
    const manifest = entries
      .map(entry => `${entry.relativePath}\0${entry.file.size}\0${entry.file.lastModified}`)
      .sort()
      .join('\u0001');
    const syncFolderKey = `folder:${deviceId}\0${rootName}\0${manifest}`;
    const syncEntryKeys = entries.map(entry => `file:${deviceId}\0${entry.relativePath}\0${entry.file.size}\0${entry.file.lastModified}`);

    if (activeUploadIds.has(syncFolderKey) || syncEntryKeys.some(key => activeUploadIds.has(key))) {
      showMessage(`Folder "${rootName}" is already being uploaded.`, 'info');
      return;
    }

    activeUploadIds.add(syncFolderKey);
    syncEntryKeys.forEach(key => activeUploadIds.add(key));

    let folderSessionId = null;
    let preparedEntries = [];
    let cancelPromise = null;
    let uploadFinished = false;

    try {
      folderSessionId = await createFolderSessionId(entries, rootName);
      if (activeUploadIds.has(folderSessionId)) {
        showMessage(`Folder "${rootName}" is already being uploaded.`, 'info');
        return;
      }

      preparedEntries = await Promise.all(entries.map(async entry => {
        const uploadConfig = buildUploadConfig(entry.file);
        const fileId = await createUploadId(entry.file, entry.relativePath);
        entry.fileId = fileId;
        return {
          ...entry,
          fileId,
          uploadConfig
        };
      }));

      if (activeUploadIds.has(folderSessionId) || preparedEntries.some(item => activeUploadIds.has(item.fileId))) {
        showMessage(`Folder "${rootName}" is already being uploaded.`, 'info');
        return;
      }

      activeUploadIds.add(folderSessionId);
      preparedEntries.forEach(item => activeUploadIds.add(item.fileId));

      const totalSize = entries.reduce((sum, entry) => sum + entry.file.size, 0);
      const card = createProgressCard(rootName, totalSize, FOLDER_ICON_SVG);
      const abortController = new AbortController();
      let uploadedBytes = 0;

      const setStatus = (text, type) => {
        card.timeEl.textContent = text;
        card.timeEl.style.color = type === 'error' ? 'var(--error)' : type === 'warning' ? '#ffca28' : '#4fc3f7';
      };

      card.cancelBtn.addEventListener('click', () => {
        if (cancelPromise || card.cancelBtn.disabled) return;
        card.cancelBtn.disabled = true;
        if (uploadFinished) {
          card.root.remove();
          return;
        }
        abortController.abort();
        setStatus('Cancelled', 'warning');
        cancelPromise = (async () => {
          if (folderSessionId) {
            await fetch(`/api/upload/folder/${folderSessionId}`, { method: 'DELETE' }).catch(() => { });
          }
          await Promise.all(preparedEntries
            .filter(entry => entry.fileId)
            .map(entry => fetch(`/api/upload/cancel/${entry.fileId}`, { method: 'DELETE' }).catch(() => { })));
          setTimeout(() => card.root.remove(), 2000);
        })();
      });

      try {
        setStatus('Checking resume...', 'info');

        for (let offset = 0; offset < preparedEntries.length; offset += STATUS_BATCH_SIZE) {
          const batch = preparedEntries.slice(offset, offset + STATUS_BATCH_SIZE);
          const statuses = await getUploadStatuses(batch.map(task => ({
            fileId: task.fileId,
            folderSessionId,
            fileName: task.relativePath,
            totalChunks: task.uploadConfig.totalChunks,
            totalSize: task.uploadConfig.totalSize,
            chunkSize: task.uploadConfig.chunkSize
          })));

          const statusMap = new Map(statuses.map(status => [status.fileId, status]));
          await runPool(batch, PREPARE_CONCURRENCY, async task => {
            let status = statusMap.get(task.fileId) || {
              uploadedChunks: [],
              merged: false,
              resetRequired: false
            };

            if (status.resetRequired) {
              await fetch(`/api/upload/cancel/${task.fileId}`, { method: 'DELETE' }).catch(() => { });
              status = {
                uploadedChunks: [],
                merged: false,
                resetRequired: false
              };
            }

            task.totalChunks = task.uploadConfig.totalChunks;
            task.uploadedChunks = Array.isArray(status.uploadedChunks) ? status.uploadedChunks : [];
            task.uploadedChunkSet = new Set(task.uploadedChunks);
            task.merged = Boolean(status.merged);

            if (task.merged) {
              uploadedBytes += task.file.size;
              return;
            }

            uploadedBytes += Array.from(task.uploadedChunkSet)
              .reduce((sum, index) => sum + chunkByteSize(task.file.size, index), 0);
          });
        }

        updateProgressUi(card.progressBar, card.timeEl, uploadedBytes, totalSize);

        const unmergedTasks = preparedEntries.filter(task => !task.merged);
        const seenSizesInBatch = new Set();
        for (const task of preparedEntries) {
          if (task.merged) {
            seenSizesInBatch.add(task.file.size);
          }
        }
        const precheckTasks = [];

        for (const task of unmergedTasks) {
          if (task.uploadedChunks.length > 0) {
            task.fileHash = null;
            task.chunkHashes = null;
            seenSizesInBatch.add(task.file.size);
            continue;
          }

          const hasSameSizeCandidate = task.file.size === 0
            || seenSizesInBatch.has(task.file.size)
            || knownUploadedFileSizes.has(task.file.size)
            || (Array.isArray(filesList) && filesList.some(f => !f.isDirectory && f.type !== 'folder' && Number(f.size) === task.file.size));
          seenSizesInBatch.add(task.file.size);

          if (hasSameSizeCandidate) {
            precheckTasks.push(task);
          } else {
            task.fileHash = null;
            task.chunkHashes = new Array(task.totalChunks);
          }
        }

        if (precheckTasks.length > 0) {
          setStatus('Checking duplicates...', 'info');
          await runPool(precheckTasks, PREPARE_CONCURRENCY, async task => {
            const { fileHash, chunkHashes } = await computeFileUp2kHashes(task.file, abortController.signal);
            task.fileHash = fileHash;
            task.chunkHashes = chunkHashes;

            if (task.file.size > 0) {
              let checkData = null;
              try {
                const checkRes = await fetch('/api/upload/check', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    hash: fileHash,
                    size: task.file.size,
                    chunkHashes,
                    chunkSize: CHUNK_SIZE
                  }),
                  signal: abortController.signal
                });
                if (checkRes.ok) {
                  checkData = await checkRes.json().catch(() => null);
                }
              } catch (err) {
                if (abortController.signal.aborted) throw err;
                checkData = null;
              }

              const dedupSourceId = checkData?.fileId || checkData?.sourceId;
              if (checkData?.exists && dedupSourceId) {
                let linkedDuplicate = false;
                try {
                  const mergeRes = await fetch('/api/upload/merge', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      fileId: task.fileId,
                      fileName: task.relativePath,
                      folderSessionId,
                      totalChunks: task.totalChunks,
                      dedupSourceId,
                      expectedFileHash: fileHash,
                      fingerprint: fileHash,
                      fileHash,
                      chunkHashes,
                      chunkSize: CHUNK_SIZE,
                      totalSize: task.file.size
                    }),
                    signal: abortController.signal
                  });
                  if (mergeRes.ok) {
                    linkedDuplicate = true;
                  } else {
                    console.warn(`Folder dedup merge fallback for ${task.relativePath} (status ${mergeRes.status}); proceeding with chunk upload.`);
                  }
                } catch (dedupError) {
                  if (abortController.signal.aborted) throw dedupError;
                  console.warn(`Folder dedup merge fallback for ${task.relativePath}:`, dedupError);
                }

                if (linkedDuplicate) {
                  const previouslyCounted = Array.from(task.uploadedChunkSet)
                    .reduce((sum, index) => sum + chunkByteSize(task.file.size, index), 0);
                  task.merged = true;
                  uploadedBytes += Math.max(0, task.file.size - previouslyCounted);
                  updateProgressUi(card.progressBar, card.timeEl, uploadedBytes, totalSize);
                }
              }
            }
          });
        }

        const chunkQueue = [];
        for (const task of preparedEntries) {
          if (task.merged) continue;
          for (let index = 0; index < task.totalChunks; index++) {
            if (!task.uploadedChunkSet.has(index)) {
              chunkQueue.push({ task, chunkIndex: index });
            }
          }
        }

        if (chunkQueue.length > 0) {
          setStatus('Uploading...', 'info');
        }

        const activeChunkProgress = new Map();

        await runPool(chunkQueue, FOLDER_CHUNK_CONCURRENCY, async item => {
          let precomputedHash = item.task.chunkHashes?.[item.chunkIndex] ?? (item.task.file.size === 0 ? item.task.fileHash : null);
          if (!precomputedHash) {
            const start = item.chunkIndex * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE, item.task.file.size);
            const chunkBlob = item.task.file.slice(start, end);
            precomputedHash = (await hashChunkBlob(chunkBlob)).toLowerCase();
            if (abortController.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            if (Array.isArray(item.task.chunkHashes)) {
              item.task.chunkHashes[item.chunkIndex] = precomputedHash;
            }
          }

          const bytes = await sendChunk(
            item.task.file,
            item.task.fileId,
            item.task.uploadConfig,
            item.chunkIndex,
            abortController.signal,
            null,
            (loadedBytes) => {
              activeChunkProgress.set(item.task.fileId + '_' + item.chunkIndex, loadedBytes);
              let activeSum = 0;
              activeChunkProgress.forEach((val) => { activeSum += val; });
              updateProgressUi(card.progressBar, card.timeEl, Math.min(uploadedBytes + activeSum, totalSize), totalSize);
            },
            precomputedHash
          );
          activeChunkProgress.delete(item.task.fileId + '_' + item.chunkIndex);
          uploadedBytes += bytes;
          updateProgressUi(card.progressBar, card.timeEl, uploadedBytes, totalSize);
        });

        const mergeTasks = preparedEntries.filter(task => !task.merged);
        let mergedCount = 0;
        setStatus(mergeTasks.length > 0 ? `Merging (0/${mergeTasks.length})...` : 'Merging...', 'info');

        await runPool(mergeTasks, FOLDER_MERGE_CONCURRENCY, async task => {
          if (task.uploadedChunks.length === 0 && !task.fileHash && Array.isArray(task.chunkHashes)) {
            task.fileHash = await deriveUp2kFileHash(task.chunkHashes, task.file.size);
          }

          await mergeUpload({
            fileId: task.fileId,
            fileName: task.relativePath,
            folderSessionId,
            totalChunks: task.totalChunks,
            totalSize: task.file.size,
            chunkSize: CHUNK_SIZE,
            ...(Array.isArray(task.chunkHashes) && task.chunkHashes.length === task.totalChunks ? { chunkHashes: task.chunkHashes } : {}),
            ...(task.fileHash ? {
              expectedFileHash: task.fileHash,
              fingerprint: task.fileHash,
              fileHash: task.fileHash
            } : {})
          }, abortController.signal);
          mergedCount++;
          setStatus(`Merging (${mergedCount}/${mergeTasks.length})...`, 'info');
        });

        setStatus('Finalizing folder...', 'info');
        const finalizeResult = await fetchJson('/api/upload/folder/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folderSessionId, folderName: rootName }),
          signal: abortController.signal
        });
        const finalizedFolder = finalizeResult?.file || finalizeResult?.folder;
        if (finalizedFolder?.id) {
          upsertFile(finalizedFolder);
          queueRender();
        }

        card.cancelBtn.disabled = true;
        card.progressBar.style.width = '100%';
        setStatus('Uploaded!', 'info');
        setTimeout(() => card.root.remove(), 1500);
      } catch (error) {
        if (abortController.signal.aborted) return;
        console.error(error);
        setStatus(error.message || 'Folder upload failed', 'error');
        showMessage(error.message || `Upload failed for ${rootName}`, 'error');
      }
    } finally {
      uploadFinished = true;
      if (cancelPromise) {
        await cancelPromise.catch(() => { });
      }
      activeUploadIds.delete(syncFolderKey);
      syncEntryKeys.forEach(key => activeUploadIds.delete(key));
      if (folderSessionId) {
        activeUploadIds.delete(folderSessionId);
      }
      preparedEntries.forEach(item => activeUploadIds.delete(item.fileId));
    }
  }

  function readEntryRecursive(entry, parentPath = '') {
    return new Promise(resolve => {
      const currentPath = parentPath ? `${parentPath}${entry.name}` : entry.name;

      if (entry.isFile) {
        entry.file(
          file => resolve([{ relativePath: currentPath, file }]),
          () => resolve([])
        );
        return;
      }

      if (!entry.isDirectory) {
        resolve([]);
        return;
      }

      const reader = entry.createReader();
      const results = [];

      const readBatch = () => {
        reader.readEntries(async entries => {
          if (!entries.length) {
            resolve(results);
            return;
          }

          const nested = await Promise.all(entries.map(item => readEntryRecursive(
            item,
            `${currentPath}/`
          )));
          nested.forEach(group => results.push(...group));
          readBatch();
        }, () => resolve(results));
      };

      readBatch();
    });
  }

  async function handleFileSelection(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    await runPool(files, MULTI_FILE_CONCURRENCY, uploadSingleFile);
  }

  async function handleFolderSelection(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) {
      showMessage('Selected folder is empty or contains no readable files.', 'error');
      return;
    }

    const folderMap = new Map();
    files.forEach(file => {
      const rootName = file.webkitRelativePath.split('/')[0];
      if (!folderMap.has(rootName)) folderMap.set(rootName, []);
      folderMap.get(rootName).push({ relativePath: file.webkitRelativePath, file });
    });

    for (const [rootName, entries] of folderMap) {
      await uploadFolder(entries, rootName);
    }
  }

  if (hostDirectoryInput) {
    hostDirectoryInput.addEventListener('input', () => {
      hostInputEditedByUser = true;
      syncActiveRecentPathChip();
    });

    hostDirectoryInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (setStorageBtn && !setStorageBtn.disabled) {
          setStorageBtn.click();
        }
      }
    });
  }

  setStorageBtn.addEventListener('click', async () => {
    const targetPath = hostDirectoryInput.value.trim();
    if (!targetPath) {
      showMessage('Please enter a valid path', 'error');
      return;
    }

    setStorageBtn.disabled = true;
    try {
      const data = await fetchJson('/api/set-storage', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ path: targetPath })
      });
      const savedPath = (typeof data?.storagePath === 'string' && data.storagePath.trim())
        ? data.storagePath.trim()
        : targetPath;
      const savedKey = normalizeStoragePathForCompare(savedPath);
      if (savedKey) {
        removedRecentStoragePathKeys.delete(savedKey);
      }
      lastClientSavedPath = savedPath;
      const serverRecent = Array.isArray(data?.recentStoragePaths) ? data.recentStoragePaths : [];
      recentStoragePaths = persistRecentStoragePaths([savedPath, ...serverRecent, ...recentStoragePaths]);
      hostDirectoryInput.value = savedPath;
      showMessage('Storage location configured.');
      await fetchStatus();
    } catch (error) {
      showMessage(error.message || 'Could not configure storage', 'error');
    } finally {
      setStorageBtn.disabled = false;
    }
  });

  if (stopKeepFilesBtn) {
    stopKeepFilesBtn.addEventListener('click', async () => {
      if (!confirm('Stop the server and keep all files in storage?')) return;

      try {
        await fetchJson('/api/shutdown', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deleteData: false })
        });
        stopKeepFilesBtn.disabled = true;
        if (shutdownBtn) shutdownBtn.disabled = true;
        showMessage('Server stopped. Your files have been kept.');
      } catch (error) {
        showMessage(error.message || 'Failed to stop server', 'error');
      }
    });
  }

  shutdownBtn.addEventListener('click', async () => {
    if (!confirm('Shut down the server and permanently delete ALL transferred files?')) return;

    try {
      await fetchJson('/api/shutdown', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deleteData: true })
      });
      if (stopKeepFilesBtn) stopKeepFilesBtn.disabled = true;
      shutdownBtn.disabled = true;
      showMessage('Server is shutting down and deleting all files.');
    } catch (error) {
      showMessage(error.message || 'Failed to shut down server', 'error');
    }
  });

  document.getElementById('pickFileBtn').addEventListener('click', event => {
    event.stopPropagation();
    fileInput.click();
  });

  document.getElementById('pickFolderBtn').addEventListener('click', event => {
    event.stopPropagation();
    folderInput.click();
  });

  fileInput.addEventListener('change', async event => {
    await handleFileSelection(event.target.files);
    fileInput.value = '';
  });

  folderInput.addEventListener('change', async event => {
    await handleFolderSelection(event.target.files);
    folderInput.value = '';
  });

  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    uploadArea.addEventListener(eventName, event => {
      event.preventDefault();
      event.stopPropagation();
    }, false);
  });

  ['dragenter', 'dragover'].forEach(eventName => {
    uploadArea.addEventListener(eventName, () => uploadArea.classList.add('drag-over'), false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    uploadArea.addEventListener(eventName, () => uploadArea.classList.remove('drag-over'), false);
  });

  uploadArea.addEventListener('drop', async event => {
    const items = Array.from(event.dataTransfer.items || []);
    if (!items.length) return;

    const looseFiles = [];
    const folderEntries = [];

    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        folderEntries.push(entry);
      } else {
        const file = item.getAsFile();
        if (file) looseFiles.push(file);
      }
    }

    if (looseFiles.length) {
      await handleFileSelection(looseFiles);
    }

    for (const entry of folderEntries) {
      const nestedEntries = await readEntryRecursive(entry);
      if (!nestedEntries.length) {
        showMessage(`Folder "${entry.name}" is empty or contains no readable files.`, 'error');
        continue;
      }
      await uploadFolder(nestedEntries, entry.name);
    }
  }, false);

  window.addEventListener('beforeunload', () => {
    if (hashWorkerPool) {
      hashWorkerPool.destroy();
      hashWorkerPool = null;
    }
  });

  fetchStatus();

  if (typeof io === 'function') {
    try {
      const socket = io();
      socket.on('storage-configured', payload => {
        storageConfigured = Boolean(payload?.storageConfigured ?? true);
        if (Array.isArray(payload?.files)) {
          filesList = payload.files;
          syncKnownUploadedFileSizes();
        }
        updateUI();
        queueRender();
      });
      socket.on('file-updated', files => {
        filesList = Array.isArray(files) ? files : [];
        syncKnownUploadedFileSizes();
        queueRender();
      });
      socket.on('file-added', file => {
        upsertFile(file);
        queueRender();
      });
      socket.on('file-deleted', id => {
        filesList = filesList.filter(item => item.id !== id);
        syncKnownUploadedFileSizes();
        queueRender();
      });
    } catch (err) {
      console.error(err);
    }
  }
});
