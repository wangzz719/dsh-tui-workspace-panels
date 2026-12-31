import path from 'node:path';
import { blockedPath, createReader, isTuiGuide, readTuiGuide, sanitizeDisplay } from './backend.mjs';
import { createRequestLane, listNotice } from './request-state.mjs';

export const name = 'dsh-tui-workspace-panels';
export const version = '0.1.1';
export const inject = ['tuiPanels', 'tools'];
const DEFAULT_ROOT = '';
const MODES = ['working', 'staged', 'commit'];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

/** One read implementation for UI and tools; navigation is session-local and ephemeral. */
export function createApplication(config = {}) {
  const defaultRoot = typeof config.rootPath === 'string' && config.rootPath ? config.rootPath : DEFAULT_ROOT;
  const readers = new Map();
  const sessions = new Map();
  const listeners = new Set();
  function reader(root) {
    if (!readers.has(root)) {
      if (readers.size >= 16) readers.delete(readers.keys().next().value);
      readers.set(root, createReader({ root, maxEntries: 300, maxBytes: 131072, maxDiffBytes: 262144 }));
    }
    return readers.get(root);
  }
  function snapshot(id, cwd) {
    const previous = sessions.get(id);
    if (!previous || (previous.followCwd && cwd && previous.root !== cwd)) {
      if (!previous && sessions.size >= 64) sessions.delete(sessions.keys().next().value);
      sessions.set(id, Object.freeze({ root: defaultRoot || cwd || process.cwd(), followCwd: !defaultRoot, version: 0 }));
    }
    return sessions.get(id);
  }
  function setRoot(id, root) {
    const canonical = reader(root).root;
    const prior = snapshot(id);
    sessions.set(id, Object.freeze({ root: canonical, version: prior.version + 1 }));
    for (const listener of listeners) listener();
  }
  // Optional, synchronous handoff from a user click in the patched Chat host.
  // Never switch roots for a link. Guide previews have no directory or tool access.
  function onFileLink({ sessionId, cwd, absolute, line }) {
    if (!sessionId || !cwd || typeof absolute !== 'string' || !path.isAbsolute(absolute)) return false;
    const state = snapshot(sessionId, cwd);
    const guide = isTuiGuide(absolute);
    const relative = guide ? path.basename(absolute) : path.relative(state.root, absolute).split(path.sep).join('/');
    if (!relative || blockedPath(relative) || /[\x00-\x1f\x7f]/.test(relative)) return false;
    if (/\.(?:pdf|docx?|pptx?|xlsx?|zip|gz|tar|png|jpe?g|gif|webp|ico|mp[34]|mov|wav)$/i.test(relative)) return false;
    const target = { relative, line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
    if (guide) target.guide = absolute;
    sessions.set(sessionId, Object.freeze({ ...state, target, version: state.version + 1 }));
    for (const listener of listeners) listener();
    return true;
  }
  function acknowledge(id, target) {
    const state = sessions.get(id);
    if (!target || state?.target !== target) return;
    sessions.set(id, Object.freeze({ ...state, target: undefined }));
    for (const listener of listeners) listener();
  }
  function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
  async function execute(action, args = {}, root = defaultRoot || process.cwd()) {
    const r = reader(root);
    if (action === 'list') return r.list(args.path || '');
    if (action === 'read') return r.read(args.path);
    if (action === 'changes') return r.changes(args.mode || 'working', args.ref || 'HEAD');
    if (action === 'diff') return r.diff({ mode: args.mode || 'working', path: args.path, ref: args.ref || 'HEAD' });
    if (action === 'commits') return r.commits(20);
    throw new Error('Unsupported read operation');
  }
  return { defaultRoot, reader, snapshot, setRoot, onFileLink, acknowledge, subscribe, execute };
}

function componentFor(app, kind) {
  return function WorkspacePanel(props) {
    const { React, host } = props;
    const snap = host.snapshot();
    const sessionId = snap.sessionId || 'no-session';
    const state = React.useSyncExternalStore(app.subscribe, () => app.snapshot(sessionId, snap.cwd), () => app.snapshot(sessionId, snap.cwd));
    // Remount Files on each click (even the same link); leave Changes alone.
    return React.createElement(PanelBody, {
      ...props, snap, sessionId, root: state.root, target: kind === 'files' ? state.target : undefined,
      key: JSON.stringify([sessionId, state.root, kind === 'files' ? state.version : null]),
    });
  };
  function PanelBody({ React, ui, host, width, height, snap, sessionId, root, target }) {
    const h = React.createElement;
    const lang = snap.lang === 'en' ? 'en' : 'zh';
    const tr = (zh, en) => lang === 'en' ? en : zh;
    const [link] = React.useState(target);
    const parent = link && path.posix.dirname(link.relative);
    const [dir, setDir] = React.useState(link?.guide ? null : parent && parent !== '.' ? parent : '');
    const guide = dir === null;
    const [mode, setMode] = React.useState('working');
    const [ref, setRef] = React.useState('HEAD');
    const [reload, setReload] = React.useState(0);
    const [items, setItems] = React.useState([]);
    const [selected, setSelected] = React.useState(0);
    const [preview, setPreview] = React.useState(null);
    const [offset, setOffset] = React.useState(0);
    const [focus, setFocus] = React.useState('list');
    const [listLoading, setListLoading] = React.useState(false);
    const [previewLoading, setPreviewLoading] = React.useState(false);
    const [historyLoading, setHistoryLoading] = React.useState(false);
    const [itemsScope, setItemsScope] = React.useState('');
    const [historyTruncated, setHistoryTruncated] = React.useState(false);
    const [error, setError] = React.useState('');
    const [notice, setNotice] = React.useState('');
    const [edit, setEdit] = React.useState(null);
    const [draft, setDraft] = React.useState('');
    const [commitList, setCommitList] = React.useState(null);
    const [historyScope, setHistoryScope] = React.useState('');
    const [commitSelected, setCommitSelected] = React.useState(0);
    const lanes = React.useRef({ list: createRequestLane(), preview: createRequestLane(), history: createRequestLane() });
    const scope = JSON.stringify([root, kind, dir, mode, ref, reload]);
    const scopeRef = React.useRef(scope); scopeRef.current = scope;
    const initialScope = React.useRef(scope);
    const activeItems = itemsScope === scope ? items : [];
    const busy = React.useRef(false);
    const listRows = guide ? 0 : Math.max(2, Math.min(7, Math.floor((height - 6) / 3)));
    const textRows = Math.max(1, guide ? height - (error ? 5 : 4) : height - listRows - 7);
    const selectedItem = activeItems[selected];
    const currentPreview = preview?.scope === scope ? preview : null;
    const textLines = (currentPreview?.text || '').replaceAll('\t', '  ').split('\n');

    React.useEffect(() => {
      const token = lanes.current.list.begin(scope);
      lanes.current.preview.cancel(); lanes.current.history.cancel();
      setListLoading(true); setPreviewLoading(false); setHistoryLoading(false);
      setItems([]); setItemsScope(''); setNotice(''); setCommitList(null);
      setError(''); setPreview(null); setSelected(0); setOffset(0); setFocus('list');
      if (scope !== initialScope.current) initialScope.current = null;
      const linked = guide || initialScope.current ? link : null;
      if (linked) app.acknowledge(sessionId, linked);
      if (guide) {
        lanes.current.list.cancel(); setListLoading(false); setFocus('text');
        void loadPreview(linked, true, linked.line);
        return () => lanes.current.preview.cancel();
      }
      const reading = linked && loadPreview(linked, true, linked.line);
      app.execute(kind === 'files' ? 'list' : 'changes', kind === 'files' ? { path: dir } : { mode, ref }, root)
        .then(async result => {
          const verified = await reading;
          if (!lanes.current.list.accepts(token, scopeRef.current)) return;
          let entries = result.entries;
          if (linked) {
            const index = entries.findIndex(item => item.relative === linked.relative);
            // Pin a verified file omitted by the listing cap. Never select a different file on error.
            if (index < 0 && verified) entries = [linked, ...entries];
            else setSelected(index);
          }
          setItems(entries); setItemsScope(scope); setNotice(listNotice(result, lang === 'en'));
        })
        .catch(e => { if (lanes.current.list.accepts(token, scopeRef.current)) { setItems([]); setError(sanitizeDisplay(e.message)); } })
        .finally(() => { if (lanes.current.list.finish(token, scopeRef.current)) setListLoading(false); });
      return () => { lanes.current.list.cancel(); lanes.current.preview.cancel(); lanes.current.history.cancel(); };
    }, [root, dir, mode, ref, reload]);

    function inspect(item, nextFocus = true) {
      if (!item || listLoading || itemsScope !== scope || scopeRef.current !== scope) return;
      if (kind === 'files' && item.directory) { setDir(item.relative); setFocus('list'); return; }
      return loadPreview(item, nextFocus);
    }
    async function loadPreview(item, nextFocus, line) {
      const token = lanes.current.preview.begin(scope);
      setPreviewLoading(true); setError(''); setPreview(null); setOffset(0);
      try {
        const value = guide ? await readTuiGuide(item.guide)
          : await app.execute(kind === 'files' ? 'read' : 'diff', { path: item.relative, mode, ref }, root);
        if (!lanes.current.preview.accepts(token, scopeRef.current)) return;
        setPreview({ ...value, scope, line });
        if (line > 1) setOffset(clamp(line - 1, 0, value.text.split('\n').length - textRows));
        if (nextFocus) setFocus('text');
        return true;
      } catch (e) { if (lanes.current.preview.accepts(token, scopeRef.current)) setError(sanitizeDisplay(e.message)); }
      finally { if (lanes.current.preview.finish(token, scopeRef.current)) setPreviewLoading(false); }
    }
    async function externalOpen() {
      if (!selectedItem || listLoading || itemsScope !== scope || scopeRef.current !== scope || busy.current) return;
      busy.current = true;
      try { await app.reader(root).open(selectedItem.relative); host.toast(tr('已请求系统打开', 'Opened in system application')); }
      catch (e) { setError(sanitizeDisplay(e.message)); }
      finally { busy.current = false; }
    }
    function cancelHistory() { lanes.current.history.cancel(); setHistoryLoading(false); setCommitList(null); setHistoryScope(''); }
    async function showCommits() {
      const token = lanes.current.history.begin(scope);
      setCommitList([]); setHistoryScope(scope); setHistoryLoading(true); setHistoryTruncated(false); setCommitSelected(0); setError('');
      try {
        const value = await app.execute('commits', {}, root);
        if (!lanes.current.history.accepts(token, scopeRef.current)) return;
        setCommitList(value.commits); setHistoryTruncated(value.truncated);
      } catch (e) { if (lanes.current.history.accepts(token, scopeRef.current)) setError(sanitizeDisplay(e.message)); }
      finally { if (lanes.current.history.finish(token, scopeRef.current)) setHistoryLoading(false); }
    }
    function beginEdit(type) { setEdit(type); setDraft(''); }
    function applyEdit() {
      try {
        if (edit === 'root') {
          const value = draft.trim() || snap.cwd;
          app.setRoot(sessionId, value);
        } else { if (!draft.trim()) throw new Error(tr('提交不能为空', 'Commit ref is required')); setRef(draft.trim()); setMode('commit'); }
        setEdit(null); setError('');
      } catch (e) { setError(sanitizeDisplay(e.message)); }
    }
    React.useEffect(() => host.onKey(event => {
      const { input, key } = event;
      // Modified paste/control keys never trigger letter actions; terminal text paste remains supported.
      if (key.ctrl || key.meta || key.super) return;
      if (edit !== null) {
        if (key.escape) { event.preventDefault(); setEdit(null); return; }
        if (key.return_) { event.preventDefault(); applyEdit(); return; }
        if (input === '\x7f' || input === '\b') { event.preventDefault(); setDraft(v => Array.from(v).slice(0, -1).join('')); return; }
        if (input && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && !/[\x00-\x1f\x7f]/.test(input)) { event.preventDefault(); setDraft(v => (v + input).slice(0, 4096)); }
        return;
      }
      if (commitList !== null && historyScope === scope) {
        if (key.escape || input === 'q') { event.preventDefault(); cancelHistory(); return; }
        if (input === 'c') { event.preventDefault(); cancelHistory(); beginEdit('ref'); return; }
        if (key.upArrow || input === 'k') { event.preventDefault(); setCommitSelected(v => clamp(v - 1, 0, commitList.length - 1)); return; }
        if (key.downArrow || input === 'j') { event.preventDefault(); setCommitSelected(v => clamp(v + 1, 0, commitList.length - 1)); return; }
        if (key.return_ && commitList[commitSelected]) { event.preventDefault(); setRef(commitList[commitSelected].hash); setMode('commit'); cancelHistory(); }
        return;
      }
      if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || input === 'j' || input === 'k') {
        event.preventDefault();
        const delta = key.upArrow || key.pageUp || input === 'k' ? -1 : 1;
        const step = key.pageUp || key.pageDown ? (focus === 'text' ? textRows : listRows) : 1;
        if (focus === 'text') setOffset(v => clamp(v + delta * step, 0, textLines.length - textRows));
        else { lanes.current.preview.cancel(); setPreviewLoading(false); setPreview(null); setOffset(0); setSelected(v => clamp(v + delta * step, 0, activeItems.length - 1)); }
        return;
      }
      if (guide) {
        if (input === 'b' || input === 'p') { event.preventDefault(); setDir(''); }
        if (input === 'r') { event.preventDefault(); setReload(v => v + 1); }
        return;
      }
      if (key.return_) { event.preventDefault(); void inspect(selectedItem); return; }
      if (input === 'p') { event.preventDefault(); if (focus === 'text') setFocus('list'); else if (currentPreview) setFocus('text'); else void inspect(selectedItem); return; }
      if (input === 'r') { event.preventDefault(); setReload(v => v + 1); return; }
      if (input === 'g') { event.preventDefault(); beginEdit('root'); return; }
      if (input === 'o') { event.preventDefault(); void externalOpen(); return; }
      if (input === 'b' && kind === 'files') { event.preventDefault(); setDir(path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir)); return; }
      if (input === 'm' && kind === 'changes') { event.preventDefault(); setMode(v => MODES[(MODES.indexOf(v) + 1) % MODES.length]); setFocus('list'); return; }
      if (input === 'c' && kind === 'changes') { event.preventDefault(); beginEdit('ref'); return; }
      if (input === 't' && kind === 'changes') { event.preventDefault(); void showCommits(); }
    }), [host, edit, draft, commitList, historyScope, commitSelected, selectedItem, root, dir, mode, ref, focus, preview, activeItems.length, textLines.length, listRows, textRows, listLoading, itemsScope, scope]);

    const line = (text, options = {}) => h(ui.Text, { key: options.key || text, wrap: 'truncate-end', ...options }, sanitizeDisplay(text));
    const row = (text, options = {}, onClick) => h(ui.Box, { key: options.key || text, height: 1, onClick }, line(text, options));
    if (height < 10) return h(ui.Box, { flexDirection: 'column', width, height }, row(tr('面板过矮，请增加终端高度', 'Increase terminal height'), { color: 'subtle' }));
    const children = guide ? [
      row(tr('TUI 手册 · 只读', 'TUI guide · Read only'), { bold: true, color: 'ide', key: 'head' }),
      row(tr('‹ 返回项目文件', '‹ Back to project files'), { color: 'ide', key: 'back' }, () => setDir('')),
    ] : [row(`${kind === 'files' ? tr('文件', 'Files') : tr('变更', 'Changes')} · ${path.basename(root)}`, { bold: true, color: 'ide', key: 'head' }, () => host.focus()), row(root, { dimColor: true, key: 'root' }, () => beginEdit('root'))];
    if (edit !== null) {
      children.push(row(tr(edit === 'root' ? '项目路径（会话内）' : '提交/ref', edit === 'root' ? 'Project path (session)' : 'Commit/ref'), { bold: true, key: 'edit-label' }));
      children.push(row(`${draft}▏`, { inverse: true, key: 'draft' }));
      if (error) children.push(row(error, { color: 'error', key: 'error' }));
      children.push(row(tr('Enter应用 Esc取消', 'Enter Apply Esc Cancel'), { dimColor: true, key: 'edit-help' }));
      return h(ui.Box, { flexDirection: 'column', width, height }, children);
    }
    if (commitList !== null && historyScope === scope) {
      children.push(row(historyLoading ? tr('读取提交历史…', 'Loading commits…') : historyTruncated ? tr('最近20条 · c指定其他提交', 'Latest 20 · c for other ref') : tr('提交历史 · c指定其他提交', 'Commits · c for other ref'), { key: 'commits-title', bold: true }));
      const count = Math.max(1, height - 5);
      const start = clamp(commitSelected - Math.floor(count / 2), 0, commitList.length - count);
      for (let i = start; i < Math.min(commitList.length, start + count); i += 1) {
        const item = commitList[i]; children.push(row(`${i === commitSelected ? '›' : ' '} ${item.shortHash} ${item.subject}`, { key: item.hash, inverse: i === commitSelected }, () => { setRef(item.hash); setMode('commit'); cancelHistory(); }));
      }
      if (error) children.push(row(error, { key: 'history-error', color: 'error' }));
      else if (!historyLoading && !commitList.length) children.push(row(tr('无提交 · c输入ref', 'No commits · c for ref'), { key: 'history-empty', dimColor: true }));
      children.push(row(tr('↑↓选择 Enter应用 q返回', '↑↓ Move Enter Choose q Back'), { key: 'commit-help', dimColor: true }));
      return h(ui.Box, { flexDirection: 'column', width, height }, children);
    }
    if (kind === 'changes') {
      const names = lang === 'en' ? ['Working', 'Staged', 'Commit'] : ['工作区', '暂存', '提交'];
      children.push(h(ui.Box, { key: 'tabs', height: 1 }, MODES.map((value, i) => h(ui.Box, { key: value, onClick: () => { setMode(value); setFocus('list'); } }, line(`${value === mode ? '[' : ' '}${names[i]}${value === mode ? ']' : ' '} `, { inverse: value === mode })))));
    } else if (!guide || !currentPreview) children.push(row(guide ? link.relative : `/${dir}`, { key: 'directory', color: 'subtle' }));
    if (error) children.push(row(error, { color: 'error', key: 'error' }));
    else if (listLoading || previewLoading) children.push(row(tr('读取中…', 'Loading…'), { key: 'loading', dimColor: true }));
    else if (!guide) children.push(row(`${notice ? notice + ' · ' : ''}${activeItems.length} ${tr('项', 'items')}${kind === 'changes' && mode === 'commit' ? ' · ' + ref.slice(0, 10) : ''}`, { key: 'summary', dimColor: true }));
    const start = clamp(selected - Math.floor(listRows / 2), 0, activeItems.length - listRows);
    const rows = [];
    for (let i = start; i < Math.min(activeItems.length, start + listRows); i += 1) {
      const item = activeItems[i]; const marker = i === selected ? '›' : ' ';
      rows.push(row(`${marker} ${kind === 'files' ? item.directory ? '+ ' : '  ' : `${item.status} `}${item.displayName || item.displayPath || sanitizeDisplay(item.relative)}`, { key: `item:${item.relative}`, inverse: i === selected && focus === 'list' }, () => { setSelected(i); setFocus('list'); void inspect(item, false); }));
    }
    if (!activeItems.length && !listLoading && !error) rows.push(row(kind === 'changes' ? tr('无变更；m切模式，c指定提交', 'No changes; m mode, c commit') : tr('目录为空或已过滤', 'Empty or filtered directory'), { key: 'empty', dimColor: true }));
    if (!guide) children.push(h(ui.Box, { key: 'list', flexDirection: 'column', height: listRows, onClick: () => setFocus('list'), onWheel: e => { setFocus('list'); lanes.current.preview.cancel(); setPreviewLoading(false); setPreview(null); setOffset(0); setSelected(v => clamp(v + (e.deltaY > 0 ? 1 : -1), 0, activeItems.length - 1)); } }, rows));
    const targetLine = currentPreview?.line;
    const location = !targetLine ? '' : targetLine > textLines.length
      ? `L${targetLine} ${tr('超出预览', 'outside preview')} · ` : `L${targetLine} · `;
    const title = currentPreview ? `${focus === 'text' ? '› ' : ''}${location}${sanitizeDisplay(currentPreview.relative)}${currentPreview.truncated ? tr(' [截断]', ' [truncated]') : ''}` : tr('Enter预览 · p切正文焦点', 'Enter preview · p text focus');
    if (!guide || currentPreview) children.push(row(title, { key: 'preview-title', bold: true, color: 'ide' }, () => setFocus('text')));
    const shown = [];
    if (currentPreview?.binary) shown.push(row(tr('二进制文件不作文本预览', 'Binary file: no text preview'), { key: 'binary', dimColor: true }));
    else if (currentPreview) {
      if (!currentPreview.text) shown.push(row(tr('无可显示内容', 'No displayable content'), { key: 'no-text', dimColor: true }));
      else for (let i = offset; i < Math.min(textLines.length, offset + textRows); i += 1) {
        const rawLine = textLines[i]; const color = kind === 'changes' ? rawLine.startsWith('+') && !rawLine.startsWith('+++') ? 'diffAddedWord' : rawLine.startsWith('-') && !rawLine.startsWith('---') ? 'diffRemovedWord' : undefined : undefined;
        shown.push(row(`${kind === 'files' ? `${i + 1} ` : ''}${rawLine}`, { key: `line:${i}`, color, bold: i + 1 === targetLine }));
      }
    }
    children.push(h(ui.Box, { key: 'preview', flexDirection: 'column', height: textRows, onClick: () => setFocus('text'), onWheel: e => { setFocus('text'); setOffset(v => clamp(v + (e.deltaY > 0 ? 3 : -3), 0, textLines.length - textRows)); } }, shown));
    if (guide) {
      children.push(row(tr('b返回 z放大 ↑↓滚动 r刷新', 'b Back z Zoom ↑↓ Scroll r Reload'), { key: 'guide-help', dimColor: true }));
      return h(ui.Box, { flexDirection: 'column', width, height }, children);
    }
    children.push(row(tr('↑↓移动 Enter查看 p切焦点', '↑↓ Move Enter View p Focus'), { key: 'help1', dimColor: true }));
    children.push(row(kind === 'files' ? tr('g项目 r刷新 o打开 b返回', 'g Root r Refresh o Open b Up') : tr('g项目 m模式 c提交 t历史 o打开', 'g Root m Mode c Ref t Log o Open'), { key: 'help2', dimColor: true }));
    return h(ui.Box, { flexDirection: 'column', width, height }, children);
  }
}

export function apply(ctx, config = {}) {
  const app = createApplication(config);
  const panels = [
    { apiVersion: 1, id: 'files', title: 'Files', icon: 'F', minColumns: 28, order: 80, component: componentFor(app, 'files'), onFileLink: app.onFileLink },
    { apiVersion: 1, id: 'changes', title: 'Changes', icon: 'G', minColumns: 28, order: 81, component: componentFor(app, 'changes') },
  ];
  const cleanups = [];
  for (const panel of panels) {
    const dispose = ctx.tuiPanels.register(panel);
    if (typeof dispose !== 'function') { for (const cleanup of cleanups) cleanup(); throw new Error(`Panel registration rejected: ${panel.id}`); }
    cleanups.push(dispose);
  }
  ctx.tools.register({
    name: 'workspace_panels',
    description: 'Read the configured workspace files and Git changes, or report the live Files/Changes panel registrations. External opening is user-only in the panel.',
    parameters: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: ['status', 'list', 'read', 'changes', 'diff', 'commits'], description: 'Read operation; defaults to status.' }, path: { type: 'string', description: 'Relative path under the configured workspace; required for read and diff.' }, mode: { type: 'string', enum: MODES, description: 'Git working/staged/commit mode; defaults to working.' }, ref: { type: 'string', description: 'Commit ref for commit mode; defaults to HEAD.' } } },
    output: { schema: { type: 'object', additionalProperties: false, required: ['result'], properties: { result: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.result }] },
    timeoutMs: 20000,
    async execute(args = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be an object');
      const action = args.action || 'status';
      if (!['status', 'list', 'read', 'changes', 'diff', 'commits'].includes(action)) throw new Error('Unsupported action');
      if (['read', 'diff'].includes(action) && typeof args.path !== 'string') throw new Error('Relative path is required');
      const value = action === 'status' ? { version, root: app.defaultRoot || process.cwd(), panels: ctx.tuiPanels.list().filter(p => p.id.startsWith('dsh-tui-workspace-panels:')), readOnly: true, externalOpen: 'UI-only' } : await app.execute(action, args);
      return { result: JSON.stringify(value) };
    },
  });
  return () => { for (const cleanup of cleanups) cleanup(); };
}
