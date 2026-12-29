# dsh-float-chat（DSH 悬浮聊天窗）

DeepSeek Harness（DSH）本地插件：在主界面之上提供一个可拖拽的悬浮聊天窗。
它使用独立的草稿会话，不出现在侧栏工作区列表，也不读主会话内容。适合在干活时随手问问题、完善想法。

## 功能

- **悬浮聊天窗**：通过侧栏左下角「悬浮聊天窗」按钮打开或收起。
  可拖动标题栏移动、拖动右下角缩放，位置和尺寸会保存。
- **多标签**：窗口顶部标签栏可开多个独立对话。
  `+` 新建标签，标签上的 `×` 关闭标签。
  关闭后的标签保留在「历史」里。未发过消息的空白标签关闭后直接清理，不计入历史。
- **历史记录**：按最近聊天时间倒序排列。
  点击可切换或重新打开标签，行内「丢弃」会删除草稿会话并归档。
- **独立模型**：每个标签单独选择模型和思考强度。
  切换模型后模型列表保持打开，方便继续选思考强度。
- **图片粘贴**：输入栏左侧的图片按钮可「粘贴剪贴板图片」或「选择图片文件」。
  也可以在输入框直接按 `Cmd/Ctrl+V` 粘贴剪贴板图片。
  发送前可预览缩略图并逐张移除。图片可与文字一起发送。
- **回复操作**：回复下方有「复制」和「插入主输入框」按钮。
- **`@` 文件引用**：输入 `@` 选择文件或目录，宿主只读内联到当前消息。
  默认跟随当前主会话的工作区，也支持绝对路径和带空格的引号路径。
- **`/` 技能调用**：输入 `/` 选择技能。发送后该技能只在当前标签页启用，按需使用。
  未通过 `/` 启用的技能不会被使用。可在输入框上方点击 `×` 停用。
- **字号调节**：标签栏的 `A−` / `A+` 按钮可调节字号（11–18px），设置会持久保存。
- **能力边界**：草稿会话只保留 `web_search` 和 `web_fetch` 工具。
  草稿会话不能读写本地文件，不能执行命令。它不加载工作区的 `AGENTS.md`。
  文件引用是宿主只读附带，不授予模型本地文件工具。

## 环境

- 在 macOS 版 DeepSeek Harness `0.1.7-rc.2` 上实测通过；当前已在 `0.4.0-rc.2` 上正常挂载（`engines.dsh`: `>=0.1.7-rc.2`）。
- 使用 Node.js 内置模块，没有第三方 npm 依赖。

## 安装

本插件通过 DSH profile 的 bundle 机制挂载。npm 包名是 `dsh-draft-window`（[npmjs.com/package/dsh-draft-window](https://www.npmjs.com/package/dsh-draft-window)），仓库名是 `dsh-float-chat`。

### 方式一：从 npm 安装（推荐）

在 DeepSeek Harness 应用内安装（DSH Desktop 与 `dsh web` 通用）：

1. 打开 **Plugins**（插件）页面，点 **Add plugin**（添加插件）。
2. 输入包名 `dsh-draft-window`，点 **Install**。
3. 点 **Enable now**（立即启用）。
4. 如果首次安装后侧栏还没出现按钮，重启 DeepSeek Harness 一次。

命令行安装（适用于非桌面 profile，把 `web` 换成你的 profile 名）：

```bash
dsh plugin --profile web add dsh-draft-window@0.1.1
```

然后重启 DSH。刚发布 24 小时内 pnpm 的冷却策略可能跳过新版本，建议带上 `@0.1.1` 这样的版本号。

### 方式二：从源码安装（link）

1. 把仓库放到固定目录，例如 `~/dsh-plugins/dsh-float-chat`：

   ```bash
   git clone https://github.com/fthzr/dsh-float-chat.git ~/dsh-plugins/dsh-float-chat
   ```

2. 在 profile 的 `node_modules` 下建立链接 `dsh-draft-window`，指向插件目录。

   macOS / Linux：

   ```bash
   ln -s ~/dsh-plugins/dsh-float-chat ~/.dsh/profiles/desktop/node_modules/dsh-draft-window
   ```

   Windows（命令提示符）：

   ```bat
   mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-draft-window" "D:\dsh-plugins\dsh-float-chat"
   ```

3. 编辑 `~/.dsh/profiles/desktop/package.json`：

   - 在 `dependencies` 中加入：

     ```json
     "dsh-draft-window": "link:/绝对路径/dsh-float-chat"
     ```

   - 在 `dsh.profile.bundles` 数组中加入 `"dsh-draft-window"`。

4. 重启 DeepSeek Harness，查看侧栏左下角是否出现「悬浮聊天窗」。

## 使用

- 点击侧栏「悬浮聊天窗」打开窗口。窗口打开时，再点一次会收起。
- 窗口右上角 `×` 和 `—` 只收起窗口，不删除对话。
- 标签栏 `+` 新建对话。标签上的 `×` 关闭标签并保留到历史。
- 标签栏「历史」打开历史列表。列表里可重新打开或丢弃对话。
- 输入框支持 `Enter` 发送、`Shift+Enter` 换行。
- 输入 `@` 引用文件，输入 `/` 选择技能。
- 标签栏 `A−` / `A+` 调节字号。
- 点图片按钮粘贴或选择图片，或在输入框按 `Cmd/Ctrl+V` 粘贴图片。

## 文件

- `package.json`：插件清单，包名 `dsh-draft-window`
- `cordis.patch.yml`：bundle 挂载条目
- `index.js`：宿主部分，负责草稿会话、文件与技能注入、状态保存
- `client.js`：浏览器界面部分，负责悬浮窗、标签、历史、输入补全
- `locale/`：中英文插件名称与简介
- `icon.svg`：插件图标
- `LICENSE`：MIT 许可证

## 数据位置

- 状态文件：`~/.dsh/profiles/desktop/draft-window/state.json`
  （窗口位置、标签、历史列表、每标签模型与已启用技能）
- 对话内容：由 DSH 存在会话目录，例如 `~/.dsh/sessions/_no-cwd/session-<uuid>/`

## 限制

- `@` 引用单条最多附带 8 个路径，单文件最多 24000 字符，总计 48000 字符。
- 二进制文件会被跳过并提示。超长内容会截断并提示。
- 图片支持 PNG / JPEG / WebP / GIF。单张不超过 20MB，一条消息最多 8 张、总大小不超过 40MB。
  模型不支持图片输入时会提示换模型。
- 技能列表依赖当前环境的 DSH 技能服务。
- 未在 Windows 上实测。

## 反馈

欢迎提交 Issue 或 Pull Request。

## 许可证

MIT
