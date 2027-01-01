import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { LexicalComposer } from '@lexical/react/LexicalComposer'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin'
import { ContentEditable } from '@lexical/react/LexicalContentEditable'
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary'
import { serverReferenceText } from '@whycode/core/ssh'
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin'
import {
  $addUpdateTag, $getSelection, $isRangeSelection, $setSelection,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, COPY_COMMAND, CUT_COMMAND, DROP_COMMAND,
  KEY_DOWN_COMMAND, PASTE_COMMAND, PASTE_TAG, SKIP_DOM_SELECTION_TAG,
} from 'lexical'
import { ComposerReferenceNode } from './composer-reference-node.ts'
import { $appendPathReference, $composerCursor, $composerNodes, $composerSelectionText, $composerText, $replaceComposerText, $selectComposerOffset } from './composer-input-state.ts'
import { readWorkspacePathDrag, WORKSPACE_PATH_MIME, type PathReference } from './path-reference.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { useServerPicker } from './server-picker.tsx'
import type { ComposerText } from './composer-text.ts'

export interface ComposerInputHandle {
  focus: () => void
  setCursor: (offset: number) => void
  appendReference: (reference: PathReference) => void
}

interface ComposerInputProps {
  ref?: Ref<ComposerInputHandle>
  scopeKey: string
  runtimeId: string
  text: ComposerText
  previewText?: string
  disabled?: boolean
  className?: string
  placeholder?: string
  'aria-label'?: string
  'aria-controls'?: string
  'aria-activedescendant'?: string
  onChange?: (text: string, cursor: number | null) => void
  onSelect?: (cursor: number | null) => void
  onBlur?: () => void
  onPaste?: (event: ClipboardEvent) => void
  onKeyDown: (event: KeyboardEvent) => void
}

export function ComposerInput(props: ComposerInputProps) {
  const text = useSyncExternalStore(props.text.subscribe, props.text.getSnapshot)
  const value = props.previewText ?? text
  return <LexicalComposer initialConfig={{
    namespace: 'whycode-composer', nodes: [ComposerReferenceNode], editable: !props.disabled,
    editorState: () => $replaceComposerText(value), onError: error => { throw error },
  }}>
    <InputEditor {...props} value={value} />
    <HistoryPlugin />
  </LexicalComposer>
}

const EXTERNAL_VALUE = 'composer-external-value'
const SERVER_CLIPBOARD = 'application/x-whycode-composer'

function InputEditor(props: ComposerInputProps & { value: string }) {
  const [editor] = useLexicalComposerContext()
  const picker = useServerPicker(editor, props.disabled)
  const latest = useRef({ ...props, picker })
  latest.current = { ...props, picker }
  const scope = useRef(props.scopeKey)
  const currentText = useRef(props.value)
  const [dragging, setDragging] = useState(false)
  const feedback = useConversationFeedback()

  useLayoutEffect(() => {
    editor.setEditable(!props.disabled)
  }, [editor, props.disabled])

  useLayoutEffect(() => {
    const changedScope = scope.current !== props.scopeKey
    scope.current = props.scopeKey
    if (!changedScope && currentText.current === props.value) return
    currentText.current = props.value
    editor.update(() => {
      $replaceComposerText(props.value)
      $setSelection(null)
    }, { tag: [EXTERNAL_VALUE, SKIP_DOM_SELECTION_TAG], discrete: true })
    // 已提交消息和其它会话的草稿不能通过撤销回到当前编辑器。
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
    latest.current.picker.close()
    setDragging(false)
  }, [editor, props.value, props.scopeKey])

  useImperativeHandle(props.ref, () => ({
    focus: () => editor.focus(),
    setCursor: offset => editor.update(() => $selectComposerOffset(offset)),
    appendReference: reference => {
      if (latest.current.disabled) return
      editor.update(() => $appendPathReference(reference))
      editor.focus()
    },
  }), [editor])

  useEffect(() => editor.registerUpdateListener(({ editorState, tags, dirtyElements, dirtyLeaves }) => {
    if (tags.has(EXTERNAL_VALUE) || scope.current !== latest.current.scopeKey) return
    editorState.read(() => {
      const text = dirtyElements.size || dirtyLeaves.size ? $composerText() : currentText.current
      const cursor = $composerCursor()
      latest.current.picker.update(text, cursor)
      if (text !== currentText.current) {
        currentText.current = text
        latest.current.text.set(text)
        latest.current.onChange?.(text, cursor)
      } else latest.current.onSelect?.(cursor)
    })
  }), [editor])

  useEffect(() => {
    const releases = [
      editor.registerCommand(KEY_DOWN_COMMAND, event => {
        // 组字确认交给输入法，不能再由纯文本插件解释为换行。
        if (event.isComposing || editor.isComposing()) return true
        if (latest.current.picker.onKeyDown(event)) return true
        latest.current.onKeyDown(event)
        return event.defaultPrevented
      }, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(PASTE_COMMAND, event => {
        if (!('clipboardData' in event) || !event.clipboardData) return false
        latest.current.onPaste?.(event)
        if (event.defaultPrevented) return true
        const selection = $getSelection()
        if (!$isRangeSelection(selection)) return false
        event.preventDefault()
        const text = event.clipboardData.getData('text/plain')
        if (!text) return true
        const rich = event.clipboardData.getData(SERVER_CLIPBOARD)
        const prefix = latest.current.runtimeId + '\n'
        const source = rich.startsWith(prefix) ? rich.slice(prefix.length) : ''
        $addUpdateTag(PASTE_TAG)
        selection.insertNodes($composerNodes(source && serverReferenceText(source) === text ? source : text))
        return true
      }, COMMAND_PRIORITY_HIGH),
      ...[COPY_COMMAND, CUT_COMMAND].map(command => editor.registerCommand(command, event => {
        const selection = $getSelection()
        if (!event || !('clipboardData' in event) || !event.clipboardData || !$isRangeSelection(selection)) return false
        event.preventDefault()
        const source = $composerSelectionText(selection)
        const text = serverReferenceText(source)
        event.clipboardData.setData('text/plain', text)
        if (text !== source) event.clipboardData.setData(SERVER_CLIPBOARD, latest.current.runtimeId + '\n' + source)
        if (command === CUT_COMMAND) selection.removeText()
        return true
      }, COMMAND_PRIORITY_HIGH)),
      editor.registerCommand(DROP_COMMAND, event => {
        setDragging(false)
        if (!event.dataTransfer?.types.includes(WORKSPACE_PATH_MIME)) {
          // 系统文件继续交给已有图片/PDF 附件入口，禁止编辑器插入文件名。
          return Boolean(event.dataTransfer?.types.includes('Files'))
        }
        event.preventDefault()
        event.stopPropagation()
        if (latest.current.disabled) return true
        const reference = readWorkspacePathDrag(event.dataTransfer, latest.current.runtimeId)
        if (!reference) { feedback('error', '请在该路径所属的会话中引用'); return true }
        $appendPathReference(reference)
        editor.focus()
        return true
      }, COMMAND_PRIORITY_HIGH),
    ]
    return () => { for (const release of releases) release() }
  }, [editor, feedback])

  return <div className="wc-composer-input relative min-w-0" data-path-dragging={dragging || undefined}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes(WORKSPACE_PATH_MIME)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = props.disabled ? 'none' : 'copy'
      setDragging(!props.disabled)
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    }}
    onDragEnd={() => setDragging(false)}>
    <PlainTextPlugin
      contentEditable={<ContentEditable
        className={`wc-composer-editor ${props.className ?? ''}`}
        aria-label={props['aria-label'] ?? '输入消息'}
        aria-controls={picker.menuId ?? props['aria-controls']}
        aria-activedescendant={picker.activeId ?? props['aria-activedescendant']}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-placeholder={props.placeholder ?? ''}
        placeholder={<div className="wc-composer-placeholder pointer-events-none absolute inset-0 text-[var(--wc-faint)]" aria-hidden="true">{props.placeholder}</div>}
        onBlur={() => { picker.close(); props.onBlur?.() }}
      />}
      ErrorBoundary={LexicalErrorBoundary}
    />
    {picker.menu}
    {dragging && <span className="pointer-events-none absolute right-2 bottom-1 text-xs text-[var(--wc-sage-ink)]">松开以引用路径</span>}
  </div>
}
