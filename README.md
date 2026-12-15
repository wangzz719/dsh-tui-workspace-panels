# Workspace panels / 文件与 Git 变更侧栏

Read-only Files and Changes side panels for **dsh-tui 0.20.2, Panel API 1**. The plugin uses the host React and UI components, without importing private UI modules or bundling React/Ink.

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

## Read-only and safety

The plugin provides no file editing, Git add/commit/rebase/push, or automatic external opening. File paths stay inside the selected root; traversal, symlinks, filesystem roots, common sensitive/system directories and credential/key filenames are blocked.

Directory entries are bounded. Text previews read up to 128 KiB and per-file diffs up to 256 KiB; truncation and filtering are reported. Binary files are not previewed as text. Historical files whose parent directory has disappeared may be filtered by the path-safety checks.

Git runs with argument arrays, timeouts and output limits. External diff/textconv, fsmonitor and optional index writes are disabled. The `workspace_panels` tool mirrors read operations under the configured root and reports live panel registrations; external opening remains UI-only. A temporary UI root change does not alter the tool's configured default.

## Verify

```sh
node --check index.mjs
node --check backend.mjs
node verify-backend.mjs
node verify-requests.mjs
```

The standalone checks use owned temporary files and injected Git outputs. Optional real-repository verification is read-only:

```sh
DSH_PANELS_TEST_ROOT=/path/to/repository DSH_PANELS_TEST_REF=HEAD node verify-backend.mjs
```

Version 0.1.1 was installed and verified through live registration and read operations. Backend checks, request-state checks and a UI/UX source review passed. Real screen rendering, light/dark contrast and external opening have not been visually exercised. Installation or source review is not visual acceptance.

The folder/diff icon is original artwork. Code and artwork are released under MIT; see [LICENSE](LICENSE).
