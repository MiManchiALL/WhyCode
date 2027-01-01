import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { ChevronDown } from 'lucide-react'
import { serverReferenceText } from '@whycode/core/ssh'
import type { Block } from '../../shared/conversation-state.ts'
import { UserImageGallery } from './image-attachments.tsx'
import { UserDocumentGallery } from './document-attachments.tsx'
import { SkillBadges } from './skill-picker.tsx'
import { MessageEditEffects, useMessageEditEffects } from './message-edit-effects.tsx'
import { MessageActions } from './message-actions.tsx'
import { ComposerInput, type ComposerInputHandle } from './composer-input.tsx'
import { referenceTitle, splitComposerReferences } from './path-reference.ts'
import { ComposerText } from './composer-text.ts'
import { codeReferenceMessage, splitCodeReferenceMessage, type CodeReferenceInput } from './code-reference.ts'
import { CodeReferenceChips } from './code-reference-chips.tsx'

type UserBlock = Extract<Block, { kind: 'user' }>

const COLLAPSED_MESSAGE_LINES = 12

interface UserMessageCardProps {
  runtimeId: string
  block: UserBlock
  editable: boolean
  disabled: boolean
  onEdit: (block: UserBlock, text: string, restoreFiles: boolean) => Promise<boolean>
}

export function UserMessageAttachments({ runtimeId, message }: {
  runtimeId: string
  message: Pick<UserBlock, 'attachments' | 'pdfAttachments' | 'fileAttachments' | 'skills'>
}) {
  return <>
    <UserImageGallery attachments={message.attachments} />
    <UserDocumentGallery runtimeId={runtimeId} attachments={message.pdfAttachments} files={message.fileAttachments} />
    <SkillBadges skills={message.skills} />
  </>
}

export function UserMessageCard(props: UserMessageCardProps) {
  const message = useMemo(() => splitCodeReferenceMessage(props.block.text), [props.block.text])
  const editor = useMessageEditor(props.block, message, props.onEdit)
  return (
    <div
      data-conversation-navigator-target={props.block.id}
      className={`wc-user-message-copy group ml-auto flex w-full min-w-0 flex-col items-end gap-2 ${
        editor.editing ? 'mb-8' : 'mb-2 max-w-[84%]'
      }`}
    >
      <UserMessageAttachments runtimeId={props.runtimeId} message={props.block} />
      <CodeReferenceChips items={editor.references} onRemove={editor.editing && !editor.submitting ? editor.removeReference : undefined} />
      {editor.editing
        ? (
          <div className={`wc-user-message-bubble wc-user-message-editor w-full min-w-0 px-3.5 py-2.5 ${
            props.block.btw ? 'wc-user-message-bubble-btw' : ''
          }`}>
            <MessageEditor
              runtimeId={props.runtimeId}
              turnId={props.block.btw ? undefined : props.block.turnId}
              editable={props.editable}
              disabled={props.disabled}
              editor={editor}
            />
          </div>
        )
        : message.text && (
          <UserMessageBubble text={message.text} btw={Boolean(props.block.btw)} />
        )}
      {!editor.editing ? (
        <MessageActions
          timestamp={props.block.timestamp}
          text={serverReferenceText(props.block.text)}
          editable={props.editable && !props.disabled}
          onEdit={editor.begin}
          className="-mt-1"
        />
      ) : null}
    </div>
  )
}

export function UserMessageBubble({ text, btw = false }: { text: string; btw?: boolean }) {
  return (
    <div className={`wc-user-message-bubble relative flex min-h-11 min-w-0 w-fit max-w-full flex-col items-start px-3.5 py-2.5 ${
      btw ? 'wc-user-message-bubble-btw' : ''
    }`}>
      <UserMessageText text={text} />
    </div>
  )
}

export function UserMessageContent({ text }: { text: string }) {
  const parts = useMemo(() => splitComposerReferences(text), [text])
  return parts.map((part, index) => part.reference
    ? <span key={index} className="wc-path-reference" data-kind={part.reference.kind} title={referenceTitle(part.reference)}>{part.reference.name}</span>
    : part.text)
}

function UserMessageText({ text }: { text: string }) {
  const contentId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  useEffect(() => setExpanded(false), [text])
  useLayoutEffect(() => {
    const element = contentRef.current!
    const measure = () => {
      // 不为离屏历史强制布局；进入可见区后 ResizeObserver 会再次测量。
      if (!element.checkVisibility({ contentVisibilityAuto: true })) return
      setOverflows(
        element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * COLLAPSED_MESSAGE_LINES + 1,
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])
  return (
    <>
      <div
        id={contentId}
        ref={contentRef}
        className="wc-user-message-text min-w-0 max-w-full overflow-hidden whitespace-pre-wrap [overflow-wrap:anywhere]"
        data-collapsed={overflows && !expanded}
        style={{ maxHeight: expanded ? undefined : `${COLLAPSED_MESSAGE_LINES}lh` }}
      >
        <UserMessageContent text={text} />
      </div>
      {overflows && (
        <button
          type="button"
          className="wc-focus-ring wc-type-control -ml-1 mt-2 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[var(--wc-muted)] hover:bg-black/5 hover:text-[var(--wc-ink)]"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : '展开全文'}
          <ChevronDown size={14} className={`transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      )}
    </>
  )
}

interface MessageEditorState {
  editing: boolean
  hasFiles: boolean
  draft: ComposerText
  references: readonly CodeReferenceInput[]
  removeReference: (item: CodeReferenceInput) => void
  submitting: boolean
  error: string | null
  begin: () => void
  cancel: () => void
  submit: (allowed: boolean, restoreFiles: boolean) => Promise<void>
}

function useMessageEditor(
  block: UserBlock,
  message: { text: string; references: readonly CodeReferenceInput[] },
  onEdit: UserMessageCardProps['onEdit'],
): MessageEditorState {
  const [editedReferences, setEditedReferences] = useState<readonly CodeReferenceInput[] | null>(null)
  const editing = editedReferences !== null
  const hasFiles = Boolean(block.fileAttachments?.length)
  const references = editedReferences ?? message.references
  const [draft] = useState(() => new ComposerText(message.text))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!editing) draft.set(message.text)
  }, [message.text, editing, draft])
  const begin = () => {
    draft.set(message.text)
    setError(null)
    setEditedReferences(message.references)
  }
  const cancel = () => {
    if (submitting) return
    draft.set(message.text)
    setError(null)
    setEditedReferences(null)
  }
  const submit = async (allowed: boolean, restoreFiles: boolean) => {
    const text = codeReferenceMessage(draft.getSnapshot().trim(), references)
    if (!allowed || submitting || (!text && !hasFiles)) return
    setSubmitting(true)
    setError(null)
    try {
      if (await onEdit(block, text, restoreFiles)) setEditedReferences(null)
      else setError('重新发送失败，请重试')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重新发送失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }
  const removeReference = (item: CodeReferenceInput) => setEditedReferences(current => current?.filter(ref => ref !== item) ?? null)
  return { editing, hasFiles, draft, references, removeReference, submitting, error, begin, cancel, submit }
}

function MessageEditor({
  runtimeId,
  turnId,
  editable,
  disabled,
  editor,
}: {
  runtimeId: string
  turnId: string | undefined
  editable: boolean
  disabled: boolean
  editor: MessageEditorState
}) {
  const [restoreFiles, setRestoreFiles] = useState(false)
  const inspection = useMessageEditEffects(runtimeId, turnId)
  const editorRef = useRef<ComposerInputHandle>(null)
  useEffect(() => {
    editorRef.current?.focus()
  }, [])
  const allowed = editable && !disabled && inspection.effects !== null
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    void editor.submit(allowed, restoreFiles && inspection.effects?.hasFileChanges === true)
  }
  return (
    <form onSubmit={submit} className="w-full min-w-0 space-y-2">
      <ComposerInput
        ref={editorRef}
        scopeKey={runtimeId}
        runtimeId={runtimeId}
        className="wc-scrollbar block max-h-40 min-h-16 w-full min-w-0 overflow-y-auto border-0 bg-transparent p-0 outline-none"
        text={editor.draft}
        disabled={disabled || editor.submitting}
        onKeyDown={(event) => handleEditorKeyDown(event, editor.cancel, submit)}
        aria-label="编辑用户消息"
      />
      {(editor.error || inspection.error) && <div role="alert" className="text-xs text-[var(--wc-danger)]">{editor.error || inspection.error}</div>}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs">
        {!inspection.error && <MessageEditEffects effects={inspection.effects} checked={restoreFiles}
          disabled={!allowed || editor.submitting} onChange={setRestoreFiles} />}
        <EditorActions
          draft={editor.draft}
          hasReferences={editor.hasFiles || editor.references.length > 0}
          disabled={!allowed}
          submitting={editor.submitting}
          onCancel={editor.cancel}
        />
      </div>
    </form>
  )
}

function handleEditorKeyDown(
  event: KeyboardEvent,
  cancel: () => void,
  submit: () => void,
): void {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    cancel()
  } else if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    submit()
  }
}

function EditorActions({
  draft,
  hasReferences,
  disabled,
  submitting,
  onCancel,
}: {
  draft: ComposerText
  hasReferences: boolean
  disabled: boolean
  submitting: boolean
  onCancel: () => void
}) {
  const empty = useSyncExternalStore(draft.subscribe, draft.isEmpty)
  return (
    <div className="ml-auto flex shrink-0 justify-end gap-2 text-xs">
      <button
        type="button"
        className="wc-focus-ring rounded-xl border border-[var(--wc-line)] bg-white px-2.5 py-1"
        disabled={submitting}
        onClick={onCancel}
      >
        取消
      </button>
      <button
        type="submit"
        className="wc-focus-ring rounded-xl bg-[var(--wc-ink)] px-2.5 py-1 text-white disabled:opacity-40"
        disabled={disabled || submitting || (empty && !hasReferences)}
      >
        {submitting ? '发送中…' : '发送'}
      </button>
    </div>
  )
}
