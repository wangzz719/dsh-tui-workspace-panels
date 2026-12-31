// Integration check against the distribution, without launching a session or modifying the install.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createApplication } from './index.mjs';
import { isTuiGuide, readTuiGuide } from './backend.mjs';

const tui = realpathSync(process.argv[2]);
const markdown = 'lib/bundle/chunks/chunk-32SUL3GG.js';
const panels = 'lib/bundle/chunks/chunk-CUGS4YYP.js';
const chat = 'lib/bundle/dsh-adapter/plugin.js';
const files = [markdown, panels, chat];
const base = realpathSync(tmpdir());
const owned = mkdtempSync(join(base, 'workspace-links-'));
const patch = action => execFileSync(process.execPath, [fileURLToPath(new URL('./patch-tui.mjs', import.meta.url)), action, owned], { timeout: 15000 });
const read = name => readFileSync(join(owned, name), 'utf8');
try {
  for (const name of ['package.json', ...files]) {
    mkdirSync(dirname(join(owned, name)), { recursive: true });
    copyFileSync(join(tui, name), join(owned, name));
  }
  patch('revert');
  const originals = files.map(read);
  patch('apply');
  const patched = files.map(read);
  patch('apply');
  assert.deepEqual(files.map(read), patched);
  patch('revert');
  assert.deepEqual(files.map(read), originals);
  patch('apply');
  assert.match(read(panels), /onFileLink: typeof d\.onFileLink/);
  if (process.env.DSH_INSTALL_DIR) {
    execFileSync(process.execPath, [fileURLToPath(new URL('./verify-clicks.mjs', import.meta.url)), tui, join(owned, 'lib/bundle')], { timeout: 20000 });
    console.log('PASS: Ink mouse clicks with the sidebar open and closed.');
  }

  // Use the actual formatter and dependencies, substituting only the verified patched module.
  process.env.TERM = 'xterm-kitty';
  const url = pathToFileURL(join(tui, markdown)).href;
  const hook = registerHooks({ load(id, context, next) {
    return id === url ? { format: 'module', source: read(markdown), shortCircuit: true } : next(id, context);
  } });
  const md = await import(url);
  hook.deregister();
  const { marked } = await import(createRequire(join(tui, 'package.json')).resolve('marked'));
  const href = text => /\x1b\]8;;([^\x07]+)\x07/.exec(md.formatToken(marked.lexer(text)[0]))?.[1];
  const cwd = join(owned, 'project');
  mkdirSync(join(cwd, 'docs'), { recursive: true });
  for (const name of ['README.md', 'docs/本地 文档.md', '.env', 'manual.pdf']) writeFileSync(join(cwd, name), 'hello\npreview');
  const app = createApplication();
  const id = 'dsh-tui-workspace-panels:files';
  const events = [];
  const view = { enabledPanelIds: [id], splitAvailable: true, openPanel: (name, opts) => events.push(opts.focus && name) };
  const entry = { definition: { onFileLink: app.onFileLink } };
  // Exercise the shipped URL classifier and callback bodies, not a second implementation.
  const bundle = read(chat);
  const classifier = bundle.match(/var EXTERNAL_SCHEME = [\s\S]*?function classifyOpenTarget\(url\) \{[\s\S]*?\n\}/)[0];
  const callback = name => bundle.match(new RegExp(`const ${name} = React41.useCallback\\(([\\s\\S]*?\\n  \\}), \\[`))[1];
  const click = runInNewContext(`${classifier}\nconst openFileActions = ${callback('openFileActions')};\n${callback('handleOpenTarget')}`, {
    ...md, cwdRef: { current: cwd }, channelRef: { current: { sessionId: 'a' } }, statSync2: statSync,
    sidePanelRef: { current: view }, panelStore: { get: key => key === id && entry },
    dispatchOverlay: e => events.push(e.overlay.kind), openExternal: value => events.push(value),
  });
  function check(url, expected = id) {
    assert.ok(url);
    click(url);
    assert.deepEqual(events.splice(0), [expected], url);
    return app.snapshot('a', cwd).target;
  }
  const first = check(href('[说明](docs/本地%20文档.md#L2)'));
  assert.deepEqual(first, { relative: 'docs/本地 文档.md', line: 2 });
  assert.equal((await app.execute('read', { path: first.relative }, cwd)).text, 'hello\npreview');
  const second = check(href('[文档](README.md:12:4)'));
  assert.deepEqual(second, { relative: 'README.md', line: 12 });
  app.acknowledge('a', first);
  assert.equal(app.snapshot('a', cwd).target, second);
  app.acknowledge('a', second);
  assert.equal(app.snapshot('a', cwd).target, undefined);
  assert.equal(check(href(`[文档](${cwd}/README.md#L1-L2)`)).line, 1);
  assert.equal(check(href(`[文件](file://${cwd}/README.md#L2)`)).line, 2);
  assert.equal(check(href('`./README.md`')).relative, 'README.md');
  assert.equal(app.snapshot('b', cwd).target, undefined);
  const manual = join(tui, 'guide/dsh-tui-guide/interaction.md');
  assert.ok(isTuiGuide(manual), 'Use the active profile installation for guide checks');
  for (const text of [manual, `\`${manual}\``, `[手册](${manual}#L716)`, `[手册](file://${manual}#L716)`]) {
    const linked = check(href(text));
    assert.equal(linked.guide, manual);
    assert.equal(linked.line, text.includes('#L716') ? 716 : undefined);
    assert.equal(app.snapshot('a', cwd).root, cwd);
    app.acknowledge('a', linked);
  }
  const chapter = await readTuiGuide(manual);
  assert.equal(chapter.binary, false);
  assert.equal(chapter.relative, 'interaction.md');
  assert.match(chapter.text.split('\n')[715], /单击链接/);
  await assert.rejects(app.execute('read', { path: manual }, cwd), /Absolute paths/);
  await assert.rejects(readTuiGuide(join(tui, 'README.md')), /Not an installed/);
  assert.equal(isTuiGuide(join(dirname(manual), 'secrets.md')), false);
  assert.equal(isTuiGuide(join(cwd, 'node_modules/@deepseek-harness-tui/dsh-tui/guide/dsh-tui-guide/interaction.md')), false);
  check(href(`[other](${tui}/README.md)`), 'file-actions');
  assert.equal(check(href('[project](README.md)')).guide, undefined);
  check(href('[Web](https://example.com/)'), 'https://example.com/');
  for (const file of ['.env', '../package.json', 'docs', 'manual.pdf', 'missing.md']) check(href(`[link](${file})`), 'file-actions');
  assert.equal(href('[x](unknown:value)'), undefined);
  view.splitAvailable = false;
  check(href('[x](README.md)'), 'file-actions');
  view.splitAvailable = true;
  view.enabledPanelIds = [];
  check(href('[x](README.md)'), 'file-actions');
  view.enabledPanelIds = [id];
  app.setRoot('a', join(cwd, 'docs'));
  check(href('[x](README.md)'), 'file-actions');
  assert.equal(app.snapshot('a', cwd).target, undefined);
  console.log('PASS: patch round trip, Markdown → Chat callbacks → Files navigation/read, line anchors, session isolation and menu fallback.');
} finally {
  assert.equal(realpathSync(owned), owned);
  assert.equal(dirname(owned), base);
  rmSync(owned, { recursive: true });
}
