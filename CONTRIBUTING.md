# Contributing to WhyCode

WhyCode 仍处于 Alpha 阶段。欢迎缺陷修复、测试、文档和边界清晰的功能改进。较大的协议、权限、持久化或界面结构变更先明确目标与边界；外部贡献通过 Issue 沟通，维护者已确认的任务无需重复发起审批。

通用代码质量见 [AGENTS.md](AGENTS.md)。按[文档地图](docs/README.md)查找模块机制、界面约束及相应协议。修改跨层契约或资源生命周期前，核对[开发流程与检查清单](docs/development.md)。

## 开发环境

Node 和 pnpm 版本以 [package.json](package.json) 的 `engines`、`packageManager` 为准。Go 需同时满足 [Linux SSH 组件](remote/go.mod) 和 [Windows 主机组件](remote-host/go.mod) 的版本要求。Windows 组网程序和网页转换器的 Rust/MSVC 构建要求及启动步骤见 [README](README.md#本地运行)，缓存与资源构建见[开发依赖与缓存](docs/architecture.md#开发依赖与缓存)。修改 Core 后重启 dev，不能依赖 Electron Main 热载。

## 分支与 PR

一个功能分支围绕一个明确目标；从已同步的 main 开始，或续用适合当前任务的分支。检查并保护现有未提交改动，不覆盖其它任务成果。不要为普通任务增加长期 develop 分支。

默认分工：Agent 完成实现、相关文档、定向验证、自查和本地 commit，并在回复中直接给出 PR 标题与说明；维护者通过 WhyCode 推送功能分支、在 GitHub 创建 PR、验收后合并。只有明确授权时，Agent 才代为推送、创建或合并 PR。GitHub 上的动作与本地 commit 分开授权。

流程为：功能分支 → 本地验证与提交 → 推送分支 → PR → CI 通过与维护者验收 → GitHub 合并。默认 Squash merge，让 main 中一个提交对应一个完整改动。合并后同步本地 main；确认 PR 已合入、分支没有新增或未提交工作后，再按清理授权删除本地分支。远端分支由仓库设置在合并后删除。

提交格式为 `<type>(<scope>): <中文说明>`，scope 可省略；type 使用 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci` 或 `chore`。说明描述最终结果，不记录尝试过程。PR 写清问题、最终行为、实际验证及未测边界；修改范围变化时同步重写标题和说明。

main 的保护规则要求通过 PR、CI 成功且分支与 main 同步，禁止强推和删除；独立维护不要求另一人批准。CI 状态必须属于待合入的最新改动。规则由 GitHub 仓库设置执行，提交工作流文件本身不会启用分支保护。

## 验证规则

本地默认运行能覆盖本次行为变化的最小测试集合。根据实际调用方选测试，不机械限制为同名文件，也不默认跑完整包或全仓。共享契约变化、失败或证据不足时扩大范围；已通过且未被后续改动影响的结果，不因 commit、push 或重复验收而再跑。定向选择测试不意味着统一关闭并发。

| 改动 | 本地验证 |
|---|---|
| 纯文档 | 核对事实、相对链接、引用及 `git diff --check`；不跑应用测试或构建 |
| 独立函数、组件逻辑 | 相关测试文件或用例；类型变化时检查受影响包 |
| 公共类型、状态归约、事件、工具协议 | 拥有者及受影响消费者的测试、相关包类型检查；跨包接口变化做全仓类型检查 |
| 浏览器、进程、取消、持久化与恢复 | 定向回归及相关真实入口，覆盖中止、迟到事件、失败和清理 |
| 构建配置、资源、包导出、运行入口 | 相关测试、生产构建及实际入口检查 |
| 依赖与 SDK | 检查受影响的行为、类型和构建，按[安全例外规则](docs/dependency-security.md)审计对应依赖图 |

测试使用 Node 内置运行器。从仓库根目录定向运行，例如：

```sh
pnpm --filter @whycode/desktop test src/main/browser-execution.test.ts
pnpm --filter @whycode/core exec node --test src/session/view-events.test.ts
pnpm --filter @whycode/desktop typecheck
git diff --check
```

桌面包的 `test` 入口先完成 Electron 官方安装，再并行运行用例。若绕过该入口直接调用 `node --test`，首次安装或更新 Electron 后须先执行 `pnpm --filter @whycode/desktop exec install-electron`，避免多个测试同时安装、启动同一份程序。

Windows 主机集成测试位于 `apps/desktop/src/main/remote-host/hosts.test.ts`，先运行 `node scripts/build-remote-host.mjs` 准备资源；测试使用隔离目录、临时密钥和真实组件，并通过本机临时中继验证无抓包库的组网链路。`WHYCODE_TEST_HOST_SCREENSHOT=1` 启用交互桌面的测试窗口截图；`WHYCODE_TEST_HOST_RELAY=tcp://节点:端口` 将中继替换为指定公网节点。同机双端测试不能替代两台电脑、不同网络及防火墙环境的实际验收。Go 像素与编码测试在 `remote-host` 目录执行 `go test ./...`；组网程序的启动依赖与隔离启动检查由资源构建执行，复用缓存时也执行。

需要定位一个用例时，将 `--test-name-pattern="用例名"` 放在测试文件前，并核对实际执行数量。仅修改测试筛选条件、漏选用例或全部 skip 不能作为通过证据。不要为了满足清单而新增只复述实现的测试。

涉及并发与资源的回归用例用可控制的事件、屏障或 Promise 固定顺序，避免靠固定 sleep 碰概率。测试拥有并清理自己的临时目录、端口、进程和全局状态；尽量运行真实实现，只替代昂贵或不确定的外部边界。断言实际文件、页面、持久状态和释放结果，不只检查成功文案。仅单跑通过而并发失败仍是待修问题。

全仓检查由 CI 承担；本地只有在用户要求、排查 CI 失败或改动确实无法缩小影响范围时执行。CI 尚未对当前提交运行，或所需环境无法运行时，必须标明待验证，不能把本地定向通过写成全仓通过。共享协议、平台行为和真实服务的验收不由 CI 绿灯自动替代。

## CI

[工作流](.github/workflows/ci.yml) 是执行命令和触发条件的唯一来源：PR、main 更新及手动运行触发，更新同一分支时取消过期任务。固定状态检查名为 `CI`；工作流始终触发，在内部区分纯文档改动，避免必需检查一直等待。

代码 PR 在 Windows 上锁定安装依赖，运行类型检查、自动化测试和生产构建。纯文档改动只检查 diff；相对链接与内容一致性由本地文档检查负责。依赖清单、锁文件或补丁变化时审计对应 Node 依赖图，Office 独立审计。新增未知路径默认按代码处理，重命名同时检查原路径；不维护复杂的测试依赖推算器。

CI 使用标准托管运行器和无密钥测试，不读取个人配置、真实会话或模型凭据。桌面截图、Office 集成等显式启用的用例仍按其环境要求单独验收；报告列出跳过项。不要用忽略失败、降低断言或扩大 skip 范围换取绿灯。

首次接入需先推送功能分支并创建 PR，让 `CI` 对该提交执行，维护者确认通过后合并。若 GitHub 保护规则尚未配置或检查尚未运行，在[交接便签](docs/handoff.md)记录剩余步骤。

## 安全与隐私

- 不提交 API Key、令牌、Cookie、私钥、真实会话数据或本机配置。
- 示例路径、账号和服务地址使用无身份含义的占位值；日志、截图和测试夹具提交前脱敏。
- 不提交构建产物、node_modules、scratch 或外部参考项目源码。
- 如果密钥曾进入 Git 历史，即使当前文件已经删除，也应立即轮换并清理历史。
