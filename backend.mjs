import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, open as openFile, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TextDecoder } from 'node:util';
import { devNull, homedir } from 'node:os';

const execFileAsync = promisify(execFile);
const MAX_LIMIT = 16 * 1024 * 1024;
const BLOCKED_DIRS = new Set([
  '.git', 'node_modules', '.ssh', '.gnupg', '.aws', '.azure', '.kube',
  '.config', '.cache', '.local', '.npm', '.docker', '.dsh', '.cursor', '.claude', '.codex',
  'proc', 'sys', 'dev', 'etc', 'system', 'windows', 'program files', 'program files (x86)',
  '$recycle.bin', 'system volume information',
]);

/** Printable terminal text. Raw filenames must remain separate navigation identifiers. */
export function sanitizeDisplay(value) {
  return String(value ?? '').replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    character => {
      const code = character.charCodeAt(0);
      return code <= 255 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    },
  );
}

function pathParts(relative, allowEmpty = true) {
  if (typeof relative !== 'string') throw new Error('Path must be a relative string');
  if (relative.includes('\0')) throw new Error('Path must not contain NUL');
  if (relative.length > 32768) throw new Error('Path is too long');
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative) || /^[a-z]:/i.test(relative)) {
    throw new Error('Absolute paths are not allowed; create a reader for a different root');
  }
  const parts = relative.split('/');
  if (parts.includes('..')) throw new Error('Path traversal (..) is not allowed');
  const normalized = parts.filter(part => part && part !== '.');
  if (!allowEmpty && !normalized.length) throw new Error('A file path is required');
  return normalized;
}

/** Lexical sensitivity check, also suitable for filtering frontend entries. */
export function blockedPath(relative) {
  try {
    return pathParts(relative).some(part => {
      const name = part.toLowerCase();
      return BLOCKED_DIRS.has(name)
        || /^\.env/.test(name)
        || /^\.?credentials(?:$|[._-])/.test(name)
        || /^\.?secrets?(?:$|[._-])/.test(name)
        || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])/.test(name)
        || /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/.test(name)
        || /^(?:\.netrc|\.npmrc|\.pypirc|authorized_keys|known_hosts|private[-_]?key)(?:$|[._-])/.test(name);
    });
  } catch {
    return true;
  }
}

function contained(root, target) {
  const relative = path.relative(root, target);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalRoot(root) {
  if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('Reader root must be a nonempty directory path');
  try {
    const canonical = realpathSync(root);
    if (canonical === path.parse(canonical).root || canonical.split(path.sep).some(part => BLOCKED_DIRS.has(part.toLowerCase())) || blockedPath(path.basename(canonical))) {
      throw new Error('Sensitive or system reader root is blocked');
    }
    if (!statSync(canonical).isDirectory()) throw new Error('Reader root is not a directory');
    return canonical;
  } catch (error) {
    throw new Error(`Cannot establish reader root: ${sanitizeDisplay(error.message)}`, { cause: error });
  }
}

/** Resolve inside a real root; never follow any symlink. Only a missing final leaf may be permitted. */
export async function safePath(root, relative = '', { allowMissingLeaf = false } = {}) {
  const parts = pathParts(relative);
  if (blockedPath(relative)) throw new Error('Sensitive or system path is blocked');
  let base;
  try { base = await realpath(root); }
  catch (error) { throw new Error(`Reader root is unavailable (${error.code || 'error'})`, { cause: error }); }
  if (base === path.parse(base).root || base.split(path.sep).some(part => BLOCKED_DIRS.has(part.toLowerCase())) || blockedPath(path.basename(base))) {
    throw new Error('Sensitive or system reader root is blocked');
  }
  if (base !== path.resolve(root)) throw new Error('Reader root changed or is not canonical');
  let target = base;
  for (let index = 0; index < parts.length; index += 1) {
    target = path.join(target, parts[index]);
    if (!contained(base, target)) throw new Error('Path escapes reader root');
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (allowMissingLeaf && index === parts.length - 1 && error.code === 'ENOENT') return target;
      throw new Error(`Cannot access path: ${sanitizeDisplay(parts.slice(0, index + 1).join('/'))} (${error.code || 'error'})`, { cause: error });
    }
    if (info.isSymbolicLink()) throw new Error('Symbolic links are not allowed');
    if (index < parts.length - 1 && !info.isDirectory()) throw new Error('Parent path is not a directory');
    const resolved = await realpath(target);
    if (resolved !== target || !contained(base, resolved)) throw new Error('Path changed or escapes reader root');
  }
  return target;
}

function relativeTo(root, target) {
  return path.relative(root, target).split(path.sep).join('/');
}

function positiveLimit(value, name, maximum = MAX_LIMIT) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  return value;
}

function modeValue(mode) {
  if (!['working', 'staged', 'commit'].includes(mode)) throw new Error('Mode must be working, staged, or commit');
  return mode;
}

function displayFields(relative) {
  return { path: relative, relative, displayPath: sanitizeDisplay(relative) };
}

/** Parse porcelain v1 -z: rename/copy destination comes before its separate source token. */
export function parsePorcelain(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output);
  if (!text) return [];
  if (!text.endsWith('\0')) throw new Error('Incomplete Git status output');
  const tokens = text.split('\0');
  tokens.pop();
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const record = tokens[index];
    if (record.length < 4 || record[2] !== ' ' || !/^[ MADRCU?!]{2}$/.test(record.slice(0, 2))) throw new Error('Malformed Git status output');
    const status = record.slice(0, 2);
    const entry = { ...displayFields(record.slice(3)), status, indexStatus: status[0], workingStatus: status[1] };
    if (/[RC]/.test(status)) {
      const source = tokens[++index];
      if (!source) throw new Error('Incomplete Git rename output');
      entry.oldPath = source;
      entry.originalPath = source;
      entry.displayOldPath = sanitizeDisplay(source);
    }
    entries.push(entry);
  }
  return entries;
}

function parseNameStatus(output) {
  const text = output.toString('utf8');
  if (!text) return [];
  if (!text.endsWith('\0')) throw new Error('Incomplete Git commit change output');
  const tokens = text.split('\0');
  tokens.pop();
  const entries = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!/^[ACDMRTUXB](?:\d+)?$/.test(status)) throw new Error('Malformed Git commit change output');
    const first = tokens[index++];
    if (!first) throw new Error('Incomplete Git commit change path');
    let relative = first;
    let oldPath;
    if (/^[RC]/.test(status)) {
      oldPath = first;
      relative = tokens[index++];
      if (!relative) throw new Error('Incomplete Git commit rename output');
    }
    entries.push({
      ...displayFields(relative), status, indexStatus: status[0], workingStatus: ' ',
      ...(oldPath ? { oldPath, originalPath: oldPath, displayOldPath: sanitizeDisplay(oldPath) } : {}),
    });
  }
  return entries;
}

function gitEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_') && !['PAGER', 'SSH_ASKPASS'].includes(key)) env[key] = value;
  }
  return {
    ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull, GIT_PAGER: 'cat', GIT_LITERAL_PATHSPECS: '1',
    LC_ALL: 'C',
  };
}

const GIT_PREFIX = [
  '--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=', '-c', 'color.ui=false', '-c', 'core.quotePath=true',
  '-c', `core.hooksPath=${devNull}`, '-c', 'credential.helper=',
];
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-color', '--relative'];

// The installed manual is a single-file UI preview, never a navigable reader root.
const profile = process.env.DSH_PROFILE_DIR || path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'profiles', 'dsh-tui');
const guideDir = path.resolve(profile, 'node_modules/@deepseek-harness-tui/dsh-tui/guide/dsh-tui-guide');

export function isTuiGuide(absolute) {
  const name = path.basename(absolute);
  return absolute === path.join(guideDir, name) && /^[a-z0-9_-]+(?:\.en)?\.md$/i.test(name) && !blockedPath(name);
}

export async function readTuiGuide(absolute) {
  if (!isTuiGuide(absolute)) throw new Error('Not an installed TUI guide');
  async function check() {
    if (await realpath(absolute) !== absolute) throw new Error('Symbolic links are not allowed');
  }
  await check();
  return readPreview(absolute, path.basename(absolute), 131072, check);
}

async function readPreview(target, relative, maxBytes, check) {
  let handle;
  try {
    handle = await openFile(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Preview path is not a regular file');
    await check();
    const current = await lstat(target);
    if (current.dev !== info.dev || current.ino !== info.ino) throw new Error('File changed during preview');
    const bytes = Buffer.alloc(maxBytes + 1);
    let count = 0;
    while (count < bytes.length) {
      const result = await handle.read(bytes, count, bytes.length - count, count);
      if (!result.bytesRead) break;
      count += result.bytesRead;
    }
    await check();
    const truncated = count > maxBytes || info.size > maxBytes;
    const sample = bytes.subarray(0, count);
    let controls = 0;
    for (const byte of sample) {
      if ((byte < 32 && ![9, 10, 13, 27].includes(byte)) || byte === 127) controls += 1;
    }
    let binary = sample.includes(0) || (sample.length > 0 && controls / sample.length > 0.3);
    let text = '';
    if (!binary) {
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, Math.min(count, maxBytes)), { stream: truncated });
      } catch { binary = true; }
    }
    return { path: target, relative, text: binary ? '' : sanitizeDisplay(text), size: info.size, truncated, binary };
  } catch (error) {
    throw new Error(`Cannot preview ${sanitizeDisplay(relative)}: ${sanitizeDisplay(error.message)}`, { cause: error });
  } finally { await handle?.close(); }
}

/** Synchronous factory, asynchronous operations. The supplied repository is never modified. */
export function createReader({ root, maxEntries = 300, maxBytes = 131072, maxDiffBytes = 262144, gitRunner } = {}) {
  const base = canonicalRoot(root);
  positiveLimit(maxEntries, 'maxEntries', 10000);
  positiveLimit(maxBytes, 'maxBytes');
  positiveLimit(maxDiffBytes, 'maxDiffBytes');
  if (gitRunner !== undefined && typeof gitRunner !== 'function') throw new Error('gitRunner must be a function');
  const runner = gitRunner ?? ((argv, options) => execFileAsync('git', argv, options));

  async function git(args, { diffOutput = false } = {}) {
    const maxBuffer = diffOutput ? maxDiffBytes + 1 : Math.min(MAX_LIMIT, Math.max(1048576, maxEntries * 8192));
    const options = { cwd: base, env: gitEnvironment(), timeout: 10000, maxBuffer, encoding: 'buffer', windowsHide: true };
    let output;
    let limited = false;
    try {
      const result = await runner([...GIT_PREFIX, ...args], options);
      output = result?.stdout ?? result;
      if (!(typeof output === 'string' || Buffer.isBuffer(output))) throw new Error('gitRunner must return stdout or {stdout, stderr}');
    } catch (error) {
      if (diffOutput && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout !== undefined) {
        output = error.stdout;
        limited = true;
      } else {
        const reason = error.killed ? 'timed out or terminated' : (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output exceeded safe limit' : sanitizeDisplay(error.stderr ? String(error.stderr).trim().slice(0, 400) : error.message));
        throw new Error(`Git ${args[0]} failed: ${reason}`, { cause: error });
      }
    }
    const buffer = Buffer.isBuffer(output) ? output : Buffer.from(output);
    if (!diffOutput && buffer.length > maxBuffer) throw new Error(`Git ${args[0]} output exceeded safe limit`);
    return { buffer: diffOutput ? buffer.subarray(0, maxDiffBytes) : buffer, truncated: limited || (diffOutput && buffer.length > maxDiffBytes) };
  }

  async function resolveCommit(ref) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.includes('\0') || ref.length > 1024) throw new Error('Commit ref must be nonempty, non-option text without NUL');
    const { buffer } = await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    const hash = buffer.toString('utf8').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new Error('Git returned an invalid commit hash');
    return hash;
  }

  async function commitBase(ref) {
    const hash = await resolveCommit(ref);
    const { buffer } = await git(['rev-list', '--parents', '-n', '1', hash, '--']);
    const hashes = buffer.toString('utf8').trim().split(/\s+/);
    if (hashes[0] !== hash || hashes.some(value => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value))) throw new Error('Git returned invalid parent hashes');
    return { hash, parent: hashes[1] ?? null };
  }

  let statusPrefix;
  async function status() {
    // Porcelain always reports repository-root paths, even when this reader is rooted in a subtree.
    if (statusPrefix === undefined) {
      const { buffer } = await git(['rev-parse', '--show-prefix']);
      const value = buffer.toString('utf8');
      if (!value.endsWith('\n')) throw new Error('Git returned an invalid repository prefix');
      const prefix = value.slice(0, -1);
      pathParts(prefix);
      if (prefix && !prefix.endsWith('/')) throw new Error('Git returned an invalid repository prefix');
      statusPrefix = prefix;
    }
    const { buffer } = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--', '.']);
    return parsePorcelain(buffer).filter(entry => entry.relative.startsWith(statusPrefix)
      && (!entry.oldPath || entry.oldPath.startsWith(statusPrefix))).map(entry => {
      const relative = entry.relative.slice(statusPrefix.length);
      const oldPath = entry.oldPath?.slice(statusPrefix.length);
      return { ...entry, ...displayFields(relative), ...(oldPath ? { oldPath, originalPath: oldPath, displayOldPath: sanitizeDisplay(oldPath) } : {}) };
    });
  }

  async function list(relative = '') {
    const target = await safePath(base, relative);
    const info = await lstat(target);
    if (!info.isDirectory()) throw new Error('Listing path is not a directory');
    const directory = await opendir(target);
    const entries = [];
    let scanned = 0;
    let truncated = false;
    let blocked = 0;
    // Bound both memory and work; directories sort first within this bounded first-level scan.
    const scanLimit = Math.max(1000, maxEntries * 8);
    try {
      for await (const item of directory) {
        if (scanned++ >= scanLimit) { truncated = true; break; }
        const child = relativeTo(base, path.join(target, item.name));
        if (blockedPath(child) || item.isSymbolicLink()) { blocked += 1; continue; }
        let checked;
        try {
          const absolute = await safePath(base, child);
          checked = await lstat(absolute);
        } catch { blocked += 1; continue; }
        if (!checked.isDirectory() && !checked.isFile()) { blocked += 1; continue; }
        const isDirectory = checked.isDirectory();
        entries.push({
          ...displayFields(child), name: item.name, displayName: sanitizeDisplay(item.name),
          type: isDirectory ? 'directory' : 'file', directory: isDirectory, size: checked.size,
        });
      }
    } finally {
      // for-await normally closes it, including an early break.
      if (!directory.closed) await directory.close().catch(error => { if (error.code !== 'ERR_DIR_CLOSED') throw error; });
    }
    await safePath(base, relative);
    entries.sort((left, right) => Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name));
    return { path: target, relative: relativeTo(base, target), entries: entries.slice(0, maxEntries), truncated: truncated || entries.length > maxEntries, blocked, scanned: Math.min(scanned, scanLimit) };
  }

  async function read(relative) {
    pathParts(relative, false);
    const target = await safePath(base, relative);
    return readPreview(target, relativeTo(base, target), maxBytes, () => safePath(base, relative));
  }

  async function allowedEntry(entry) {
    if (blockedPath(entry.relative) || (entry.oldPath && blockedPath(entry.oldPath))) return false;
    try {
      await safePath(base, entry.relative, { allowMissingLeaf: true });
      if (entry.oldPath) await safePath(base, entry.oldPath, { allowMissingLeaf: true });
      return true;
    } catch { return false; }
  }

  async function changes(mode = 'working', ref = 'HEAD') {
    modeValue(mode);
    let entries;
    let hash;
    let parent;
    if (mode === 'commit') {
      ({ hash, parent } = await commitBase(ref));
      const revisionArgs = parent ? [parent, hash] : ['--root', hash];
      const { buffer } = await git(['diff-tree', '--no-commit-id', '--name-status', '-z', '-r', '-M', ...DIFF_FLAGS, ...revisionArgs, '--']);
      entries = parseNameStatus(buffer);
    } else {
      entries = (await status()).filter(entry => mode === 'working'
        ? entry.status === '??' || (entry.workingStatus !== ' ' && entry.status !== '!!')
        : entry.indexStatus !== ' ' && !['??', '!!'].includes(entry.status));
    }
    const safe = [];
    let blocked = 0;
    for (const entry of entries) {
      if (await allowedEntry(entry)) safe.push(entry); else blocked += 1;
    }
    return { mode, ref: hash ?? null, parent: parent ?? null, entries: safe.slice(0, maxEntries), truncated: safe.length > maxEntries, blocked };
  }

  function diffText(buffer, truncated) {
    const decoded = new TextDecoder('utf-8').decode(buffer, { stream: truncated });
    const binary = buffer.includes(0) || /^(?:Binary files |GIT binary patch)/m.test(decoded);
    const display = Buffer.from(sanitizeDisplay(decoded));
    const limited = truncated || display.length > maxDiffBytes;
    const text = new TextDecoder('utf-8').decode(display.subarray(0, maxDiffBytes), { stream: limited });
    return { text, binary, truncated: limited };
  }

  async function diff({ mode = 'working', path: relative, ref = 'HEAD' } = {}) {
    modeValue(mode);
    pathParts(relative, false);
    const target = await safePath(base, relative, { allowMissingLeaf: true });
    const normalized = relativeTo(base, target);
    let hash;
    let parent;
    let args;
    if (mode === 'commit') {
      ({ hash, parent } = await commitBase(ref));
      args = parent
        ? ['diff', ...DIFF_FLAGS, '--no-renames', parent, hash, '--', normalized]
        : ['diff-tree', '--root', '--no-commit-id', '-r', '-p', ...DIFF_FLAGS, '--no-renames', hash, '--', normalized];
    } else {
      const entries = await status();
      const entry = entries.find(item => item.relative === normalized);
      if (entry?.oldPath) await safePath(base, entry.oldPath, { allowMissingLeaf: true });
      if (mode === 'working' && entry?.status === '??') {
        const preview = await read(normalized);
        const label = JSON.stringify(`b/${normalized}`);
        const lines = preview.text ? preview.text.split('\n') : [];
        const finalNewline = preview.text.endsWith('\n');
        if (finalNewline) lines.pop();
        let text = preview.binary
          ? `Binary untracked file ${label}\n`
          : `diff --git ${JSON.stringify(`a/${normalized}`)} ${label}\nnew file mode 100644\n--- /dev/null\n+++ ${label}\n${lines.length ? `@@ -0,0 +1,${lines.length} @@\n` : ''}${lines.map(line => `+${line}`).join('\n')}${lines.length ? '\n' : ''}${!finalNewline && lines.length && !preview.truncated ? '\\ No newline at end of file\n' : ''}`;
        const buffer = Buffer.from(text);
        const truncated = preview.truncated || buffer.length > maxDiffBytes;
        text = new TextDecoder('utf-8').decode(buffer.subarray(0, maxDiffBytes), { stream: truncated });
        return { ...displayFields(normalized), mode, ref: null, parent: null, text: sanitizeDisplay(text), truncated, binary: preview.binary, untracked: true, size: preview.size };
      }
      args = ['diff', ...DIFF_FLAGS, '--no-renames', ...(mode === 'staged' ? ['--cached'] : []), '--', normalized];
    }
    const result = await git(args, { diffOutput: true });
    await safePath(base, normalized, { allowMissingLeaf: true });
    return { ...displayFields(normalized), mode, ref: hash ?? null, parent: parent ?? null, ...diffText(result.buffer, result.truncated), untracked: false };
  }

  async function commits(limit = 20) {
    positiveLimit(limit, 'Commit limit', 1000);
    const { buffer } = await git(['log', '--first-parent', '-z', `-n${limit + 1}`, '--format=%H%x00%h%x00%an%x00%aI%x00%s', 'HEAD', '--']);
    const fields = buffer.toString('utf8').split('\0');
    if (fields.at(-1) === '') fields.pop();
    if (fields.length % 5) throw new Error('Malformed Git commit list output');
    const entries = [];
    for (let index = 0; index < fields.length; index += 5) {
      const [hash, shortHash, author, date, subject] = fields.slice(index, index + 5);
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new Error('Git returned an invalid commit hash');
      entries.push({ hash, shortHash: sanitizeDisplay(shortHash), author: sanitizeDisplay(author), date: sanitizeDisplay(date), subject: sanitizeDisplay(subject) });
    }
    return { commits: entries.slice(0, limit), truncated: entries.length > limit };
  }

  // No other operation calls this. argv is always a canonical absolute filename, never a shell command.
  async function open(relative) {
    pathParts(relative, false);
    const target = await safePath(base, relative);
    const info = await lstat(target);
    if (!info.isFile() && !info.isDirectory()) throw new Error('Open path must be a file or directory');
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
    if (!command) throw new Error(`External open is unsupported on ${process.platform}`);
    try {
      await execFileAsync(command, [target], { timeout: 10000, maxBuffer: 65536, windowsHide: true });
      return { opened: true, path: target, relative: relativeTo(base, target) };
    } catch (error) {
      throw new Error(`External open failed: ${sanitizeDisplay(error.message)}`, { cause: error });
    }
  }

  return Object.freeze({ root: base, list, read, changes, diff, commits, open });
}
