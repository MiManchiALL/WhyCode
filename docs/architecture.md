# 系统架构与开发依赖

[文档地图](README.md#开发与维护) · [Core](../packages/core/src/) · [桌面应用](../apps/desktop/src/) · [构建脚本](../scripts/)

WhyCode 以 Electron Main 管理桌面资源，Core 执行 Agent 逻辑，Renderer 展示状态并接收输入。安装与运行见[本地运行](../README.md#本地运行)。

## 技术栈与进程分工

- **桌面宿主**：Electron，Windows 优先。
- **语言与构建**：TypeScript、Node.js 22.19+、pnpm monorepo、electron-vite。
- **Renderer**：React、Tailwind CSS、Radix UI、Lucide、Streamdown、KaTeX。
- **模型接入**：AI SDK 适配层加 WhyCode 自有 Provider 能力画像。
- **运行时校验**：Zod；模型、IPC、JSONL 和工具边界均 fail-closed。
- **持久化**：append-only JSONL 会话事实源；偏好、密钥和受管资源由 Desktop Main 分别管理。
- **测试**：Node 内置 `node --test`；根命令为 `pnpm test`、`pnpm typecheck`、`pnpm build`。

进程职责：

```text
Renderer (React)
  │ typed IPC
  ▼
Electron Main ── OS / filesystem / safeStorage / processes / windows
  │ host adapters
  ▼
Core ── Agent / protocol / permissions / context / session semantics
  │
  ├─ Provider APIs
  ├─ MCP / Web
  └─ Utility Process / workers for bounded heavy work
```

## 分层约束

1. `packages/core` 不依赖 Electron、DOM 或 Renderer；测试中可独立运行。
2. Renderer 不直接读取密钥、会话文件、项目文件或子进程；它只消费 Main 投影的状态与事件。
3. Main 负责 OS 能力与资源所有权，但不复制 Core 的 Agent、权限或协议判断。
4. 同一事实只有一个权威来源。UI 派生状态、缓存和摘要不能反向成为业务事实源。
5. CPU/内存明显的解析、渲染和转换不得阻塞 Electron Main；使用有界 worker 或 Utility Process。

## 源码目录

```text
apps/
  desktop/
    src/main/       Electron Main、IPC、受管资源与宿主适配
    src/preload/    最小类型化桥接
    src/renderer/   React 应用与交互状态
    src/shared/     桌面端 IPC 类型与唯一会话视图投影
packages/
  core/src/
    agent/          AgentSession 与工具循环
    providers/      厂商画像、注册表和协议适配
    tools/          工具注册、schema 与 Core handlers
    permissions/    权限、审批与副作用边界
    context/        token 计量、microcompact、full compact
    session/        JSONL、恢复、Fork、用户可见事件
    checkpoints/    文件版本、检查点清单与恢复事务
    workspace/      工作区绑定、文件与进程 IO
    tasks/          TaskPlanState 与计划工具控制器
    consensus/      Main/B/C 协商协议
    subagents/      子代理画像、工具与终态通知
    instructions/   AGENTS 项目指令发现与投影
    skills/         Skill 发现、冻结、读取和请求投影
    attachments/    图片附件事务与派生图
    auxiliary/      辅助模型识图
    pdf/            PDF 输入、处理与读取
    mcp/            MCP 目录与延迟工具发现
    prompts/        稳定 System 与压缩提示
remote/             Linux SSH 进程与 PTY 组件
remote-host/        Windows 主机连接、进程与原生截图组件
workspace-runtime/  按需运行环境的锁文件与普通命令脚本
scripts/            远端组件与运行环境资源构建入口
docs/               文档地图、产品验收、技术主题与开发流程
.agents/skills/      WhyCode 项目级开发 Skill
```

新增目录前先确认现有模块没有该职责。一次性帮助函数留在拥有者附近；只有存在两个真实消费者时才提取共享模块。

## 开发依赖与缓存

pnpm 包 store、元数据缓存和 Electron 下载缓存使用工具默认的共享位置，仓库不覆盖路径；开发者可通过本机配置调整位置。pnpm store 应与项目处于同一磁盘卷，以便复用包文件的硬链接。

各项目保留自己的 `node_modules` 和 `node_modules/.pnpm` 依赖树；版本由 `pnpm-lock.yaml` 锁定，包管理器版本、依赖补丁与安装脚本许可仍由仓库配置管理。构建产物和 Vite 等项目缓存保留在项目内。用户配置和会话数据的存储不属于开发依赖缓存。

Desktop 直接声明 Lexical 已使用的 `react-error-boundary`，复用其按输入变化重置错误状态的能力。React 根节点负责上报异常，[Markdown 组件](desktop/markdown.md#解析与代码块)负责隔离单条内容的渲染失败。

Windows 本机在 PATH 和常见安装目录中找不到 Git Bash 时，Main 才加载已有的 Koffi，调用 `RegGetValueW` 读取安装目录。这样可直接读取 Unicode 路径，避免启动外部进程并解析依赖系统代码页的输出。Core 对所有候选目录执行相同的文件检查。

Core 创建[模型交互终端](tools/commands.md#模型交互终端)时才加载 `@xterm/headless`。它与用户终端的 `@xterm/xterm` 保持同一版本，在没有 DOM 的宿主中处理光标定位、换行和备用屏幕切换。单靠移除控制序列无法还原重绘后的画面。Core 在读取时从模拟器取得当前画面，历史输出由日志保存。终端结束时释放模拟器，预览缓存只保留最后一屏文字。

### SSH 与搜索资源

SSH 组件由[`scripts/build-remote.mjs`](../scripts/build-remote.mjs)在 Desktop 的 dev/build 前构建，开发机需要 Go 1.25+，依次使用 `WHYCODE_GO`、项目内 `.cache/toolchains/go/bin/go` 或 PATH 中的 Go。模块和编译缓存位于 `.cache/go`、`.cache/go-build`。

两种 Linux 架构的产物位于 `apps/desktop/resources/remote`，源文件摘要相同时复用。[`scripts/remote-search.mjs`](../scripts/remote-search.mjs)同时准备固定版本的官方 ripgrep，Windows 构建另附本地 x64 和 ARM64 程序。

首次构建从 GitHub 下载归档，按固定 SHA256 校验后缓存于 `.cache/remote-search`，用系统 `tar` 提取程序和许可文本。分发应用时须携带完整 resources 目录，服务器直接使用随附的程序。

### 网页转换器

HTML 正文提取使用 [oh-my-pi 的 omp-web](https://github.com/can1357/oh-my-pi/tree/af0d85ba161a0e1bfbeab53aa5676a9438b2d13c/crates/web)。按段落权重挑选单篇文章容易遗漏文档章节和讨论回复，原有 JavaScript 转换还要复制大型 DOM。现在隔离进程通过 Neon 的 Node-API 绑定直接用同一棵树筛选内容、解析内嵌数据并生成 Markdown。网络请求仍由桌面宿主负责。

[构建脚本](../scripts/build-web-renderer.mjs)下载固定提交，校验 SHA256 后只提取所需 Rust 模块。生成独立 Markdown 时，片段链接也要按文档基址解析，脚本会调整上游保留相对片段的分支。原生模块按 [Cargo.lock](../web-renderer/Cargo.lock) 构建。源码与编译缓存保留在 `.cache/web-renderer`，不进入应用。分发时携带 `apps/desktop/resources/web-renderer` 中的原生模块和第三方许可声明。更新上游版本时同步校验归档摘要、模块声明、依赖版本和提取测试。

### Windows 主机资源

Windows 主机组件由[`scripts/build-remote-host.mjs`](../scripts/build-remote-host.mjs)构建，Go 版本以 `remote-host/go.mod` 为准，使用相同的工具链查找顺序；Go 模块和编译缓存沿用工具默认位置。

EasyTier 在 Windows 开发机使用 Rust 1.95+ 的 MSVC 工具链及 Visual Studio C++ 构建工具，从固定版本的上游源码构建。源码、protoc、Windows 链接支持库和许可证经 SHA256 校验后缓存于 `.cache/remote-host-dependencies`；Cargo 包缓存沿用默认位置，编译产物留在该源码缓存中，构建参数未变时复用组网程序。

EasyTier 构建关闭默认功能，仅启用 `wireguard` 和 `socks5`（包含用户态端口转发及 `smoltcp`），启用静态 CRT，并将可选抓包库 `Packet.dll` 改为延迟加载。WhyCode 使用 TCP 与 no-TUN，不分发 Npcap、网卡驱动或系统服务。构建检查 PE 启动依赖，并在屏蔽抓包库的隔离目录启动程序，避免开发机已安装的库掩盖缺依赖。

产物位于 `apps/desktop/resources/remote/windows-host`，包含程序、许可证和 Go 依赖声明；首次构建需要访问 GitHub，接收连接包的电脑无需下载依赖或编译器。
