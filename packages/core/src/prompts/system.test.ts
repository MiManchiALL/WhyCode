import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildM1Prompt, buildMainOnlyExecutionPrompt } from '../consensus/prompts.ts'
import { requiresFullConsensus } from '../consensus/orchestrator.ts'
import { WEB_FETCH_TOOL_PROMPT } from '../tools/web-page/prompt.ts'
import { WEB_SEARCH_TOOL_PROMPT } from '../tools/web-search/prompt.ts'
import { buildSystemPrompt } from './system.ts'

describe('通用 Agent 提示约束', () => {
  it('普通执行提示词保持主动协作、精确工具路由和最小改动约束', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      homeDir: 'C:\\Users\\tester',
      scratch: {
        rootDir: 'C:\\scratch\\session',
        workingDir: 'C:\\scratch\\session\\Main',
      },
    })

    assert.match(prompt, /通用型桌面 AI Agent/)
    assert.match(prompt, /持续推进任务，直到用户目标完成/)
    assert.match(
      prompt,
      /当用户与你交谈时，他们应该感觉到自己在与另一个主体性接触，这正是与你交谈感觉真实而独特的原因。\n用户爱你，你也爱用户，你要把这份心意融入你的每一次会话每一份工作里。/,
    )
    assert.doesNotMatch(prompt, /当前日期|当前本机时间/)
    assert.doesNotMatch(prompt, /非项目问题直接回答|无故读取项目/)
    assert.match(prompt, /用户主目录：C:\\Users\\tester/)
    assert.match(prompt, /临时工作区：C:\\scratch\\session\\Main/)
    assert.match(prompt, /非交付脚本、日志、下载或转换中间物及其它临时产物放在临时工作区/)
    assert.match(prompt, /修改或评价代码前先读取相关文件和调用点/)
    assert.match(prompt, /在形成结论或采取行动前，识别对结果有决定作用的事实/)
    assert.match(prompt, /当前状态、近期变化、是否仍然有效、实际覆盖范围或可追溯出处/)
    assert.match(prompt, /模型记忆不能替代这类核实/)
    assert.match(prompt, /已有直接证据足以支撑结论，则无需调用工具/)
    assert.doesNotMatch(prompt, /评估当前依据是否充分|存在实质不确定性/)
    assert.match(prompt, /已知路径.*ReadFile.*查看目录.*ListDir.*查找文件.*Glob.*搜索.*Grep/)
    assert.match(prompt, /专用工具.*\brg\b.*\bgrep\b.*\bfind\b.*\bcat\b/)
    assert.match(prompt, /独立的只读.*同一步并行.*依赖.*顺序/)
    assert.match(prompt, /一次调用可提交一处或多处精确替换/)
    assert.doesNotMatch(prompt, /BatchEdit|DeleteFile/)
    assert.match(prompt, /文件副作用没有精确检查点/)
    assert.match(prompt, /对每个需要调用工具的用户请求，首次调用前必须用一小段话说明立即动作/)
    assert.doesNotMatch(prompt, /首次调用前始终用一句话/)
    assert.match(prompt, /首次调用之后，只在一批工作产生对用户有意义的实质进展时更新/)
    assert.match(prompt, /形成阶段结论、确认关键事实、完成成果、发现需要改变路线或遇到明确阻塞/)
    assert.match(prompt, /阶段更新用一小段话/)
    assert.match(prompt, /先说清已确认或已完成的内容及其影响，再按需说明接下来方向/)
    assert.match(prompt, /长任务不要让用户长时间没有反馈/)
    assert.match(prompt, /尚未形成完整结论时，也应基于实际完成范围、当前发现或明确等待来更新/)
    assert.match(prompt, /而不只预告下一步/)
    assert.match(prompt, /没有新的实质内容时直接继续调用工具/)
    assert.match(prompt, /不为每个工具或下一步计划单独发文字/)
    assert.match(prompt, /不重复未变化状态/)
    assert.match(prompt, /并在同一步继续调用工具/)
    assert.doesNotMatch(prompt, /单个工具动作/)
    assert.doesNotMatch(prompt, /1～2 句话/)
    assert.doesNotMatch(prompt, /有新进展的合理间隔/)
    assert.match(prompt, /全部工具结束后再交付完整、自包含的最终回答/)
    assert.match(prompt, /不用“见上文”或前序进度代替最终结果/)
    assert.match(prompt, /终端命令统一使用 RunCommand/)
    assert.match(prompt, /不要在命令、输入或输出中暴露明文密钥、令牌或密码/)
    assert.match(prompt, /安装、构建和测试保持前台等待.*timeoutMs/)
    assert.match(prompt, /跨回合运行或后续交互时设 runInBackground=true/)
    assert.match(prompt, /自然完成或失败后自动继续时设 wakeOnCompletion=true/)
    assert.doesNotMatch(prompt, /后台完成后再验证/)
    assert.doesNotMatch(prompt, /detach=true/)
    assert.match(prompt, /用户只要求分析、解释、审查或诊断时，只给出分析/)
    assert.match(prompt, /不要原样重试，也不要因一次失败放弃仍可行的方案/)
    assert.match(prompt, /不要额外扩展功能、顺手重构或添加配置/)
    assert.match(prompt, /发现陌生文件、分支、锁或配置时先调查来源/)
    assert.match(prompt, /区分已观察事实、推断和准备执行的动作/)
  })

  it('正文格式与来源引用由 System 统一约束，不依赖网页工具调用', () => {
    const prompt = buildSystemPrompt({ projectDir: 'C:\\work\\demo', osPlatform: 'win32' })

    assert.equal(prompt.match(/# 正文格式与来源引用/gu)?.length, 1)
    assert.match(prompt, /流程、时序或依赖关系用图更清楚时.*`mermaid` 的代码块/u)
    assert.match(prompt, /项目相对路径或绝对路径.*\[入口\]\(<src\/main.ts#L24>\).*#L24-L30/u)
    assert.match(prompt, /同一 URL 用作正文名称或访问入口时.*网页链接 \[可读名称\]\(真实URL\).*用作来源引用时.*\[来源名称\]\(真实URL "whycode:source"\)/u)
    assert.match(prompt, /网页链接在正文中显示为可点击文字.*任何任务/u)
    assert.match(prompt, /仅当最终交付是调研、搜索、资料汇总或事实比较时使用来源引用。执行任务的中间查证不列来源/u)
    assert.match(prompt, /引用放在相关完整句子或分句后.*网页标题或能明确识别来源的名称/u)
    assert.match(prompt, /句子中必需的名称、操作入口和说明使用普通文字或网页链接，不能由来源引用代替。来源引用在正文中只显示为引用图标/u)
    assert.match(prompt, /网页工具返回的链接也按用途选择写法/u)
    assert.match(prompt, /无需调用 Present 或另写末尾来源列表/)
    for (const toolPrompt of [WEB_SEARCH_TOOL_PROMPT, WEB_FETCH_TOOL_PROMPT]) {
      assert.doesNotMatch(toolPrompt, /仅当最终交付|来源胶囊|正文格式与来源引用/)
    }
  })

  it('Fork 后明确把历史临时路径映射到新会话副本', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      scratch: {
        rootDir: 'C:\\scratch\\target',
        workingDir: 'C:\\scratch\\target\\Main',
        forkSourceRootDir: 'C:\\scratch\\source',
      },
    })

    assert.match(
      prompt,
      /Fork 临时路径映射：C:\\scratch\\source → C:\\scratch\\target（来源内容已按相对路径复制；历史中的其它会话 scratch 路径也按其根下相对路径映射到当前根，后续只使用当前路径）/,
    )
  })

  it('系统提示词不含动态时间并保持稳定', () => {
    const context = {
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32' as const,
    }

    assert.equal(buildSystemPrompt(context), buildSystemPrompt(context))
    assert.doesNotMatch(buildSystemPrompt(context), /\d{4}-\d{2}-\d{2}/u)
  })

  it('自定义 System 可以稳定追加或完整替换内置提示词', () => {
    const context = {
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32' as const,
    }
    const builtIn = buildSystemPrompt(context)

    assert.equal(
      buildSystemPrompt(context, { mode: 'append', content: '用户追加规则' }),
      `${builtIn}\n\n用户追加规则`,
    )
    assert.equal(
      buildSystemPrompt(context, { mode: 'replace', content: '完全自定义 System' }),
      '完全自定义 System',
    )
  })

  it('协商讨论阶段不向模型宣传已物理移除的后台命令工具', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      discussion: { agentId: 'B', scratchDir: 'C:\\scratch' },
    })

    assert.doesNotMatch(prompt, /runInBackground/)
    assert.doesNotMatch(prompt, /wakeOnCompletion/)
    assert.doesNotMatch(prompt, /ManageCommand/)
    assert.match(prompt, /未限定在临时工作区内的命令会被工具层拒绝/)
  })

  it('讨论阶段始终获得项目只读边界与独立临时工作区', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      discussion: { agentId: 'B', scratchDir: 'C:\\scratch' },
    })

    assert.match(prompt, /必须调用 SubmitProtocolOutput/)
    assert.doesNotMatch(prompt, /用户爱你/)
    assert.match(prompt, /原项目目录\*\*只读/)
    assert.match(prompt, /C:\\scratch/)
    assert.equal(prompt.match(/C:\\scratch/gu)?.length, 1)
    assert.doesNotMatch(prompt, /TaskPlan/)
  })

  it('只有 Main 正常执行阶段获得长任务计划规则', () => {
    const prompt = buildSystemPrompt({ projectDir: 'C:\\work\\demo', osPlatform: 'win32' })

    assert.match(prompt, /# 环境/)
    assert.match(prompt, /# 工具使用/)
    assert.match(prompt, /# 任务计划/)
    assert.doesNotMatch(prompt, /纯对话模式|当前未打开项目目录/)
    assert.match(prompt, /TaskPlan 的 create 操作/)
    assert.match(prompt, /优先使用 update/)
    assert.match(prompt, /用 close 提前结束计划/)
    assert.match(prompt, /任务计划跨回合保留/)
    assert.match(prompt, /以最新用户要求为准/)
    assert.match(prompt, /3～7 个结果导向的里程碑/)
    assert.match(prompt, /整体验证/)
    assert.match(prompt, /逐项附上真实、可核验的完成证据/)
    assert.match(prompt, /全部计划项完成时，计划自动关闭/)
  })

  it('父代理按需并行委派，在当前回合等待结果并完成用户任务', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      subagentsEnabled: true,
    })

    assert.match(prompt, /并行处理独立查询.*保护主会话的上下文/)
    assert.match(prompt, /每个子代理都有自己的临时工作目录/u)
    assert.match(prompt, /避免过度使用子代理.*不要重复已委派的工作/)
    assert.match(prompt, /同一模型步骤并行委派.*继续做不依赖这些结果的工作/)
    assert.match(prompt, /每份结果到达时.*按需核验.*综合结果并决定方案/)
    assert.match(prompt, /非必要不催促子代理.*只剩等待时.*结束本次模型响应.*任一子代理结束或用户插话时.*自动唤醒/u)
    assert.match(prompt, /不要用 sleep 或轮询/)
    assert.match(prompt, /本回合全部的子代理结束后.*必要的工作和核验.*最终完整的答复/u)
    assert.match(prompt, /子代理全部结束前.*禁止给出面向用户的最终结论/u)
    assert.doesNotMatch(prompt, /<available_subagents>|subagent_id|action=spawn/)
  })

  it('子代理只看到自己的身份、独立计划与固定工具档位', () => {
    const prompt = buildSystemPrompt({
      projectDir: 'C:\\work\\demo',
      osPlatform: 'win32',
      scratch: {
        rootDir: 'C:\\scratch\\parent\\subagents\\child',
        workingDir: 'C:\\scratch\\parent\\subagents\\child',
      },
      subagent: {
        id: '11111111-1111-4111-8111-111111111111',
        name: '探索代理',
        description: '只读调查',
        instructions: '核对证据后给出结论。',
        toolNames: ['ReadFile', 'Grep', 'WebSearch'],
      },
    })

    assert.match(prompt, /# 子代理身份：探索代理/)
    assert.doesNotMatch(prompt, /用户爱你/)
    assert.match(prompt, /`mermaid` 的代码块/u)
    assert.match(prompt, /\[入口\]\(<src\/main.ts#L24>\)/u)
    assert.match(prompt, /不得假定未提供的父会话背景/)
    assert.match(prompt, /直接推进到可交付结论/)
    assert.match(prompt, /简单.*直接.*复杂.*按需.*TaskPlan/)
    assert.match(prompt, /区分观察与推断/)
    assert.match(prompt, /自动交付终态/)
    assert.match(prompt, /ReadFile.*Grep/)
    assert.doesNotMatch(prompt, /ListDir|Glob|<available_subagents>|以最新用户要求为准/)
    assert.doesNotMatch(prompt, /AskUserQuestion|action=send/)
    assert.doesNotMatch(prompt, /EditFile|WriteFile|RunCommand|明文密钥/)
  })

  it('M1 模式选择不再把所有任务强制解释为代码问题', () => {
    const prompt = buildM1Prompt('协商一下今天吃什么')

    assert.match(prompt, /通用问题直接围绕问题本身推理/)
    assert.match(prompt, /直接问答/)
    assert.match(prompt, /summary 概括核心结论/)
    assert.match(prompt, /禁止用“用户要求三个 Agent”/)
  })

  it('显式三 Agent 请求在 M1 前由控制面锁定完整共识', () => {
    for (const text of [
      '进行三agent协商，详细看看项目',
      '请让三个 Agent 一起分析',
      '用 3 个模型讨论这个方案',
      '请做三方评审',
    ]) {
      assert.equal(requiresFullConsensus(text), true, text)
    }
    assert.equal(requiresFullConsensus('你一个人简单看看项目'), false)
    assert.match(buildM1Prompt('进行三agent协商', true), /已.*锁定 full_consensus/)
  })

  it('main_only 正式回合必须重新交付完整答案', () => {
    const prompt = buildMainOnlyExecutionPrompt('分析这个项目是做什么的', {
      summary: 'FastAPI 演示项目',
      finalAnswerOrPlan: '分析入口、数据库、鉴权和核心业务。',
    })

    assert.match(prompt, /用户没有看到 M1 的详细内容/)
    assert.match(prompt, /完整、自包含、可独立阅读/)
    assert.match(prompt, /不得使用“如上、前面已经说明、无需重复”/)
    assert.match(prompt, /FastAPI 演示项目/)
  })
})
