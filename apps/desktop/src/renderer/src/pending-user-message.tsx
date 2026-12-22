import { useMemo } from 'react'
import type { QueuedUserMessage } from '@whycode/core/events'
import type { ComposerDraft } from './composer-drafts.ts'
import { PendingImageGallery } from './image-attachments.tsx'
import { DocumentDraftStrip } from './document-attachments.tsx'
import { SkillBadges } from './skill-picker.tsx'
import { UserMessageAttachments, UserMessageBubble } from './user-message-card.tsx'
import { splitCodeReferenceMessage } from './code-reference.ts'
import { CodeReferenceChips } from './code-reference-chips.tsx'

/** 单条输入只在正式时间线接替前显示预览。 */
export function PendingUserMessage(props:
  | { draft: ComposerDraft; progress?: ReadonlyMap<string, number> }
  | { input: QueuedUserMessage; runtimeId: string }
) {
  const submitting = 'draft' in props
  const message = submitting ? props.draft : props.input
  const sent = useMemo(() => submitting ? null : splitCodeReferenceMessage(message.text), [submitting, message.text])
  const text = sent?.text ?? message.text
  return (
    <div
      aria-label={submitting ? '正在提交的消息' : props.input.questionIds ? '已提交的回答' : '已提交的插话'}
      aria-busy={submitting || undefined}
      className="wc-user-message-copy mb-2 ml-auto flex w-full min-w-0 max-w-[84%] flex-col items-end gap-2"
    >
      {submitting ? <>
        <PendingImageGallery drafts={props.draft.images} />
        <DocumentDraftStrip pdf drafts={props.draft.pdfs} variant="message" />
        <DocumentDraftStrip drafts={props.draft.files ?? []} variant="message" progress={props.progress} />
        <SkillBadges skills={props.draft.skills} />
      </> : <UserMessageAttachments runtimeId={props.runtimeId} message={props.input} />}
      <CodeReferenceChips items={submitting ? props.draft.codeReferences : sent?.references} />
      {text && <UserMessageBubble text={text} btw={submitting && Boolean(props.draft.btwMode)} />}
      <div aria-hidden="true" className="wc-message-actions wc-type-caption -mt-1" />
    </div>
  )
}
