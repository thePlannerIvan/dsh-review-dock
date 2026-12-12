/**
 * Shared Review Seam Core — canonical single source of truth.
 *
 * Zero external dependencies, pure ESM, using only Node built-ins.
 * Unifies the five low-level primitives shared by the Local Host
 * (`planners-review-core`) and the Dock Host (`dsh-review-dock`):
 *   1. Path containment fence (sync + async, including dangling-symlink ancestor checks)
 *   2. HTML placeholder injection (`injectBlock` / `injectScript`)
 *   3. Atomic file write (`atomicWriteSync` / `atomicWrite` / `writeFileAtomic`)
 *   4. Static asset `MIME` map (`MIME` / `mimeForPath`)
 *   5. Bounded raw request body reader (`readRawLimited` / `readBodyLimited`)
 *   6. Host & command-backend build fingerprint tracker (`createBuildFingerprintTracker`)
 *
 * Mirrored byte-identically into `dsh-review-dock/lib/seam-core.js` and
 * guarded by deterministic SHA-256 zero-drift tests in both repositories.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';

const failure = (reason) => ({ ok: false, reason });

/* -------------------------------------------------------------------------- */
/* 1. Path Containment Fence (sync + async)                                   */
/* -------------------------------------------------------------------------- */

/** Map fence refusal reasons to HTTP status codes: escape/symlink -> 403, missing -> 404. */
export function statusForReason(reason) {
  return reason === 'missing' ? 404 : 403;
}

/** True when `target` is `root` or strictly nested under `root` (both absolute/resolved). */
export function inside(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || root === '' || target === '') {
    return false;
  }
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
}

/** Resolve lexical target inside lexical root, or null when malformed or lexically escaping. */
export function lexicalTarget(root, target) {
  if (typeof root !== 'string' || root === '' || root.includes('\0')) return null;
  if (typeof target !== 'string' || target === '' || target.includes('\0')) return null;
  const lexicalRoot = resolve(root);
  const candidate = isAbsolute(target) ? resolve(target) : resolve(lexicalRoot, target);
  if (!inside(lexicalRoot, candidate)) return null;
  return { lexicalRoot, candidate };
}

function lstatSafeSync(filePath) {
  try {
    return { ok: true, stat: lstatSync(filePath) };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'UNKNOWN' };
  }
}

async function lstatSafe(filePath) {
  try {
    return { ok: true, stat: await lstat(filePath) };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'UNKNOWN' };
  }
}

function statSafeSync(filePath) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

async function statSafe(filePath) {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

function resolveRealRootSync(lexicalRoot) {
  try {
    return { ok: true, realRoot: realpathSync(lexicalRoot) };
  } catch (error) {
    if (error?.code === 'ELOOP') return failure('symlink');
    const st = lstatSafeSync(lexicalRoot);
    if ((st.ok && st.stat.isSymbolicLink()) || (!st.ok && st.code === 'ELOOP')) {
      return failure('symlink');
    }
    return failure('missing');
  }
}

async function resolveRealRoot(lexicalRoot) {
  try {
    return { ok: true, realRoot: await realpath(lexicalRoot) };
  } catch (error) {
    if (error?.code === 'ELOOP') return failure('symlink');
    const st = await lstatSafe(lexicalRoot);
    if ((st.ok && st.stat.isSymbolicLink()) || (!st.ok && st.code === 'ELOOP')) {
      return failure('symlink');
    }
    return failure('missing');
  }
}

/**
 * Resolve the canonical real landing path of `file`, even when it or trailing
 * subdirectories do not exist yet. Calls `lstat` on EVERY walked ancestor so
 * dangling or looping directory symlinks are rejected with `reason: 'symlink'`
 * instead of being skipped as ordinary missing directories.
 */
export function realLandingSync(file) {
  const existing = lstatSafeSync(file);
  if (!existing.ok && existing.code === 'ELOOP') return failure('symlink');
  if (existing.ok) {
    try {
      return { ok: true, target: realpathSync(file), nonDirAncestor: false };
    } catch (error) {
      if (existing.stat.isSymbolicLink() || error?.code === 'ELOOP') {
        return failure('symlink');
      }
      return failure('missing');
    }
  }

  let dir = dirname(file);
  const tail = [basename(file)];
  for (;;) {
    const dirInfo = lstatSafeSync(dir);
    if (!dirInfo.ok && dirInfo.code === 'ELOOP') return failure('symlink');
    if (dirInfo.ok) {
      try {
        const real = realpathSync(dir);
        const st = statSafeSync(real);
        if (st === null) return failure('missing');
        return { ok: true, target: join(real, ...tail), nonDirAncestor: !st.isDirectory() };
      } catch (error) {
        if (dirInfo.stat.isSymbolicLink() || error?.code === 'ELOOP') {
          return failure('symlink');
        }
        return failure('missing');
      }
    }
    if (dirInfo.code !== 'ENOENT' && dirInfo.code !== 'ENOTDIR') {
      return failure('missing');
    }
    const parent = dirname(dir);
    if (parent === dir) return failure('missing');
    tail.unshift(basename(dir));
    dir = parent;
  }
}

export async function realLanding(file) {
  const existing = await lstatSafe(file);
  if (!existing.ok && existing.code === 'ELOOP') return failure('symlink');
  if (existing.ok) {
    try {
      return { ok: true, target: await realpath(file), nonDirAncestor: false };
    } catch (error) {
      if (existing.stat.isSymbolicLink() || error?.code === 'ELOOP') {
        return failure('symlink');
      }
      return failure('missing');
    }
  }

  let dir = dirname(file);
  const tail = [basename(file)];
  for (;;) {
    const dirInfo = await lstatSafe(dir);
    if (!dirInfo.ok && dirInfo.code === 'ELOOP') return failure('symlink');
    if (dirInfo.ok) {
      try {
        const real = await realpath(dir);
        const st = await statSafe(real);
        if (st === null) return failure('missing');
        return { ok: true, target: join(real, ...tail), nonDirAncestor: !st.isDirectory() };
      } catch (error) {
        if (dirInfo.stat.isSymbolicLink() || error?.code === 'ELOOP') {
          return failure('symlink');
        }
        return failure('missing');
      }
    }
    if (dirInfo.code !== 'ENOENT' && dirInfo.code !== 'ENOTDIR') {
      return failure('missing');
    }
    const parent = dirname(dir);
    if (parent === dir) return failure('missing');
    tail.unshift(basename(dir));
    dir = parent;
  }
}

/** Where a target (existing or not yet created) lands inside `root`. */
export function landingOfSync(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return failure('escape');
  const rootRes = resolveRealRootSync(lexical.lexicalRoot);
  if (!rootRes.ok) return rootRes;
  const landed = realLandingSync(lexical.candidate);
  if (!landed.ok) return landed;
  if (!inside(rootRes.realRoot, landed.target)) return failure('symlink');
  if (landed.nonDirAncestor) return failure('missing');
  return { ok: true, target: landed.target };
}

export async function landingOf(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return failure('escape');
  const rootRes = await resolveRealRoot(lexical.lexicalRoot);
  if (!rootRes.ok) return rootRes;
  const landed = await realLanding(lexical.candidate);
  if (!landed.ok) return landed;
  if (!inside(rootRes.realRoot, landed.target)) return failure('symlink');
  if (landed.nonDirAncestor) return failure('missing');
  return { ok: true, target: landed.target };
}

/**
 * Can a file be written at `target` inside `root`?
 * Rejects escapes, existing symlinks (even pointing inside), dangling/looping
 * symlink ancestors, existing directories, and targets resolving to `realRoot`.
 */
export function canWriteSync(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return failure('escape');
  const rootRes = resolveRealRootSync(lexical.lexicalRoot);
  if (!rootRes.ok) return rootRes;
  if (lexical.candidate === lexical.lexicalRoot) return failure('escape');
  const existing = lstatSafeSync(lexical.candidate);
  if (!existing.ok && existing.code === 'ELOOP') return failure('symlink');
  if (existing.ok) {
    if (existing.stat.isSymbolicLink()) return failure('symlink');
    if (existing.stat.isDirectory()) return failure('escape');
  }
  const landed = landingOfSync(root, target);
  if (!landed.ok) return landed;
  if (landed.target === rootRes.realRoot) return failure('escape');
  const landedInfo = lstatSafeSync(landed.target);
  if (!landedInfo.ok && landedInfo.code === 'ELOOP') return failure('symlink');
  if (landedInfo.ok) {
    if (landedInfo.stat.isSymbolicLink()) return failure('symlink');
    if (landedInfo.stat.isDirectory()) return failure('escape');
  }
  return landed;
}

export async function canWrite(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return failure('escape');
  const rootRes = await resolveRealRoot(lexical.lexicalRoot);
  if (!rootRes.ok) return rootRes;
  if (lexical.candidate === lexical.lexicalRoot) return failure('escape');
  const existing = await lstatSafe(lexical.candidate);
  if (!existing.ok && existing.code === 'ELOOP') return failure('symlink');
  if (existing.ok) {
    if (existing.stat.isSymbolicLink()) return failure('symlink');
    if (existing.stat.isDirectory()) return failure('escape');
  }
  const landed = await landingOf(root, target);
  if (!landed.ok) return landed;
  if (landed.target === rootRes.realRoot) return failure('escape');
  const landedInfo = await lstatSafe(landed.target);
  if (!landedInfo.ok && landedInfo.code === 'ELOOP') return failure('symlink');
  if (landedInfo.ok) {
    if (landedInfo.stat.isSymbolicLink()) return failure('symlink');
    if (landedInfo.stat.isDirectory()) return failure('escape');
  }
  return landed;
}

/**
 * Can this existing file be read via relative path `rel` inside `root`?
 * Absolute paths are rejected; internal symlinks resolving to a file inside
 * `root` are allowed and return `{ ok: true, real }`.
 */
export function canReadSync(root, rel) {
  if (typeof rel !== 'string' || rel === '' || isAbsolute(rel)) return failure('escape');
  const landed = landingOfSync(root, rel);
  if (!landed.ok) return landed;
  const info = statSafeSync(landed.target);
  if (info === null || !info.isFile()) return failure('missing');
  return { ok: true, real: landed.target };
}

export async function canRead(root, rel) {
  if (typeof rel !== 'string' || rel === '' || isAbsolute(rel)) return failure('escape');
  const landed = await landingOf(root, rel);
  if (!landed.ok) return landed;
  const info = await statSafe(landed.target);
  if (info === null || !info.isFile()) return failure('missing');
  return { ok: true, real: landed.target };
}

function formatWriteRefusal(reason, subject) {
  const label = subject || '目标';
  const why = reason === 'symlink'
    ? `${label} 经过符号链接落在允许范围之外`
    : reason === 'escape'
      ? `${label} 越出允许范围`
      : `${label} 的落点不存在`;
  return `${why}，拒绝写入`;
}

export function admitWriteSync(root, target, subject = '目标') {
  const landed = canWriteSync(root, target);
  if (landed.ok) return landed;
  return {
    ok: false,
    reason: landed.reason,
    status: statusForReason(landed.reason),
    error: formatWriteRefusal(landed.reason, subject),
  };
}

export async function admitWrite(root, target, subject = '目标') {
  const landed = await canWrite(root, target);
  if (landed.ok) return landed;
  return {
    ok: false,
    reason: landed.reason,
    status: statusForReason(landed.reason),
    error: formatWriteRefusal(landed.reason, subject),
  };
}

/**
 * 4-tier collision check between two paths under `root`:
 *   1. Lexical equality (after `path.resolve`)
 *   2. Case-folded lexical equality on darwin / win32
 *   3. Canonical `landingOf` equality (+ case-folded on darwin / win32)
 *   4. Same-inode (`dev` + `ino` via `lstat(..., { bigint: true })`) for hardlinks
 */
export function pathsCollideSync(root, pathA, pathB) {
  if (typeof pathA !== 'string' || typeof pathB !== 'string' || pathA === '' || pathB === '') {
    return false;
  }
  const base = typeof root === 'string' && root !== '' ? resolve(root) : null;
  const lexA = isAbsolute(pathA) ? resolve(pathA) : (base !== null ? resolve(base, pathA) : resolve(pathA));
  const lexB = isAbsolute(pathB) ? resolve(pathB) : (base !== null ? resolve(base, pathB) : resolve(pathB));
  if (lexA === lexB) return true;
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  if (caseInsensitive && lexA.toLowerCase() === lexB.toLowerCase()) return true;
  if (base === null) return false;
  const landA = landingOfSync(base, lexA);
  const landB = landingOfSync(base, lexB);
  if (!landA.ok || !landB.ok) return false;
  if (landA.target === landB.target) return true;
  if (caseInsensitive && landA.target.toLowerCase() === landB.target.toLowerCase()) return true;
  try {
    const stA = lstatSync(landA.target, { bigint: true });
    const stB = lstatSync(landB.target, { bigint: true });
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return false;
  }
}

export async function pathsCollide(root, pathA, pathB) {
  if (typeof pathA !== 'string' || typeof pathB !== 'string' || pathA === '' || pathB === '') {
    return false;
  }
  const base = typeof root === 'string' && root !== '' ? resolve(root) : null;
  const lexA = isAbsolute(pathA) ? resolve(pathA) : (base !== null ? resolve(base, pathA) : resolve(pathA));
  const lexB = isAbsolute(pathB) ? resolve(pathB) : (base !== null ? resolve(base, pathB) : resolve(pathB));
  if (lexA === lexB) return true;
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  if (caseInsensitive && lexA.toLowerCase() === lexB.toLowerCase()) return true;
  if (base === null) return false;
  const [landA, landB] = await Promise.all([landingOf(base, lexA), landingOf(base, lexB)]);
  if (!landA.ok || !landB.ok) return false;
  if (landA.target === landB.target) return true;
  if (caseInsensitive && landA.target.toLowerCase() === landB.target.toLowerCase()) return true;
  const [stA, stB] = await Promise.all([
    lstat(landA.target, { bigint: true }).catch(() => null),
    lstat(landB.target, { bigint: true }).catch(() => null),
  ]);
  return stA !== null && stB !== null && stA.dev === stB.dev && stA.ino === stB.ino;
}

/* -------------------------------------------------------------------------- */
/* 2. HTML Placeholder Injection                                              */
/* -------------------------------------------------------------------------- */

/**
 * Replace a placeholder marker inside an HTML document with a complete block
 * (e.g., `<script>...</script>`), tolerating all three placeholder shapes:
 *   1. `<script ... src="{{MARKER}}" ...></script>`
 *   2. `<script ...>{{MARKER}}</script>`
 *   3. bare `{{MARKER}}`
 *
 * Uses a single-pass replacement callback so `$&` / `$$` / `$1` sequences inside
 * `block` are never interpreted as regex replacement tokens and no residual
 * placeholder remains. When no marker is present, inserts `block` before
 * `</body>` (or appends at EOF if `</body>` is absent).
 */
export function injectBlock(html, marker, block) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const combined = new RegExp(
    `<[sS][cC][rR][iI][pP][tT]\\b[^>]*\\b[sS][rR][cC]\\s*=\\s*["']${escaped}["'][^>]*>\\s*<\\/[sS][cC][rR][iI][pP][tT]>`
    + `|<[sS][cC][rR][iI][pP][tT]\\b[^>]*>\\s*${escaped}\\s*<\\/[sS][cC][rR][iI][pP][tT]>`
    + `|${escaped}`,
    'g',
  );
  let matched = false;
  const replaced = html.replace(combined, () => {
    matched = true;
    return block;
  });
  if (matched) return replaced;
  const at = html.search(/<\/body\s*>/i);
  return at >= 0 ? html.slice(0, at) + block + '\n' + html.slice(at) : html + '\n' + block;
}

export const injectScript = injectBlock;

/* -------------------------------------------------------------------------- */
/* 3. Atomic File Write (sync + async)                                        */
/* -------------------------------------------------------------------------- */

/**
 * Write a complete file atomically: exclusive temp sibling (`wx`) + `fsync` +
 * atomic `rename`, preserving existing file mode and cleaning up temp files on
 * any write, sync, or rename error.
 */
export function atomicWriteSync(filePath, data) {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const existing = statSafeSync(filePath);
  const mode = existing !== null ? (existing.mode & 0o777) : 0o644;
  const temp = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', mode);
  let written = false;
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
    written = true;
  } finally {
    closeSync(fd);
    if (!written) {
      try { unlinkSync(temp); } catch { /* ignore cleanup error */ }
    }
  }
  try {
    renameSync(temp, filePath);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

export async function atomicWrite(filePath, data) {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const existing = await statSafe(filePath);
  const mode = existing !== null ? (existing.mode & 0o777) : 0o644;
  const temp = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', mode);
  let written = false;
  try {
    await handle.writeFile(data);
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
  try {
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export const writeFileAtomic = atomicWrite;

/* -------------------------------------------------------------------------- */
/* 4. Static Asset MIME Map                                                   */
/* -------------------------------------------------------------------------- */

/** Unified static asset MIME table shared by Local Host and Dock Host. */
export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
});

export function mimeForPath(filePath) {
  return MIME[extname(String(filePath)).toLowerCase()] ?? 'application/octet-stream';
}

/* -------------------------------------------------------------------------- */
/* 5. Bounded Raw Body Reader (Node IncomingMessage & Web Fetch Request)      */
/* -------------------------------------------------------------------------- */

function declaredContentLength(reqOrRequest) {
  const headers = reqOrRequest?.headers;
  const raw = typeof headers?.get === 'function'
    ? headers.get('content-length')
    : headers?.['content-length'];
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Read a request body (Node `http.IncomingMessage` / `Readable` OR Web Fetch
 * `Request`) while holding at most `limit` bytes.
 *
 * Refuses oversized `Content-Length` headers upfront before reading, and counts
 * streamed chunks on the fly so chunked or misdeclared bodies cannot exceed the
 * memory bound.
 *
 * @returns `Promise<{ tooLarge: false, bytes: Buffer } | { tooLarge: true, bytes: number }>`
 */
export async function readRawLimited(reqOrRequest, limit) {
  if (!Number.isFinite(limit) || limit < 0) {
    throw new RangeError(`Invalid byte limit: ${limit}`);
  }

  const declared = declaredContentLength(reqOrRequest);
  const isWebRequest = typeof reqOrRequest?.headers?.get === 'function'
    || typeof reqOrRequest?.body?.getReader === 'function';

  if (declared !== null && declared > limit) {
    if (isWebRequest) {
      await reqOrRequest?.body?.cancel?.().catch(() => {});
    } else if (typeof reqOrRequest?.resume === 'function') {
      reqOrRequest.resume();
    }
    return { tooLarge: true, bytes: declared };
  }

  if (isWebRequest) {
    const body = reqOrRequest?.body;
    if (body === null || body === undefined) {
      return { tooLarge: false, bytes: Buffer.alloc(0) };
    }
    const reader = body.getReader();
    const chunks = [];
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        received += buf.byteLength;
        if (received > limit) {
          await reader.cancel().catch(() => {});
          return { tooLarge: true, bytes: received };
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return { tooLarge: false, bytes: Buffer.concat(chunks) };
  }

  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    reqOrRequest.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (settled) {
        if (size > limit * 4) reqOrRequest.destroy?.();
        return;
      }
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        done({ tooLarge: true, bytes: size });
        return;
      }
      chunks.push(buf);
    });
    reqOrRequest.on('end', () => {
      if (!settled) {
        settled = true;
        done({ tooLarge: false, bytes: Buffer.concat(chunks) });
      }
    });
    reqOrRequest.on('error', (error) => {
      if (!settled) {
        settled = true;
        fail(error);
      }
    });
  });
}

export const readBodyLimited = readRawLimited;

/* -------------------------------------------------------------------------- */
/* 6. Host & Command Backend Build Fingerprint Tracker                        */
/* -------------------------------------------------------------------------- */

export const STALE_HOST_CODE = 'STALE_HOST_RESTART_REQUIRED';
export const STALE_HOST_REASON = '审阅底座或工作台代码已更新，当前宿主仍运行旧版本；请先重启侧栏/宿主再编辑，以免修改无法生效';

const SKIP_BACKEND_DIRS = new Set([
  'test',
  'tests',
  'evals',
  '__pycache__',
  'node_modules',
  'assets',
]);

const BACKEND_CODE_EXTS = new Set(['.mjs', '.js', '.cjs', '.py']);

function resolveReadOnlyRule(backendSpec) {
  if (backendSpec === null || typeof backendSpec !== 'object' || Array.isArray(backendSpec)) return null;
  const raw = Object.hasOwn(backendSpec, 'read_only_commands')
    ? backendSpec.read_only_commands
    : (Object.hasOwn(backendSpec, 'readOnlyCommands') ? backendSpec.readOnlyCommands : null);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.keys) || raw.keys.length === 0 || !Array.isArray(raw.values) || raw.values.length === 0) {
    return null;
  }
  const keys = [];
  for (const key of raw.keys) {
    if (typeof key !== 'string' || key === '') return null;
    keys.push(key);
  }
  const values = new Set();
  for (const val of raw.values) {
    if (typeof val !== 'string' || val === '') return null;
    values.add(val);
  }
  return { keys, values };
}

export function isReadOnlyCommandPayload(payload, backendSpec) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const rule = resolveReadOnlyRule(backendSpec);
  if (rule === null) return false;
  let matched = 0;
  for (const key of rule.keys) {
    if (Object.hasOwn(payload, key) && payload[key] !== undefined) {
      const val = payload[key];
      if (typeof val !== 'string' || val === '' || !rule.values.has(val)) return false;
      matched += 1;
    }
  }
  return matched > 0;
}

export function staleHostFailure(status) {
  return {
    ok: false,
    code: STALE_HOST_CODE,
    staleHost: true,
    loadedBuildHash: status?.loadedBuildHash ?? '',
    diskBuildHash: status?.diskBuildHash ?? '',
    error: status?.staleReason || STALE_HOST_REASON,
  };
}

function collectBackendCodeFilesSync(manifestPath, entryPath) {
  const realManifest = realpathSync(manifestPath);
  const realEntry = realpathSync(entryPath);
  const skillRoot = dirname(realManifest);
  const entryDir = dirname(realEntry);
  const files = new Set([realManifest, realEntry]);
  const watchedDirs = [];

  for (const dirPath of [entryDir, join(entryDir, 'lib')]) {
    if (!inside(skillRoot, dirPath)) continue;
    const dirStat = statSafeSync(dirPath);
    if (dirStat === null || !dirStat.isDirectory()) {
      watchedDirs.push({ path: dirPath, mtimeMs: -1, ctimeMs: -1 });
      continue;
    }
    watchedDirs.push({ path: dirPath, mtimeMs: dirStat.mtimeMs, ctimeMs: dirStat.ctimeMs });
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_BACKEND_DIRS.has(entry.name)) continue;
      if (!BACKEND_CODE_EXTS.has(extname(entry.name).toLowerCase())) continue;
      const candidate = join(dirPath, entry.name);
      try {
        const realFile = realpathSync(candidate);
        if (inside(skillRoot, realFile) && statSafeSync(realFile)?.isFile()) {
          files.add(realFile);
        }
      } catch { /* ignore transient or broken entry */ }
    }
  }

  return {
    realManifest,
    realEntry,
    files: [...files].sort(),
    watchedDirs,
  };
}

export function createBuildFingerprintTracker() {
  const fileDigestCache = new Map();
  const pinnedSlots = new Map();
  const pinnedBackends = new Map();
  const compositeLoadedCache = new Map();

  function diskFileHashSync(filePath) {
    const st = statSafeSync(filePath);
    if (st === null || !st.isFile()) {
      fileDigestCache.delete(filePath);
      return 'missing';
    }
    const cached = fileDigestCache.get(filePath);
    if (
      cached !== undefined
      && cached.mtimeMs === st.mtimeMs
      && cached.ctimeMs === st.ctimeMs
      && cached.size === st.size
      && cached.ino === st.ino
    ) {
      return cached.hash;
    }
    try {
      const hash = createHash('sha256').update(readFileSync(filePath)).digest('hex');
      fileDigestCache.set(filePath, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        size: st.size,
        ino: st.ino,
        hash,
      });
      return hash;
    } catch {
      fileDigestCache.delete(filePath);
      return 'missing';
    }
  }

  function pinFile(filePath, { key = '', loadedHash = '', base = true } = {}) {
    if (typeof filePath !== 'string' || filePath === '') return null;
    let real;
    try {
      real = realpathSync(filePath);
    } catch {
      if (!loadedHash) return null;
      real = resolve(filePath);
    }
    const slotKey = typeof key === 'string' && key !== '' ? key : real;
    const existing = pinnedSlots.get(slotKey);
    if (existing !== undefined) return existing;
    const initialHash = typeof loadedHash === 'string' && loadedHash !== ''
      ? loadedHash
      : diskFileHashSync(real);
    if (initialHash === 'missing' && !loadedHash) return null;
    const record = {
      key: slotKey,
      diskPath: real,
      loadedHash: initialHash,
      base: base !== false,
    };
    pinnedSlots.set(slotKey, record);
    if (record.base) compositeLoadedCache.clear();
    return record;
  }

  function pinFiles(filePaths, options) {
    const out = [];
    for (const filePath of Array.isArray(filePaths) ? filePaths : []) {
      const rec = pinFile(filePath, options);
      if (rec !== null) out.push(rec);
    }
    return out;
  }

  function pinBackend(scopeKey, { manifestPath, entryPath } = {}) {
    if (typeof scopeKey !== 'string' || scopeKey === '') return null;
    const existing = pinnedBackends.get(scopeKey);
    if (existing !== undefined) return existing;
    if (typeof manifestPath !== 'string' || typeof entryPath !== 'string') return null;
    let collected;
    try {
      collected = collectBackendCodeFilesSync(manifestPath, entryPath);
    } catch {
      return null;
    }
    const loadedMap = new Map();
    for (const file of collected.files) {
      loadedMap.set(file, diskFileHashSync(file));
    }
    const record = {
      scopeKey,
      manifestPath: collected.realManifest,
      entryPath: collected.realEntry,
      loadedFiles: collected.files,
      loadedMap,
      currentFiles: collected.files,
      watchedDirs: collected.watchedDirs,
    };
    pinnedBackends.set(scopeKey, record);
    return record;
  }

  function refreshBackendFilesIfDirsMoved(backend) {
    let dirMoved = false;
    for (const dirInfo of backend.watchedDirs) {
      const st = statSafeSync(dirInfo.path);
      const mtimeMs = st !== null && st.isDirectory() ? st.mtimeMs : -1;
      const ctimeMs = st !== null && st.isDirectory() ? st.ctimeMs : -1;
      if (mtimeMs !== dirInfo.mtimeMs || ctimeMs !== dirInfo.ctimeMs) {
        dirMoved = true;
        break;
      }
    }
    if (!dirMoved) return true;
    try {
      const collected = collectBackendCodeFilesSync(backend.manifestPath, backend.entryPath);
      backend.currentFiles = collected.files;
      backend.watchedDirs = collected.watchedDirs;
      return true;
    } catch {
      backend.currentFiles = [];
      return false;
    }
  }

  function computeLoadedComposite(slots, backends) {
    const hash = createHash('sha256');
    for (const slot of slots) {
      hash.update(`slot\0${slot.key}\0${slot.loadedHash}\n`);
    }
    for (const backend of backends) {
      hash.update(`backend\0${backend.scopeKey}\0${backend.manifestPath}\0${backend.entryPath}\n`);
      for (const file of backend.loadedFiles) {
        hash.update(`bfile\0${backend.scopeKey}\0${file}\0${backend.loadedMap.get(file)}\n`);
      }
    }
    return hash.digest('hex');
  }

  function check({ extraKeys = [], backendScopes = [], resolveCurrentBackend = null } = {}) {
    const slotMap = new Map();
    for (const slot of pinnedSlots.values()) {
      if (slot.base) slotMap.set(slot.key, slot);
    }
    for (const extraKey of Array.isArray(extraKeys) ? extraKeys : []) {
      const slot = pinnedSlots.get(extraKey);
      if (slot !== undefined) slotMap.set(slot.key, slot);
    }
    const slots = [...slotMap.values()].sort((a, b) => a.key.localeCompare(b.key));

    const backendMap = new Map();
    for (const scopeKey of Array.isArray(backendScopes) ? backendScopes : []) {
      const backend = pinnedBackends.get(scopeKey);
      if (backend !== undefined) backendMap.set(scopeKey, backend);
    }
    const backends = [...backendMap.values()].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey));

    const cacheKey = `${slots.map((s) => s.key).join('\0')}\x01${backends.map((b) => b.scopeKey).join('\0')}`;
    let loadedBuildHash = compositeLoadedCache.get(cacheKey);
    if (loadedBuildHash === undefined) {
      loadedBuildHash = computeLoadedComposite(slots, backends);
      compositeLoadedCache.set(cacheKey, loadedBuildHash);
    }

    let drifted = false;
    const diskSlotHashes = new Map();
    for (const slot of slots) {
      const currentHash = diskFileHashSync(slot.diskPath);
      diskSlotHashes.set(slot.key, currentHash);
      if (currentHash !== slot.loadedHash) drifted = true;
    }

    const diskBackendState = new Map();
    for (const backend of backends) {
      let liveManifestPath = backend.manifestPath;
      let liveEntryPath = backend.entryPath;
      let backendOk = true;
      if (typeof resolveCurrentBackend === 'function') {
        const live = resolveCurrentBackend(backend.scopeKey);
        if (!live) {
          backendOk = false;
          liveManifestPath = 'missing';
          liveEntryPath = 'missing';
          drifted = true;
        } else {
          liveManifestPath = live.manifestPath ?? live.manifest ?? backend.manifestPath;
          liveEntryPath = live.entryPath ?? live.entry ?? backend.entryPath;
          if (liveManifestPath !== backend.manifestPath || liveEntryPath !== backend.entryPath) {
            drifted = true;
          }
        }
      }
      const filesMap = new Map();
      if (backendOk && liveManifestPath === backend.manifestPath && liveEntryPath === backend.entryPath) {
        const ok = refreshBackendFilesIfDirsMoved(backend);
        if (!ok || backend.currentFiles.length !== backend.loadedMap.size) drifted = true;
        for (const file of backend.currentFiles) {
          const h = diskFileHashSync(file);
          filesMap.set(file, h);
          if (!backend.loadedMap.has(file) || backend.loadedMap.get(file) !== h) {
            drifted = true;
          }
        }
      } else if (backendOk) {
        try {
          const collected = collectBackendCodeFilesSync(liveManifestPath, liveEntryPath);
          for (const file of collected.files) {
            filesMap.set(file, diskFileHashSync(file));
          }
        } catch {
          drifted = true;
        }
      }
      diskBackendState.set(backend.scopeKey, { liveManifestPath, liveEntryPath, filesMap });
    }

    if (!drifted) {
      return {
        staleHost: false,
        loadedBuildHash,
        diskBuildHash: loadedBuildHash,
        staleReason: '',
      };
    }

    const diskHash = createHash('sha256');
    for (const slot of slots) {
      diskHash.update(`slot\0${slot.key}\0${diskSlotHashes.get(slot.key)}\n`);
    }
    for (const backend of backends) {
      const state = diskBackendState.get(backend.scopeKey);
      diskHash.update(`backend\0${backend.scopeKey}\0${state.liveManifestPath}\0${state.liveEntryPath}\n`);
      for (const file of [...state.filesMap.keys()].sort()) {
        diskHash.update(`bfile\0${backend.scopeKey}\0${file}\0${state.filesMap.get(file)}\n`);
      }
    }
    let diskBuildHash = diskHash.digest('hex');
    if (diskBuildHash === loadedBuildHash) {
      diskBuildHash = createHash('sha256').update(`drifted:${loadedBuildHash}`).digest('hex');
    }

    return {
      staleHost: true,
      loadedBuildHash,
      diskBuildHash,
      staleReason: STALE_HOST_REASON,
    };
  }

  return {
    pinFile,
    pinFiles,
    pinBackend,
    check,
    diskFileHashSync,
  };
}
