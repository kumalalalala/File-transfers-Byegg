# ByeggLAN — High-Performance Real-Time LAN File & Folder Transfer Server

![Bun](https://img.shields.io/badge/Powered%20by-Bun%20%2B%20Fastify-black?logo=bun)
![Architecture](https://img.shields.io/badge/Architecture-Standalone%20Single%20Binary-29b6f6)
![Cache](https://img.shields.io/badge/PWA%20Service%20Worker-v10-5dc98b)

A high-performance, security-hardened, self-hosted file and folder transfer system for local networks. Built on **Bun** and **Fastify** with a zero-dependency Vanilla JS + Web Worker frontend, **ByeggLAN** compiles into a single standalone executable (`FileTransfer.exe` for Windows x64 and `FileTransfer` for Linux x64) with all static assets embedded.

---

## 🌟 Core Philosophy & New Capabilities

### 1. ⚡ Zero-Wait Upload (`0ms` Delay), `up2k` Deduplication & Zero-I/O Merge
- **Zero-Wait Streaming (`0ms` Start):** When uploading a file whose byte size does not collide with any existing file on the server (or within the current batch), chunk `0` starts streaming over the network **immediately (`0ms` pre-wait, `0` `/api/upload/check` round-trips)** while hashing chunks on the fly (`Zero Re-Hashing`).
- **Multi-Worker `up2k` Chunk Hashing:** When a same-size candidate exists, a parallel Web Worker pool (`public/hash-worker.js`) computes `up2k` chunk hashes across CPU cores for instant server-side deduplication via OS hard-links / copy-on-write without re-uploading bytes.
- **Zero-I/O Merge (`0` Disk Re-Reads):** The server records verified per-chunk SHA-256 digests in memory as chunks arrive and synthesizes the final `up2kHash` during `POST /api/upload/merge` with **`0` disk re-reads on `payload.bin`**.
- **Cross-Client Chunk-Size Deduplication:** Persists a multi-chunk-size map (`_up2kByChunkSize` across `3MB` Mobile, `8MB` Desktop, and `16MB` Server chunks) in `luutam/.tmp/.completed/<fileId>.json` so mobile and desktop clients deduplicate seamlessly against each other across server restarts.

### 2. 🔄 Instant Resume, Dynamic Concurrency Auto-Scaling & Queue Controls
- **Instant Chunk-Level Resume:** Interrupted uploads skip pre-hashing (`uploadedChunks.length > 0`) and immediately resume from the first missing chunk—even after restarting the server via **Stop Server (Keep Files)**.
- **Adaptive Concurrency (`1` → `6` Parallel Streams):** Dynamically scales parallel chunk uploads based on real-time LAN throughput, displaying live transfer speed (`MB/s`) and `ETA`.
- **Interactive Queue Controls:** Pause, resume, or cancel individual file or folder uploads in real time.
- **Batch Status & Atomic Folder Staging:** Uses `POST /api/upload/status-batch` to query up to 120 files per request and stages multi-file folder uploads inside `luutam/.staging/<folderSessionId>` until `POST /api/upload/folder/finalize` completes atomically.

### 3. 🗂️ Remote Folder Tree Browser & On-the-Fly ZIP64 Streaming
- **Remote Folder Tree Browser (`Browse` Modal):** Inspect the complete hierarchy of any uploaded folder directly in the browser (`GET /api/folders/:id/tree`), search within the folder, preview individual sub-files (`View` with `← Back to Folder` navigation), or download a single nested file (`GET /api/folders/:id/file`) without downloading the whole folder.
- **Zero-Temp-Disk Streaming ZIP (`ZIP` & `ZIP64`):** Downloading a folder streams a standard `.zip` (with automatic `ZIP64` descriptors for archives `> 4GB`) directly from disk to socket (`STORE` level-0 streaming + hardware-accelerated CRC32), consuming **`0 bytes` of temporary disk space**. Includes a 10-second directory tree cache (`getCachedFolderZipEntries`) and canonical `realpath` symlink-cycle protection.
- **Zero-Copy Single-Root `.zip` Serving:** If an uploaded `.zip` archive already contains a single safe root folder (verified via Central Directory inspection against Zip-Slip `..`), `GET /api/extract/:id` streams the original file via Zero-Copy with full HTTP `206 Partial Content` Range support.

### 4. 🎬 `1200px` Media & Code Preview Modal, Clipboard Upload & Smart Filtering
- **Inline Code & Text Preview (`40+` Formats):** Instant in-browser syntax/text preview (`GET /api/preview-text/:id`, up to `256KB`) for `.txt`, `.md`, `.json`, `.js`, `.ts`, `.py`, `.rs`, `.go`, `.c`, `.cpp`, `.html`, `.css`, `.sql`, `.sh`, `.ps1`, `.yaml`, `.toml`, `.ini`, `.log`, `.csv`, `Dockerfile`, `Makefile`, and more.
- **Enhanced Media Player:** Stream `MP4`/`WebM`/`OGG` video, audio, and high-resolution images in a `max-width: min(92vw, 1200px)` modal with HTTP `206` Range seeking, playback speed selector (`0.5x` – `2.0x`), Picture-in-Picture (`PiP`), `±10s` quick-skip buttons, and keyboard shortcuts.
- **Clipboard Paste (`Ctrl+V`) to Upload:** Press `Ctrl+V` anywhere on the page to immediately upload screenshots, copied files, or clipboard text snippets.
- **Live Search, Category Filter & Sort Bar:** Filter shared items by `All`, `Folders`, `Media`, `Docs`, or `Archives`, and sort by newest, largest size, or alphabetical name.
- **Disk Space Guard:** Real-time host free-space indicator (`GET /api/disk-space` via `fs.statfs`) that blocks uploads before the host volume runs out of disk space.

### 5. 🛡️ Strict Loopback Admin vs. LAN Guest Isolation & Smart Storage History
- **3-Layer Loopback Admin Lock:** Admin privileges (`POST /api/set-storage`, `DELETE /api/files/:id`, `POST /api/shutdown`, `POST /api/recent-storage/remove`) are strictly locked to the host machine via 3-way validation:
  1. Loopback socket IP (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
  2. Loopback `Host` header (`localhost`, `127.0.0.1`, `[::1]`) — opening `http://<LAN-IP>:3000` even on the host PC itself renders the pure **LAN Guest Drop-Zone** (`isAdmin: false`, `0` Delete buttons, hidden `#adminShutdownGroup`).
  3. Strict `Origin` & `Sec-Fetch-Site` CSRF validation.
- **Recent Storage Paths & Browser Autofill Suppression:**
  - Remembers up to **5 recent storage directories** across both Client `localStorage` and Server persistent config (`~/.filetransfer-byegg-config.json`, overridable via `FT_CONFIG_PATH`) with Windows case-insensitive & `"Copy as path"` quote normalization.
  - Automatically pre-fills `#hostDirectoryInput` on startup, supports pressing `Enter` to set storage immediately, renders Dark Mode quick-select `.recent-path-chip` buttons with individual `×` removal, and disables native browser autofill popups (`autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"`).
- **Two-Mode Graceful Shutdown:**
  - **Stop Server (Keep Files):** Closes active streams, flushes session metadata locks, and preserves `luutam/`, `luutam/.tmp/`, and `luutam/.staging/` intact so partial uploads resume seamlessly next time.
  - **Close & Delete All Data:** Safely closes active streams and wipes the entire `luutam/` storage root before exiting.

---

## 🚀 Quick Start

### Option A — Run from Source (with Bun)
```bash
bun install
bun run start
```

### Option B — Build Standalone Executables (`Windows x64` & `Linux x64`)
```bash
# Build both FileTransfer.exe (Windows) and FileTransfer (Linux)
bun run build:all

# Or build individually:
bun run build:win
bun run build:linux
```

1. Launch `FileTransfer.exe` (Windows) or `./FileTransfer` (Linux) — or `bun run start`.
2. Open the **Host Admin Console** on the host machine:
   ```text
   http://localhost:3000
   ```
3. Pick a recent storage folder chip or enter a target directory path and press `Enter` (**Set Storage**).
4. Share the **LAN URL** (`http://<LAN-IP>:3000`) or scan the terminal **QR Code** from any phone, tablet, or laptop on the same network.

---

*Engineered with Bun + Fastify for maximum LAN throughput, zero I/O thrashing, and strict host-guest security isolation.*
