// Exercise dsh-tui's real Ink renderer and SGR mouse parser. Stop before launching any app.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const tui = resolve(process.argv[2]);
const bundle = join(tui, 'lib/bundle');
const chat = pathToFileURL(join(bundle, 'dsh-adapter/plugin.js')).href;
const markdown = pathToFileURL(join(bundle, 'chunks/chunk-32SUL3GG.js')).href;
const patchedBundle = process.argv[3];
const anchor = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
process.env.TERM_PROGRAM = 'ghostty';
const hooks = registerHooks({
  resolve(id, context, next) {
    return next(id, id.startsWith('@deepseek-ai/') ? { ...context, parentURL: anchor } : context);
  },
  load(url, context, next) {
    const mod = next(url, context);
    if (patchedBundle && url === markdown) {
      return { ...mod, source: readFileSync(join(patchedBundle, 'chunks/chunk-32SUL3GG.js'), 'utf8') };
    }
    if (url !== chat) return mod;
    const source = patchedBundle ? readFileSync(join(patchedBundle, 'dsh-adapter/plugin.js'), 'utf8') : mod.source;
    return { ...mod, source: source + '\nexport { SidePanelLayout, TranscriptRow };' };
  },
});
const { SidePanelLayout, TranscriptRow } = await import(chat);
hooks.deregister();
const { ui_exports: ui, instances_default: instances } = await import(join(bundle, 'chunks/chunk-53ZM5JE2.js'));
const h = createRequire(join(tui, 'package.json'))('react').createElement;
const url = 'https://github.com/wangzz719/dsh-tui-workspace-panels/pull/new/feat/chat-file-links';
const text = `**[点击创建 Pull Request](${url})**\n\n[PR](${url})\n\n${url}\n\n[README.md](./README.md)\n\nplain text`;
const input = Object.assign(new PassThrough(), { isTTY: true, ref() {}, unref() {}, setRawMode() { return this; } });
const output = Object.assign(new PassThrough(), { isTTY: true, columns: 150, rows: 32 });
output.resume();
const events = [];
function Screen({ split }) {
  ui.useInput(() => {});
  return h(ui.AlternateScreen, null, h(SidePanelLayout, {
    geometry: split ? { chat: 105, panel: 44 } : null, focus: 'panel',
    onActivateChat: () => events.push('focus-chat'), onActivatePanel: () => events.push('focus-panel'),
    side: h(ui.Text, null, 'Files'),
  }, h(ui.ScrollBox, { flexDirection: 'column', height: 25 },
    h(TranscriptRow, { kind: 'assistant', text, rowId: 'test', setRowRef() {} }),
    h(ui.Box, { height: 1, onClick: e => { e.stopImmediatePropagation(); events.push('control'); } }, h(ui.Text, null, 'Control')))));
}
const root = await ui.createRoot({ stdin: input, stdout: output, stderr: output, patchConsole: false, exitOnCtrlC: false, terminalImages: false });
const ink = instances.get(output);
ink.onHyperlinkClick = target => events.push(target);
async function click(x, y) {
  input.write(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
  // The host defers single clicks for its 500 ms double-click window.
  await delay(550);
  return events.splice(0);
}
try {
  for (const split of [false, true]) {
    root.render(h(Screen, { split }));
    await delay(80);
    ink.onRender();
    assert.ok(ink.altScreenActive);
    const results = [];
    for (const y of [0, 2, 4, 6]) {
      const target = ink.getHyperlinkAt(3, y);
      assert.equal(target, y === 6 ? 'dsh-file:.%2FREADME.md' : url);
      results.push(await click(3, y));
    }
    console.log({ split, results });
    assert.deepEqual(results, [[url], [url], [url], ['dsh-file:.%2FREADME.md']]);
    assert.deepEqual(await click(3, 8), split ? ['focus-chat'] : []);
    assert.deepEqual(await click(3, 9), ['control']);
    if (split) assert.deepEqual(await click(110, 0), ['focus-panel']);
  }
  console.log('PASS: full-width and split chat links, plain text, control and panel focus.');
} finally {
  root.unmount();
  input.destroy();
  output.destroy();
}
