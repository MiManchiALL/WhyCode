import { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { documentFormat } from '../../../shared/workspace-files.ts'
import { CodeReviewSurface } from '../code-review.tsx'
import { CodeReferenceChips } from '../code-reference-chips.tsx'
import { codePreviewVersion, codeReferenceMessage, ComposerCodeReferences } from '../code-reference.ts'
import { UserMessageCard } from '../user-message-card.tsx'
import { QueuedMessageList } from '../queued-message-card.tsx'
import { ComposerDraftStore, type ComposerDraft } from '../composer-drafts.ts'
import { DocumentPreview } from '../document-preview.tsx'
import { FileDiff } from '../file-diff.tsx'
import { ConversationFeedbackContext } from '../conversation-feedback.tsx'
import { MarkdownContent, MarkdownNavigation } from '../markdown-content.tsx'
import { activeRightPanelPage, closeRightPanelTab, openRightPanelPage, RightPanelSessionStore, updateRightPanelPage, type RightPanelPage } from '../right-panel-state.ts'
import '../styles.css'

const workspace = '/project'
const path = workspace + '/sample.ts'
const samples = Array.from({ length: 110 }, (_, i) => `const value${i + 1} = ${i + 1};`)
samples.splice(63, 3, 'const first = 1;', '  const second = 42;', '  return second + 1;')
samples[62] = '// ' + 'wrapped code '.repeat(14)
const paragraphs = '预览正文。\n\n'.repeat(24)
const files = new Map([
  [path, samples.join('\n')],
  [workspace + '/guide.md', '# 目录\n\n[工具结果与多协议配对](#工具结果与多协议配对) [缺失](#不存在) 注释[^说明] 同名[^x]\n\n'
    + '<div>阅读提示\n\n**保留跨段正文**\n\n</div>\n\n'
    + paragraphs.repeat(16) + '## 工具结果与多协议配对\n\n[返回](#目录) [同名标题](#user-content-fn-x)\n\n'
    + '### User-content-fn-x\n\n[详情](details.md#api-说明-1)\n\n### User-content-fnref-x\n\n'
    + paragraphs + '[^说明]: 脚注正文\n\n[^x]: 与标题同名的脚注'],
  [workspace + '/details.md', '## API 说明\n\n' + paragraphs + '## `API` 说明\n\n[返回](guide.md#工具结果与多协议配对)\n\n' + paragraphs],
])
const fileUrls = new Map<string, string>()
function closeWorkspaceFile(id: string) {
  const url = fileUrls.get(id)
  if (url) URL.revokeObjectURL(url)
  fileUrls.delete(id)
}
async function readFile(path: string) {
  const text = files.get(path)
  if (!text) return { ok: false, error: '文件不存在' }
  closeWorkspaceFile(path)
  const blob = new Blob([text], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  fileUrls.set(path, url)
  return { ok: true, view: { id: path, kind: 'file', path, name: path.split('/').at(-1),
    format: documentFormat(path), url, size: blob.size, mediaType: blob.type } }
}
Object.assign(window, { whycode: {
  onWorkspaceFileChanged: () => () => {},
  closeWorkspaceFile,
  checkWorkspaceFile: async () => ({ ok: true }),
  openWorkspaceFile: ({ path }: { path: string }) => readFile(path),
  readWorkspaceFile: ({ id }: { id: string }) => readFile(id),
} })
const references = new ComposerCodeReferences()
const drafts = new ComposerDraftStore()
const panels = new RightPanelSessionStore()
const key = 'code-review-fixture'
const draft: ComposerDraft = { text: '', images: [], pdfs: [], skills: [], restoredInputIds: [], btwMode: null }
await drafts.load(key)
references.replace(drafts.take(key)?.codeReferences ?? [])

function Fixture() {
  const [state, setState] = useState(() => panels.get(key))
  const items = useSyncExternalStore(references.subscribe, references.getSnapshot)
  const page = activeRightPanelPage(state)
  const version = codePreviewVersion(page)
  const open = (next: RightPanelPage) => setState(current => openRightPanelPage(current, next))
  const [message, setMessage] = useState(() => sessionStorage.getItem('sent') ?? '')
  const [queued, setQueued] = useState(false)
  const saveMessage = (text: string) => { setMessage(text); sessionStorage.setItem('sent', text) }
  return <div className="grid h-screen grid-cols-[minmax(240px,1fr)_minmax(320px,1.3fr)]">
    <main className="space-y-4 p-5">
      <div className="wc-conversation-copy"><MarkdownNavigation baseDir={workspace} onNavigate={open}>
        <MarkdownContent text={'[`sample` 代码](sample.ts#L64-L66) [预览](guide.md)'} />
      </MarkdownNavigation></div>
      <output id="feedback" />
      <p id="prose">正文可单独选择。</p>
      <button id="outside" onMouseDown={e => e.preventDefault()}>其它区域</button>
      {/* 测试按钮放在引用列表上方，添加选区时原生鼠标点击的位置保持稳定。 */}
      <button id="submit" onClick={() => {
        saveMessage(codeReferenceMessage('', items))
        references.replace([])
      }}>提交样例</button>
      <button id="queue" onClick={() => setQueued(value => !value)}>排队视图</button>
      <div id="composer" className="wc-composer-chips"><CodeReferenceChips items={items} onRemove={references.remove} /></div>
      <div id="message">{message && (queued
        ? <QueuedMessageList messages={[{ id: 'sample', text: message }]} submitting={null} collapsed={false} onCollapsedChange={() => {}}
            confirmOverwrite={false} editDisabled={false} pendingActions={{}} onAction={() => {}} />
        : <UserMessageCard runtimeId="test" block={{ kind: 'user', id: 'sample', text: message }} editable disabled={false}
            onEdit={async (_block, text) => { saveMessage(text); return true }} />)}</div>
      <button id="save" onClick={async e => {
        const button = e.currentTarget
        const codeReferences = references.getSnapshot()
        panels.set(key, state)
        await drafts.save(key, { ...draft, codeReferences })
        button.dataset.saved = String(codeReferences.length)
      }}>保存会话</button>
    </main>
    <aside className="flex min-h-0 flex-col border-l border-[var(--wc-line)]">
      <div className="flex h-10 items-center gap-4 p-2"><span>文件预览</span>
        <button id="close" onClick={() => state.activeTabId && setState(closeRightPanelTab(state, state.activeTabId))}>关闭标签</button>
        <button id="reopen" onClick={() => open({ kind: 'file', path, name: 'sample.ts', source: { kind: 'current' } })}>打开文件</button>
        <button id="diff" onClick={() => open({ kind: 'changes', checkpointIds: ['example'], expandedPaths: [], selectedPath: path })}>差异</button>
        <span id="tab-count">{state.tabs.length}</span></div>
      <CodeReviewSurface review={version ? { workspace, version, items, disabled: false,
        add: item => references.add(item), remove: references.remove } : null}>
        {page?.kind === 'file' && <MarkdownNavigation baseDir={workspace} onNavigate={open}>
          <DocumentPreview key={page.path} runtimeId="test" page={page} onChange={next => setState(current => updateRightPanelPage(current, next))} />
        </MarkdownNavigation>}
        {page?.kind === 'changes' && <FileDiff path={path} preview={{ path,
          before: { kind: 'text', content: 'head\nold value\ntail', size: 19 }, after: { kind: 'text', content: 'head\nnew value\ntail', size: 19 } }} />}
      </CodeReviewSurface>
    </aside>
  </div>
}
createRoot(document.getElementById('root')!).render(<ConversationFeedbackContext value={(tone, message) => {
  if (tone !== 'info') throw new Error(message)
  document.getElementById('feedback')!.textContent = message
}}>
  <Fixture />
</ConversationFeedbackContext>)
