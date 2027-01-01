import { $applyNodeReplacement, TextNode, type EditorConfig, type NodeKey, type SerializedTextNode, type LexicalNode } from 'lexical'
import { referenceTitle, type ComposerReference } from './path-reference.ts'

interface SerializedComposerReference extends SerializedTextNode {
  reference: ComposerReference
  source: string
}

export class ComposerReferenceNode extends TextNode {
  __reference: ComposerReference
  __source: string

  static override getType(): string { return 'composer-reference' }
  static override clone(node: ComposerReferenceNode): ComposerReferenceNode {
    return new ComposerReferenceNode(node.__reference, node.__source, node.__key)
  }
  static override importJSON(value: SerializedComposerReference): ComposerReferenceNode {
    return $createComposerReferenceNode(value.reference, value.source).updateFromJSON(value)
  }

  constructor(reference: ComposerReference, source: string, key?: NodeKey) {
    super(reference.name, key)
    this.__reference = reference
    this.__source = source
  }

  override createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config)
    // 图标由伪元素绘制，保留 TextNode 的文字节点以支持原生选区和输入法。
    element.className = 'wc-path-reference'
    element.dataset.kind = this.__reference.kind
    element.title = referenceTitle(this.__reference)
    element.spellcheck = false
    return element
  }

  override exportJSON(): SerializedComposerReference {
    return { ...super.exportJSON(), type: 'composer-reference', version: 1, reference: this.__reference, source: this.__source }
  }

  getSource(): string { return this.getLatest().__source }
  override isTextEntity(): true { return true }
  override canInsertTextBefore(): false { return false }
  override canInsertTextAfter(): false { return false }
}

export function $createComposerReferenceNode(reference: ComposerReference, source: string): ComposerReferenceNode {
  return $applyNodeReplacement(new ComposerReferenceNode(reference, source).setMode('token'))
}

export function $isComposerReferenceNode(node: LexicalNode): node is ComposerReferenceNode {
  return node instanceof ComposerReferenceNode
}
