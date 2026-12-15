import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { createReader, safePath, blockedPath, sanitizeDisplay, parsePorcelain } from './backend.mjs';

const ownedPrefix = 'dsh-reader-owned-';
const tempBase = await realpath('/tmp');
const owned = await mkdtemp(path.join(tempBase, ownedPrefix));
const canonicalOwned = await realpath(owned);
const root = path.join(canonicalOwned, 'repo');
const checks = [];
let realEvidence;

async function check(label, callback) {
  await callback();
  checks.push(label);
}

const HASH = 'a'.repeat(40);
const PARENT = 'c'.repeat(40);
const SECOND_PARENT = 'd'.repeat(40);
const ROOT_HASH = 'b'.repeat(40);
const unusual = 'rename \tline\n"quote"\\slash\x1b[31m.txt';
const oldName = 'old \n"name"\\file.txt';
const porcelain = [
  ' M plain.txt', 'M  staged.txt', 'MM both.txt', '?? new.txt',
  `R  ${unusual}`, oldName, ' D deleted.txt',
  ' M .env', ' M link-out', ' M .git/config',
].join('\0') + '\0';
const commands = new Set(['status', 'rev-parse', 'rev-list', 'diff-tree', 'diff', 'log']);
const calls = [];
let longDiff = false;

async function fakeGit(argv, options) {
  const commandIndex = argv.findIndex(value => commands.has(value));
  assert.ok(commandIndex >= 0, 'Only the documented read-only command set is allowed');
  const args = argv.slice(commandIndex);
  calls.push({ argv, args, options });
  switch (args[0]) {
    case 'status': return { stdout: Buffer.from(porcelain) };
    case 'rev-parse': return { stdout: Buffer.from(args.includes('--show-prefix') ? '\n' : `${args.at(-1) === 'root^{commit}' ? ROOT_HASH : HASH}\n`) };
    case 'rev-list': {
      const hash = args[4];
      return { stdout: Buffer.from(hash === ROOT_HASH ? `${ROOT_HASH}\n` : `${HASH} ${PARENT} ${SECOND_PARENT}\n`) };
    }
    case 'diff-tree':
      if (args.includes('--name-status')) return { stdout: Buffer.from(`M\0plain.txt\0R100\0${oldName}\0${unusual}\0D\0deleted.txt\0M\0.env\0`) };
      return { stdout: Buffer.from('diff --git a/plain.txt b/plain.txt\n+root content\n') };
    case 'diff': return { stdout: Buffer.from(longDiff ? 'x'.repeat(1200) : 'diff --git a/plain.txt b/plain.txt\n+safe\x1b[31m\x07\rtext\n') };
    case 'log': return { stdout: Buffer.from([
      HASH, 'aaaaaaa', 'author\x1b[31m', '2026-12-14T12:00:00+08:00', 'subject\x07',
      PARENT, 'ccccccc', 'author', '2026-12-13T12:00:00+08:00', 'older',
    ].join('\0') + '\0') };
    default: throw new Error('Unexpected Git command');
  }
}

try {
  await mkdir(root);
  await mkdir(path.join(root, 'sub'));
  await mkdir(path.join(root, '.git'));
  await mkdir(path.join(root, '.dsh'));
  await mkdir(path.join(root, 'node_modules'));
  await writeFile(path.join(root, 'plain.txt'), 'ordinary text\n');
  await writeFile(path.join(root, 'staged.txt'), 'staged\n');
  await writeFile(path.join(root, 'both.txt'), 'both\n');
  await writeFile(path.join(root, 'new.txt'), 'new line one\nnew line two\n');
  await writeFile(path.join(root, unusual), 'renamed\n');
  await writeFile(path.join(root, 'sub', 'nested.txt'), 'nested\n');
  await writeFile(path.join(root, '.env'), 'DO_NOT_PRINT=private\n');
  await writeFile(path.join(root, '.credentials'), 'DO_NOT_PRINT\n');
  await writeFile(path.join(root, 'private.pem'), 'DO_NOT_PRINT\n');
  await writeFile(path.join(root, '.git', 'config'), 'DO_NOT_PRINT\n');
  await writeFile(path.join(root, 'binary.bin'), Buffer.from([65, 0, 66, 255]));
  await writeFile(path.join(root, 'invalid.bin'), Buffer.from([255, 254, 253]));
  await writeFile(path.join(root, 'control-binary.bin'), Buffer.from([1, 2, 3, 4]));
  await writeFile(path.join(root, 'empty.txt'), '');
  await writeFile(path.join(root, 'large.txt'), 'A'.repeat(100));
  await writeFile(path.join(root, 'controls.txt'), 'safe\x1b]52;c;payload\x07\r\x9b31m\u202etext\n');
  await writeFile(path.join(root, 'unicode.txt'), 'é'.repeat(32));
  await writeFile(path.join(canonicalOwned, 'outside.txt'), 'outside\n');
  await mkdir(path.join(canonicalOwned, 'outside-dir'));
  await writeFile(path.join(canonicalOwned, 'outside-dir', 'outside.txt'), 'outside\n');
  await symlink(path.join(canonicalOwned, 'outside.txt'), path.join(root, 'link-out'));
  await symlink(path.join(canonicalOwned, 'outside-dir'), path.join(root, 'link-dir'));
  await symlink(path.join(root, 'sub'), path.join(root, 'link-in'));
  const reader = createReader({ root, gitRunner: fakeGit });

  await check('canonical root and clear factory errors', async () => {
    assert.equal(reader.root, await realpath(root));
    assert.equal(await safePath(reader.root, '.'), reader.root);
    assert.throws(() => createReader({ root: path.join(root, 'missing') }), /Cannot establish reader root/);
    assert.throws(() => createReader({ root: path.join(root, 'plain.txt') }), /not a directory/);
    assert.throws(() => createReader({ root, maxBytes: 0 }), /maxBytes/);
    assert.throws(() => createReader({ root, gitRunner: true }), /gitRunner/);
    for (const forbiddenRoot of ['/', path.join(root, '.git'), path.join(root, '.dsh'), path.join(root, 'node_modules')]) {
      assert.throws(() => createReader({ root: forbiddenRoot }), /root is blocked/);
      await assert.rejects(() => safePath(forbiddenRoot, ''), /root is blocked/);
    }
  });

  await check('absolute paths, traversal, NUL and symlink components blocked', async () => {
    for (const name of ['../outside.txt', 'sub/../../outside.txt', 'sub/../plain.txt', '/etc/passwd', path.join(root, 'plain.txt'), 'C:\\private.txt', '\\\\server\\share', 'x\0y']) {
      await assert.rejects(() => reader.read(name), /Absolute|traversal|NUL/);
    }
    for (const name of ['link-out', 'link-dir/outside.txt', 'link-in/nested.txt']) {
      await assert.rejects(() => reader.read(name), /Symbolic links/);
      await assert.rejects(() => reader.diff({ path: name }), /Symbolic links/);
    }
    await assert.rejects(() => reader.list('link-dir'), /Symbolic links/);
  });

  await check('sensitive paths blocked consistently without opening programs', async () => {
    for (const name of ['.env', '.env.local', '.env.example', '.envrc', '.envsecret', '.dsh/auth.json', '.credentials', 'private.pem', 'id_rsa', 'id_ed25519.pub', '.git/config', 'node_modules/pkg/index.js', 'sub/.aws/credentials', '.npmrc']) {
      assert.equal(blockedPath(name), true);
      await assert.rejects(() => reader.read(name), /blocked/);
      await assert.rejects(() => reader.diff({ path: name }), /blocked/);
      // These all fail before reaching execFile; no valid OS open is ever tested.
      await assert.rejects(() => reader.open(name), /blocked/);
    }
    assert.equal(blockedPath('sub/nested.txt'), false);
  });

  await check('bounded first-level list, directory priority and raw identifiers', async () => {
    const listing = await createReader({ root, maxEntries: 3, gitRunner: fakeGit }).list();
    assert.equal(listing.entries.length, 3);
    assert.equal(listing.entries[0].type, 'directory');
    assert.equal(listing.entries[0].relative, 'sub');
    assert.equal(listing.truncated, true);
    assert.ok(listing.blocked >= 5);
    const full = await reader.list();
    assert.ok(!full.entries.some(entry => entry.relative.includes('nested.txt')));
    assert.ok(!full.entries.some(entry => blockedPath(entry.relative) || entry.name.startsWith('link-')));
    const special = full.entries.find(entry => entry.name === unusual);
    assert.ok(special);
    assert.equal(special.relative, unusual);
    assert.ok(!special.displayName.includes('\x1b'));
    const child = await reader.list('sub');
    assert.deepEqual(child.entries.map(entry => entry.relative), ['sub/nested.txt']);
    await assert.rejects(() => reader.list('plain.txt'), /not a directory/);
  });

  await check('text preview, binary/NUL, UTF-8 boundary and byte truncation', async () => {
    const plain = await reader.read('plain.txt');
    assert.equal(plain.text, 'ordinary text\n');
    assert.equal(plain.size, 14);
    assert.equal(plain.binary, false);
    assert.equal(plain.truncated, false);
    assert.equal((await reader.read(unusual)).relative, unusual);
    assert.equal((await reader.read('binary.bin')).binary, true);
    assert.equal((await reader.read('binary.bin')).text, '');
    assert.equal((await reader.read('invalid.bin')).binary, true);
    assert.equal((await reader.read('control-binary.bin')).binary, true);
    assert.equal((await reader.read('empty.txt')).text, '');
    const small = createReader({ root, maxBytes: 31, gitRunner: fakeGit });
    const large = await small.read('large.txt');
    assert.equal(large.text.length, 31);
    assert.equal(large.size, 100);
    assert.equal(large.truncated, true);
    const unicode = await small.read('unicode.txt');
    assert.equal(unicode.text, 'é'.repeat(15));
    assert.equal(unicode.binary, false);
    assert.equal(unicode.truncated, true);
    const controls = await reader.read('controls.txt');
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/.test(controls.text));
    await assert.rejects(() => reader.read('sub'), /regular file/);
    await assert.rejects(() => reader.read('deleted.txt'), /Cannot access/);
    await assert.rejects(() => reader.read(''), /file path is required/);
  });

  await check('terminal control sanitization and rename two-token parser', async () => {
    assert.equal(sanitizeDisplay('\x1b[31mred\x07\r\x9b0m\u202e'), '\\x1b[31mred\\x07\\x0d\\x9b0m\\u202e');
    assert.equal(sanitizeDisplay('plain\n\ttab'), 'plain\n\ttab');
    const parsed = parsePorcelain(porcelain);
    const renamed = parsed.find(entry => entry.status === 'R ');
    assert.equal(renamed.relative, unusual);
    assert.equal(renamed.oldPath, oldName);
    assert.equal(renamed.indexStatus, 'R');
    assert.equal(parsePorcelain(` R ${unusual}\0${oldName}\0`)[0].workingStatus, 'R');
    assert.equal(parsePorcelain(`C  ${unusual}\0${oldName}\0`)[0].oldPath, oldName);
    assert.deepEqual(parsePorcelain(''), []);
    assert.throws(() => parsePorcelain(' M broken'), /Incomplete/);
    assert.throws(() => parsePorcelain('R  dest\0'), /Incomplete Git rename/);
    assert.throws(() => parsePorcelain('bad\0'), /Malformed/);
  });

  await check('working/staged statuses and sensitive/symlink filtering', async () => {
    const working = await reader.changes();
    assert.deepEqual(working.entries.map(entry => entry.relative), ['plain.txt', 'both.txt', 'new.txt', 'deleted.txt']);
    assert.equal(working.blocked, 3);
    const staged = await reader.changes('staged');
    assert.deepEqual(staged.entries.map(entry => entry.relative), ['staged.txt', 'both.txt', unusual]);
    const limited = await createReader({ root, maxEntries: 1, gitRunner: fakeGit }).changes();
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.truncated, true);
    await assert.rejects(() => reader.changes('other'), /Mode must/);
  });

  await check('subdirectory Git status paths remain inside the reader root', async () => {
    const nested = createReader({ root: path.join(root, 'sub'), gitRunner: async (argv, options) => {
      assert.equal(options.cwd, path.join(root, 'sub'));
      if (argv.includes('--show-prefix')) return { stdout: Buffer.from('sub/\n') };
      assert.ok(argv.includes('status'));
      assert.deepEqual(argv.slice(-2), ['--', '.']);
      return { stdout: Buffer.from(' M sub/nested.txt\0 M plain.txt\0R  sub/destination.txt\0outside.txt\0') };
    } });
    assert.deepEqual((await nested.changes()).entries.map(entry => entry.relative), ['nested.txt']);
  });

  await check('required literal diff paths, deleted leaves and untracked additions', async () => {
    await assert.rejects(() => reader.diff(), /relative string/);
    await assert.rejects(() => reader.diff({ path: '' }), /file path is required/);
    const working = await reader.diff({ path: 'plain.txt' });
    assert.ok(working.text.includes('\\x1b'));
    assert.ok(!working.text.includes('\x1b'));
    const workingCall = calls.at(-1);
    assert.deepEqual(workingCall.args.slice(-2), ['--', 'plain.txt']);
    assert.ok(!workingCall.args.includes('--cached'));
    await reader.diff({ mode: 'staged', path: 'staged.txt' });
    assert.ok(calls.at(-1).args.includes('--cached'));
    const deleted = await reader.diff({ path: 'deleted.txt' });
    assert.equal(deleted.path, 'deleted.txt');
    assert.equal(await safePath(root, 'deleted.txt', { allowMissingLeaf: true }), path.join(root, 'deleted.txt'));
    await assert.rejects(() => reader.diff({ path: 'missing-parent/deleted.txt' }), /Cannot access/);
    const before = calls.filter(call => call.args[0] === 'diff').length;
    const added = await reader.diff({ path: 'new.txt' });
    assert.equal(added.untracked, true);
    assert.ok(added.text.includes('--- /dev/null'));
    assert.ok(added.text.includes('+new line one'));
    assert.equal(calls.filter(call => call.args[0] === 'diff').length, before);
    await reader.diff({ path: unusual, mode: 'staged' });
    assert.equal(calls.at(-1).args.at(-1), unusual);
    const untracked = createReader({ root, maxBytes: 8, gitRunner: async argv => ({
      stdout: Buffer.from(argv.includes('--show-prefix') ? '\n' : '?? empty.txt\0?? binary.bin\0?? large.txt\0'),
    }) });
    const empty = await untracked.diff({ path: 'empty.txt' });
    assert.equal(empty.untracked, true);
    assert.ok(empty.text.includes('new file mode'));
    assert.ok(!empty.text.includes('@@'));
    const binary = await untracked.diff({ path: 'binary.bin' });
    assert.equal(binary.untracked, true);
    assert.equal(binary.binary, true);
    assert.ok(!binary.text.includes('DO_NOT_PRINT'));
    const large = await untracked.diff({ path: 'large.txt' });
    assert.equal(large.truncated, true);
    assert.ok(large.text.includes('+AAAAAAAA'));
  });

  await check('commit refs verified before use, first parent and root commits', async () => {
    for (const ref of ['-HEAD', '--help', '', 'HEAD\0bad']) {
      const count = calls.length;
      await assert.rejects(() => reader.changes('commit', ref), /Commit ref/);
      await assert.rejects(() => reader.diff({ mode: 'commit', path: 'plain.txt', ref }), /Commit ref/);
      assert.equal(calls.length, count);
    }
    const changed = await reader.changes('commit', 'feature/ref');
    assert.equal(changed.ref, HASH);
    assert.equal(changed.parent, PARENT);
    assert.deepEqual(changed.entries.map(entry => entry.relative), ['plain.txt', unusual, 'deleted.txt']);
    assert.equal(changed.entries[1].oldPath, oldName);
    const commitChangeCall = calls.at(-1);
    assert.ok(commitChangeCall.args.includes(PARENT));
    assert.ok(!commitChangeCall.args.includes(SECOND_PARENT));
    const verified = calls.find(call => call.args[0] === 'rev-parse' && call.args.at(-1) === 'feature/ref^{commit}');
    assert.deepEqual(verified.args, ['rev-parse', '--verify', '--end-of-options', 'feature/ref^{commit}']);
    await reader.diff({ mode: 'commit', path: 'plain.txt', ref: 'feature/ref' });
    assert.deepEqual(calls.at(-1).args.slice(-4), [PARENT, HASH, '--', 'plain.txt']);
    const rootChanges = await reader.changes('commit', 'root');
    assert.equal(rootChanges.parent, null);
    assert.ok(calls.at(-1).args.includes('--root'));
    const rootDiff = await reader.diff({ mode: 'commit', path: 'plain.txt', ref: 'root' });
    assert.equal(rootDiff.ref, ROOT_HASH);
    assert.equal(rootDiff.parent, null);
    assert.equal(calls.at(-1).args[0], 'diff-tree');
    assert.ok(calls.at(-1).args.includes('--root'));
    assert.ok(calls.at(-1).args.includes('-p'));
  });

  await check('diff output caps and maxBuffer partial-output handling', async () => {
    longDiff = true;
    const bounded = createReader({ root, maxDiffBytes: 64, gitRunner: fakeGit });
    const diff = await bounded.diff({ path: 'plain.txt' });
    assert.equal(diff.text.length, 64);
    assert.equal(diff.truncated, true);
    longDiff = false;
    const overflow = createReader({ root, maxDiffBytes: 64, gitRunner: async (argv, options) => {
      if (argv.includes('--show-prefix')) return { stdout: Buffer.from('\n') };
      if (argv.includes('status')) return { stdout: Buffer.from(porcelain) };
      const error = new Error('stdout maxBuffer length exceeded');
      error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      error.stdout = Buffer.from('z'.repeat(65));
      throw error;
    } });
    const partial = await overflow.diff({ path: 'plain.txt' });
    assert.equal(partial.text.length, 64);
    assert.equal(partial.truncated, true);
    const controls = createReader({ root, maxDiffBytes: 64, gitRunner: async argv => {
      if (argv.includes('--show-prefix')) return { stdout: Buffer.from('\n') };
      if (argv.includes('status')) return { stdout: Buffer.from(porcelain) };
      return { stdout: Buffer.from('\x1b'.repeat(32)) };
    } });
    const sanitizedCap = await controls.diff({ path: 'plain.txt' });
    assert.equal(Buffer.byteLength(sanitizedCap.text), 64);
    assert.equal(sanitizedCap.truncated, true);
    assert.ok(!sanitizedCap.text.includes('\x1b'));
  });

  await check('commit list safety, limit and bounded Git execFile argv', async () => {
    const result = await reader.commits(1);
    assert.equal(result.commits.length, 1);
    assert.equal(result.truncated, true);
    assert.equal(result.commits[0].hash, HASH);
    assert.ok(!result.commits[0].author.includes('\x1b'));
    assert.ok(!result.commits[0].subject.includes('\x07'));
    assert.ok(calls.at(-1).args.includes('--first-parent'));
    await assert.rejects(() => reader.commits(0), /Commit limit/);
    for (const { argv, args, options } of calls) {
      assert.equal(argv[0], '--no-pager');
      assert.ok(argv.includes('--literal-pathspecs'));
      assert.ok(argv.includes('core.fsmonitor=false'));
      assert.equal(options.env.GIT_OPTIONAL_LOCKS, '0');
      assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(options.env.GIT_DIR, undefined);
      assert.equal(options.env.GIT_WORK_TREE, undefined);
      assert.equal(options.env.GIT_EXTERNAL_DIFF, undefined);
      assert.equal(options.env.GIT_LITERAL_PATHSPECS, '1');
      assert.equal(options.cwd, reader.root);
      assert.equal(options.encoding, 'buffer');
      assert.equal(options.timeout, 10000);
      assert.ok(Number.isSafeInteger(options.maxBuffer) && options.maxBuffer > 0);
      if (['diff', 'diff-tree'].includes(args[0])) {
        assert.ok(args.includes('--no-ext-diff'));
        assert.ok(args.includes('--no-textconv'));
        assert.ok(args.includes('--ignore-submodules=all'));
      }
      if (args[0] === 'status') assert.ok(args.includes('--porcelain=v1') && args.includes('-z'));
    }
  });

  await check('non-Git errors distinct from valid empty changes and timeouts', async () => {
    const empty = createReader({ root, gitRunner: async argv => ({ stdout: argv.includes('--show-prefix') ? Buffer.from('\n') : Buffer.alloc(0) }) });
    assert.deepEqual((await empty.changes()).entries, []);
    const notGit = createReader({ root, gitRunner: async argv => {
      if (argv.includes('--show-prefix')) return { stdout: Buffer.from('\n') };
      throw Object.assign(new Error('failed'), { stderr: 'fatal: not a git repository', code: 128 });
    } });
    await assert.rejects(() => notGit.changes(), /Git status failed: fatal: not a git repository/);
    const timeout = createReader({ root, gitRunner: async () => { throw Object.assign(new Error('timeout'), { killed: true }); } });
    await assert.rejects(() => timeout.commits(), /timed out/);
  });

  if (process.env.DSH_PANELS_TEST_ROOT) {
    await check('opt-in real repository commits and first-parent file diff', async () => {
      const actual = createReader({ root: process.env.DSH_PANELS_TEST_ROOT });
      const ref = process.env.DSH_PANELS_TEST_REF || 'HEAD';
      const recent = await actual.commits(3);
      assert.ok(recent.commits.length > 0);
      const changed = await actual.changes('commit', ref);
      const file = changed.entries.find(entry => /(?:^|\/)README(?:\.[^/]*)?$/.test(entry.relative))
        ?? changed.entries.find(entry => /\.(?:md|mjs|js|ts|json|yml)$/.test(entry.relative));
      assert.ok(file, 'Selected commit must contain a safe text file');
      const result = await actual.diff({ mode: 'commit', ref, path: file.relative });
      assert.ok(result.text.includes('diff --git'));
      assert.ok(result.text.length > 0);
      assert.equal(result.ref, changed.ref);
      assert.equal(result.parent, changed.parent);
      if (file.relative.includes('/')) {
        const directory = file.relative.split('/')[0];
        const relative = file.relative.slice(directory.length + 1);
        const nested = createReader({ root: path.join(actual.root, directory) });
        const nestedChanges = await nested.changes('commit', ref);
        assert.ok(nestedChanges.entries.some(entry => entry.relative === relative));
        const nestedDiff = await nested.diff({ mode: 'commit', ref, path: relative });
        assert.ok(nestedDiff.text.includes('diff --git'));
      }
      realEvidence = { recentCommits: recent.commits.length, commit: result.ref.slice(0, 7), diffBytes: Buffer.byteLength(result.text), truncated: result.truncated };
    });
  }

  console.log(`PASS: ${checks.length} verification groups`);
  for (const label of checks) console.log(`  PASS ${label}`);
  console.log(`Real Git evidence: ${JSON.stringify(realEvidence)}`);
  console.log('No git init/add/commit or other Git writes; no valid OS open executed; no private fixture contents printed.');
} finally {
  // Deletion is restricted to the exact directory created by this invocation, after realpath verification.
  const resolved = await realpath(owned);
  if (resolved !== canonicalOwned || path.dirname(resolved) !== tempBase || !path.basename(resolved).startsWith(ownedPrefix)) {
    throw new Error('Refusing cleanup: temporary directory ownership verification failed');
  }
  await rm(resolved, { recursive: true, force: false });
  console.log('Owned temporary directory realpath verified and cleaned.');
}
