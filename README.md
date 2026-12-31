# Workspace panels / 文件与 Git 变更侧栏

Read-only Files and Changes side panels for **dsh-tui, Panel API 1**. The plugin uses the host React and UI components, without importing private UI modules or bundling React/Ink. Opening links from Chat requires the optional **0.22.2** host patch below.

## Install

Clone this repository, then install its directory as a local bundle using the DSH Plugin Manager. The package declares `dsh.bundle.patch` and requires no dependencies or install scripts.

The default project is the current workspace. Set the plugin's `rootPath` configuration to pin a project; `g` changes it for the current session only. The plugin does not rewrite the profile itself.

## 使用

- `Ctrl+B` 打开侧栏，选择 **Files / Changes**；或通过 `/panel` 选择面板。最终 ID：`dsh-tui-workspace-panels:files`、`dsh-tui-workspace-panels:changes`。
- `↑/↓`、`j/k` 选择条目，`Enter` 进入目录或预览；`p` 切换列表/正文焦点。正文用上下键、PgUp/PgDn 或滚轮滚动。
- `g` 输入项目路径，`r` 刷新，`o` 显式请求系统关联程序打开选中条目。路径/ref 从空白输入，Enter 应用、Esc 取消；支持终端原生文本粘贴。
- **Files**：`b` 返回上级目录。
- **Changes**：`m` 切换工作区/暂存/提交模式，`c` 输入 commit/ref，`t` 选择最近提交。提交 diff 相对第一父提交，支持 root commit。
- 若标签未显示，在 `/settings` 的侧栏列表中启用 Files/Changes；插件保留用户已有的面板选择。面板过矮时增加终端高度。

## 在 Files 中打开会话链接（可选）

在支持超链接的全屏 TUI 中，普通单击会话里的本地文档链接，例如 `[使用说明](./README.md#L11)`。Files 会自动展开、选中文件并聚焦正文。`#L11`、`#L11-L15` 和 `:11:2` 定位到起始行并加粗该行。按 `p` 回到文件列表，按 `o` 才会请求系统打开文件。

Panel API 1 不提供会话链接点击事件。以下命令在**仓库目录**执行，只修改指定 dsh-tui 0.22.2 安装的面板注册、文件点击和 Markdown 渲染模块，影响该 profile 的所有会话。先用 `dsh-tui version` 核实 `profile` 路径。脚本校验版本和文件指纹，不适配的版本或本地改动会中止操作。

```sh
TUI="$HOME/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui"
node patch-tui.mjs status "$TUI"
node patch-tui.mjs apply "$TUI"
```

完全退出并重新启动 `dsh-tui`，在本仓库的会话中单击 [使用说明](./README.md#L11) 验收。要恢复原行为，执行 `node patch-tui.mjs revert "$TUI"` 后重启。重新安装或升级 TUI 可能覆盖补丁；升级后请先检查版本，不要强行套用。

相对链接按会话工作目录解析，Files 默认只预览当前项目内的文件。例外是当前 profile 安装的 dsh-tui 手册（`guide/dsh-tui-guide/` 下的 Markdown）：单击后只读预览这一份文档，按 `b` 或点击「返回项目文件」回到原项目。手册预览不切换项目、不列出安装目录，也不扩大 `workspace_panels` 工具的读取范围。

目录、其他项目外文件、PDF、常见 Office 文档和图片沿用文件菜单；网页仍交给浏览器。若 Files 未启用或终端不够宽，文件菜单仍可用。终端或 IDE 自行接管的点击不会到达 TUI。

## Read-only and safety

The plugin provides no file editing, Git add/commit/rebase/push, or automatic external opening. Project browsing and tool reads stay inside the selected root; traversal, symlinks, filesystem roots, common sensitive/system directories and credential/key filenames are blocked. Only the UI can preview a linked Markdown chapter of the installed TUI guide outside the root.

Directory entries are bounded. Text previews read up to 128 KiB and per-file diffs up to 256 KiB; truncation and filtering are reported. Binary files are not previewed as text. Historical files whose parent directory has disappeared may be filtered by the path-safety checks.

Git runs with argument arrays, timeouts and output limits. External diff/textconv, fsmonitor and optional index writes are disabled. The `workspace_panels` tool mirrors read operations under the configured root and reports live panel registrations; external opening remains UI-only. A temporary UI root change does not alter the tool's configured default.

## Verify

```sh
node --check index.mjs
node --check backend.mjs
node verify-backend.mjs
node verify-requests.mjs
```

With Node 24 and the `TUI` path above, run `node verify-links.mjs "$TUI"` to check the patch, rollback, formatter, click callbacks and file reads on temporary copies. Inside DSH (`DSH_INSTALL_DIR` set), this also sends synthetic mouse events through the host Ink renderer with the sidebar open and closed. Run `node verify-clicks.mjs "$TUI"` separately to test the installed version. Neither check launches a browser or verifies physical mouse input.

The standalone checks use owned temporary files and injected Git outputs. Optional real-repository verification is read-only:

```sh
DSH_PANELS_TEST_ROOT=/path/to/repository DSH_PANELS_TEST_REF=HEAD node verify-backend.mjs
```

Version 0.1.1 was installed and verified through live registration and read operations. Backend checks, request-state checks and a UI/UX source review passed. Real screen rendering, light/dark contrast and external opening have not been visually exercised. Installation or source review is not visual acceptance.

The folder/diff icon is original artwork. Code and artwork are released under MIT; see [LICENSE](LICENSE).
