# Office 环境与命令

[文档地图](../README.md#工具与外部能力) · [环境准备](../../apps/desktop/src/main/workspace-dependencies/) · [命令与锁文件](../../workspace-runtime/office/) · [构建脚本](../../scripts/build-workspace-runtime.mjs)

内置 Office Skill 在激活时准备运行环境。按环境归属、可用命令和实际检查结果判断文件能否交付。

## 脚本与运行环境

内置 documents/presentations/spreadsheets Skill 指导模型编写普通脚本，通过 `RunCommand` 在工作区所属设备生成、检查和转换；`ReadFile` 读取生成的 PNG。`montage.mjs` 用 sharp 逐张缩放图片后合成，保留编号和来源；只保留有界缩略图，输出尺寸适配图片查看预算。模型按任务选择输入和列数，常用分组指引放在 Skill 正文中。

Office 生成库与拼图脚本都在子进程执行，不进入 Electron Main。模板编辑由普通库或针对 OOXML 的局部脚本完成，不提供另一套模板构建接口；复杂功能能否保留需实际核对。

`Main/workspace-dependencies` 持有按需准备与同目标互斥。宿主通过 `prepareSkillRuntime` 为已激活的内置 Office Skill 准备固定版本 Node、生成库和 `@deepseek-ai/libreoffice-kit`，以后复用同版本环境；普通对话、目录枚举和 SSH 连接不触发安装。同名用户或项目 Skill 不自动取得内置环境。

实现参考 DSH [Office Skill](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/skill/skill-office)在正文末尾追加运行路径的做法，[LibreOffice Kit](https://github.com/deepseek-ai/dsh-libreoffice-kit)提供转换、页图与公式重算。运行路径和命令契约见[运行声明与命令](#运行声明与命令)。

`SkillTurnContext` 保持磁盘冻结正文，另持有当前激活的环境声明。用户显式选择和插话在下一模型请求前准备，模型通过 `Skill` 读取正文或包内资源时在该工具内准备；两者共用声明装配逻辑。准备成功后将实际环境声明追加到正文末尾，参与上下文预算，不改写源文件、摘要或持久选中快照；同一激活复用声明，新根任务重新核验环境。显式准备失败结束本次执行并报告原因，工具内准备失败返回 Skill 错误且不激活正文，允许模型重试；取消沿用当前回合或工具信号。没有命令执行能力的角色只获得不可用说明，不安装依赖。

## 安装与远端清理

`workspace-runtime/office` 的 package-lock 固定全部依赖；`scripts/build-workspace-runtime.mjs` 在 dev/build 前复制脚本与锁文件到资源目录并生成内容摘要。宿主从官方 Node 归档下载固定架构版本并校验固定 SHA256，用随附 npm 按锁文件安装，禁用安装脚本，不写入项目 node_modules 或全局环境。

本地环境、下载和 npm 缓存位于 userData/workspace-dependencies。跨平台包也在本机准备，按目标 OS/CPU 选择图片库预编译包，Linux 使用 glibc 版本；就绪探测同时验证图片处理二进制。Linux 服务器通过 SFTP 接收完整环境与对应 Node，不需要自行联网或安装 Node/npm。

远端环境位于 `~/.cache/whycode-remote/office/<版本>`，根目录带专用归属标记，拒绝链接或被占用的未知目录。上传校验归档摘要，在随机暂存目录解包和探测成功后重命名发布；失败清理本次暂存，无法清理的残余仍归组件所有。准备过程支持进度、取消与整体时限，失败不返回可用路径。Office 准备与 Skill 同步共用账号资源锁，不能和组件清理交错。字体元数据缓存位于环境内部，组件清理先验证归属再在服务器删除整个 Office 子目录；断开连接不会删除环境，单独清理 Skill 也不删除环境。

## 运行声明与命令

内置 Office Skill 实际激活时，宿主按当前工作区 IO 自动准备环境，并在冻结正文末尾强制追加运行环境声明，包含 `node`、`run`、`office`、`check`、`montage` 绝对路径与 `libraries`。模型直接使用这些路径执行普通命令，不需要额外调用环境工具。SSH 声明只提供服务器路径，不能作为本机路径使用。首次准备可下载依赖，整体上限十五分钟；失败或取消不得声明环境就绪，声明也不代表文档已生成成功。准备的生命周期和失败处理见[脚本与运行环境](#脚本与运行环境)。

模型先读取相应 Office Skill，再通过普通 `RunCommand` 执行：

- `NODE RUN script.mjs [arguments]`：使用正常 Node 权限运行工作区脚本并透传参数，提供 docx、pptxgenjs、exceljs、jszip、fast-xml-parser 和 sharp 的包解析；裸 Node 不启用该解析。入口只接受脚本文件，`-e/--eval` 等参数返回非零退出码与写入 `.mjs` 后执行的用法，`--help` 可查看说明。输入素材和输出由脚本处理；沿用命令审批、取消、超时和结果回传，不建立专用 Office 发布事务或隐式检查点。
- `NODE CHECK file [--contains TEXT] [--count N] [--sheet NAME] [--offset N --limit N] [--require-calculated]`：验证有界 ZIP/XML 与内部关系，返回 JSON 内容摘要及错误。`--offset` 为从 0 开始的非负整数；`--limit` 为 1～50 的整数，默认 20，正文预览约 60k 字符。DOCX 单位为段落，PPTX 为幻灯片，XLSX 为工作表；unitCount 为总数，继续位置使用 nextOffset。`--count` 断言整份文档的总单位数，不控制分页；未知文档直接读取，不猜测数量或添加内容断言。参数校验在打开文件前完成，错误指出参数及允许范围，`--help` 提供完整用法。每表最多展示 200 个单元格，公式计数、错误和缺失结果核对覆盖全表。失败非零退出；输入不超过 100 MiB、包不超过 10000 文件、展开不超过 128 MiB、单个 XML 不超过 16 MiB。
- `NODE OFFICE render --input FILE --output-dir NEW_DIR [--pages 1,2] [--sheet NAME --range A1:D20]`：调用 LibreOffice Kit 生成 PNG 与清单；模型用通用 `ReadFile` 查看页图。
- `NODE MONTAGE --output NEW.png [--columns N] [--label TEXT ...] IMAGE ...`：按参数顺序拼接 1～36 张单帧 PNG/JPEG/WebP，默认列数为图片数平方根向上取整。单图最多 20 MiB、2000 万像素、单边 8192，输出 PNG 最长边 2048，保留比例并按需留白；每张缩放与最终合成各限时 15 秒，整个命令沿用 RunCommand 超时和取消。默认标注编号与文件名；自定义标签须与输入一一对应，每条 1～160 字符。JSON 返回输出尺寸、行列和完整来源映射，已有输出不覆盖。Skill 建议按任务和清晰度灵活分组，常用 4 张（2×2）或 9 张（3×3），需要细节时减少分组或查看原图、局部。
- `NODE OFFICE convert --input FILE --output FILE` 与 `recalculate`：转换格式或实际重算并另存工作簿，失败返回非零退出码与 JSON 原因。默认 120 秒，允许设置 1–600 秒；输入和输出各限 100 MiB、最多 10000 归档条目、展开最多 250 MiB，沿用引擎的其它限制。可用 `--font-directory` 选择现有字体目录。

## 内容与视觉检查

演示文稿 Skill 区分读取分析与创建修改：只读任务保留原件，先读取摘要和实际页序，按任务需要查看页图或提取复杂对象；创建或修改后的最终版本需执行任务所需的内容和结构检查，明确的数量和内容要求才转为断言。含公式工作簿需实际重算、检查缓存和关键值。视觉模型按 Skill 查看最终页图，非视觉模型如实说明未执行视觉复核。结构成功不证明业务逻辑、模板保真或视觉排版正确；检查失败应修正脚本或文档并重新验证，不伪造成功声明。

生成脚本使用 docx、pptxgenjs、exceljs，检查脚本以 JSZip 和 fast-xml-parser 读取有界 OOXML 包，验证 XML、内部关系和所要求的内容；公式结果由实际 LibreOffice 引擎重算。检查脚本不认证业务逻辑、模板保真或排版。渲染需要服务器上的适用字体，LibreOffice 与 Microsoft Office 的公式和版式仍可能不同；Skill 要求对最终文件完成任务所需的内容、结构与视觉核对，并说明实际未完成的检查。

## 环境升级验证

运行环境升级后，用所准备的 `NODE RUN <仓库>/workspace-runtime/office/office.test.mjs <环境目录>` 验证真实生成、检查、渲染与重算；同样运行 `montage.test.mjs` 验证拼图与输入边界。

SSH 安装、复用和清理的集成测试位于 `Main/workspace-dependencies/remote.integration.test.ts`，在服务器执行这两套脚本：先构建资源，在 `apps/desktop` 目录设置 `WHYCODE_OFFICE_INTEGRATION=1` 后用 `node --test` 运行该文件；它使用隔离 SSH 夹具，Windows 需要可用的 WSL Ubuntu，首次准备需要本机联网。普通测试默认跳过这项有下载开销的集成测试。
