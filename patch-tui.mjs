// Explicit opt-in for the published dsh-tui 0.22.2 bundle. Never run on plugin load.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const patches = [
  {
    file: 'chunks/chunk-CUGS4YYP.js',
    sha: 'c1b5ee5acb3fd164428c29d639c6cff648d546c7dd4e756c4f4a3b0b0e273c80',
    edits: [[
      '      component: makePluginPanelComponent(finalId, d.component ?? (() => null)),',
      `      component: makePluginPanelComponent(finalId, d.component ?? (() => null)),
      onFileLink: typeof d.onFileLink === "function" ? d.onFileLink : void 0,`,
    ]],
  },
  {
    file: 'dsh-adapter/plugin.js',
    sha: '436dae81314973e80ddde80d4463064d04dd97145e3d6806d5f2b65dcbfa7c4a',
    edits: [
      [`  const openFileActions = React41.useCallback((rawPath, when) => {
    const resolved = resolveTargetPath(rawPath, cwdRef.current);
    let isDir = false;
    try {
      isDir = statSync2(resolved).isDirectory();
    } catch {
      isDir = false;
    }`,
      String.raw`  const openFileActions = React41.useCallback((rawPath, when, line) => {
    const cwd = cwdRef.current;
    let resolved = resolveTargetPath(rawPath, cwd);
    let info;
    try {
      info = statSync2(resolved);
    } catch {
      // An actual filename containing ':' or '#' wins over a source location.
      const suffix = /(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)$/i.exec(resolved);
      if (suffix && when === void 0) {
        resolved = resolved.slice(0, suffix.index);
        line = Number(suffix[1] || suffix[2]);
        try { info = statSync2(resolved); } catch {}
      }
    }
    const isDir = info?.isDirectory() ?? false;
    if (when === void 0 && info?.isFile() && !rawPath.split(/[\\/]/).includes("..")) {
      const id = "dsh-tui-workspace-panels:files";
      const entry = panelStore.get(id);
      const view = sidePanelRef.current;
      if (entry && !entry.disabled && view?.splitAvailable && view.enabledPanelIds.includes(id)) {
        try {
          const { sessionId, cwd: panelCwd } = channelRef.current;
          if (entry.definition.onFileLink?.({ sessionId, cwd: panelCwd || cwd, absolute: resolved, line }) === true) {
            view.openPanel(id, { focus: true });
            return;
          }
        } catch { /* Keep the built-in file menu available. */ }
      }
    }`],
      ['      openFileActions(classification.path);',
       String.raw`      const line = /^file:/i.test(url) ? Number(/#L(\d+)(?:-L?\d+)?$/i.exec(url)?.[1]) : void 0;
      openFileActions(classification.path, void 0, line);`],
      // Ink checks the nearest onClick owner, not the non-clickable message row.
      ['        onClick: split ? onActivateChat : void 0,',
       `        preferHyperlinks: split,
        onClick: split ? onActivateChat : void 0,`],
    ],
  },
  {
    file: 'chunks/chunk-32SUL3GG.js',
    sha: 'f7acf43d7299d36d36b1c5381915b2c5d047ee95381dce0a743ca72cb77de56c',
    edits: [[
      `  const plainLabel = stripAnsi(label);
  if (plainLabel && plainLabel !== token.href) {`,
      String.raw`  const plainLabel = stripAnsi(label);
  // Scheme-less Markdown destinations otherwise lose their link in the OSC 8 sanitizer.
  const sourceLocation = /^[^/:?#]+\.[a-z\d]+:\d+(?::\d+)?$/i.test(token.href);
  if (supportsHyperlinks() && (sourceLocation || !/^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\|[?#])/i.test(token.href))) {
    try {
      const [path, fragment] = token.href.split("#");
      const local = decodeURIComponent(path);
      if (local && !/[\x00-\x1f\x7f-\x9f]/.test(local)) {
        const suffix = /^L\d+(?:-L?\d+)?$/i.test(fragment) ? "#" + fragment : "";
        return createHyperlink(fileLinkUrl(local + suffix), plainLabel || token.href);
      }
    } catch { /* Invalid URL escape: retain the original renderer. */ }
  }
  if (plainLabel && plainLabel !== token.href) {`,
    ], [
      '  if (t2.includes("@")) return false;',
      String.raw`  if (t2.includes("@") && !(PATH_ANCHOR_RE.test(t2) && !t2.replace(/[\\/]node_modules[\\/]@[\w.-]+(?=[\\/])/gu, "").includes("@"))) return false;`,
    ]],
  },
];

function transform(source, edits, reverse) {
  for (const [before, after] of edits) {
    const [from, to] = reverse ? [after, before] : [before, after];
    const parts = source.split(from);
    if (parts.length !== 2) throw new Error('Unexpected dsh-tui bundle; patch anchor missing or ambiguous');
    source = parts.join(to);
  }
  return source;
}

const [action = 'status', directory] = process.argv.slice(2);
if (!['status', 'apply', 'revert'].includes(action) || !directory) {
  throw new Error('Usage: node patch-tui.mjs status|apply|revert <dsh-tui package directory>');
}
const root = realpathSync(directory);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (pkg.name !== '@deepseek-harness-tui/dsh-tui' || pkg.version !== '0.22.2') {
  throw new Error('Expected @deepseek-harness-tui/dsh-tui 0.22.2');
}
const digest = text => createHash('sha256').update(text).digest('hex');
// Verify the entire set before writing. Inverting the edits must recover the exact release.
const plan = patches.map(({ file, sha, edits }) => {
  const path = resolve(root, 'lib/bundle', file);
  const stat = lstatSync(path);
  if (!stat.isFile() || realpathSync(path) !== path) throw new Error(`Unexpected path: ${path}`);
  const current = readFileSync(path, 'utf8');
  const applied = digest(current) !== sha;
  // Earlier revisions may contain only a subset of the edits. Always verify the recovered release.
  const original = applied ? transform(current, edits.filter(([, after]) => current.includes(after)), true) : current;
  if (digest(original) !== sha) throw new Error(`Unrecognized local edits: ${path}`);
  const patched = transform(original, edits, false);
  if (transform(patched, edits, true) !== original) throw new Error(`Irreversible edits: ${path}`);
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: patched, timeout: 10000 });
  console.log(`${current === patched ? 'patched' : applied ? 'partial' : 'original'} ${path}`);
  return { path, mode: stat.mode, current, next: action === 'apply' ? patched : original };
});
if (action !== 'status') {
  for (const { path, mode, current, next } of plan) {
    if (current === next) continue;
    if (realpathSync(path) !== path || readFileSync(path, 'utf8') !== current) throw new Error(`Changed: ${path}`);
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, next, { flag: 'wx', mode });
    renameSync(temp, path);
    console.log(`${action}: ${path}`);
  }
}
