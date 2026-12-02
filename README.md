# CCDeck

在 Windows 上管理 VPS 里的 Claude Code / Codex 对话的桌面小工具。Claude 跑在 VPS 的 tmux 里，CCDeck 用 SSH 接进去，按项目开标签页。

- **按项目分标签**：每个项目对应一个 tmux 会话 `cc-<项目>`。点项目名就会接入，会话不存在时自动新建并启动 `claude`。
- **断线自动重连**：网络断开后自动重连回原来的 tmux 会话，不用手动 ssh、`tmux attach`。重启程序后，上次开着的标签也会恢复。
- **同一项目并行做两件事**：点「＋ 并行任务」，会再开一个独立会话 `cc-<项目>--<任务名>`，启动命令可以选 claude 或 codex。可以勾选建立独立的 git worktree（位置是 `<项目目录>-wt/<任务名>`，分支是 `ccdeck/<任务名>`），两个对话就不会改到同一份文件。
- **文件传输**：左边是 VPS，右边是本机。可以选中后点按钮传，可以在两边之间拖动，也可以从资源管理器直接拖到 VPS 那一栏。支持文件夹，有进度显示。
- **截图和文件发给 Claude**：剪贴板里是截图时，在终端按 Ctrl+V 会自动上传到 `~/.ccdeck/inbox/<项目>/`，并把路径填进对话。把文件拖进终端效果一样。
- **SSH 终端**：侧栏「💻 SSH 终端」开一个连到 VPS 的普通 shell 标签。每个 shell 都跑在自己的 tmux 会话 `cc-ssh-1`、`cc-ssh-2`… 里，和项目标签一样断线自动重连、关掉标签不丢。点按钮时如果有没打开的 shell 会话就接回去，没有才新建；按钮下面列出所有 shell 会话，点 × 结束。
- **用量看板**：显示 Claude 订阅的 5 小时 / 7 天额度，以及 Codex 的额度，每次切过去都会查询一次。

## 安装（Windows）

1. 在 VPS 上运行 `./build-win.sh`，生成 `dist/ccdeck-setup/` 文件夹，大约 1MB。在 Windows 的 PowerShell 里把它传过来：
   ```
   scp -r 你的VPS:~/claude_assist/dist/ccdeck-setup .
   ```
   双击里面的 `install.cmd`。脚本会从 npmmirror（失败时改用 GitHub）下载 Electron 运行时，大约 110MB，校验 SHA256 后装到 `%LOCALAPPDATA%\CCDeck`，并在桌面创建快捷方式。
   **以后更新**：重复上面两步就行。运行时已经装过会跳过，只替换约 1MB 的程序文件。
2. 第一次启动会弹出「设置」，需要填：
   - **主机 / 端口 / 用户名**：VPS 的地址。如果 `C:\Users\你\.ssh\config` 里已经配过，可以用下拉框直接导入。
   - **私钥文件**：比如 `C:\Users\你\.ssh\id_ed25519`。私钥有密码的话，把密码填在「私钥密码」里。
   - 点「测试连接」，成功后保存。
3. 在设置里也能增删项目，每个项目有四项：标识、显示名、VPS 上的目录、启动命令。

配置保存在 `%APPDATA%\ccdeck\config.json`。密码用 Windows DPAPI 加密保存。第一次连接时会记录主机指纹，之后指纹变了会拒绝连接。

## 终端操作

| 操作 | 效果 |
|---|---|
| Enter / Shift+Enter | 发送 / 换行（Shift+Enter 发送的是 ESC+回车，Claude Code 会把它当作换行） |
| Ctrl+V | 粘贴文字；剪贴板是图片时上传并填入路径 |
| 选中文字后按 Ctrl+C / Ctrl+Shift+C | 复制（没选中文字时 Ctrl+C 是中断） |
| 右键 | 有选中文字就复制，否则粘贴 |
| 鼠标滚轮 | 翻 tmux 历史（设置里可以关掉 tmux 鼠标模式） |
| 按住 Shift 拖动 | 选中文字（tmux 开着鼠标模式时）。松开 Shift 后选区还在，再按 Ctrl+C 复制 |
| 会话已退出时按回车 | 重新接入 |
| F12 / Ctrl+Shift+R | 开发者工具 / 重载界面 |

关掉标签页（标签上的 ×）只是断开连接，VPS 上的会话还在。要真正结束会话（kill tmux session），有两个入口：终端工具栏的「⏻ 结束会话」，或者把鼠标移到侧栏的会话行上，点右边出现的 ×。

左上角的 ☰ 可以收起或展开侧栏，程序会记住你上次的选择。

终端工具栏（从左到右）：🧹 清空（Claude 发 `/clear`，Codex 发 `/new`，按会话里实际运行的程序判断）、⟳ 重连、🖼 粘贴截图、📎 发送文件、📁 项目文件、⏻ 结束会话。

自动重连：网络断开后会自动重试。另外在三个时机会立即检查一次：窗口切回前台、网络恢复、电脑唤醒（唤醒时所有标签直接重连）。被分离的会话只有在 VPS 上还存在时才会自动接回，已经结束的会话不会被重新创建。

## 开发 / 打包

```bash
npm install
npm start            # 需要图形界面
./build-win.sh       # 生成 Windows 安装文件夹 -> dist/ccdeck-setup/
```

结构：`main.js` 是主进程，负责 SSH/tmux、SFTP 和用量查询；`preload.js` 是 IPC 桥；`renderer/` 是界面，终端用 xterm.js。

用量的数据来源：Claude 的额度读的是 VPS 上 `~/.claude/.credentials.json` 里的登录令牌，查询的是 Claude Code `/usage` 用的同一个接口（这个接口不是公开 API，以后可能会变）。Codex 的额度取自 `~/.codex/sessions` 里最近一次调用记下的 rate_limits。
