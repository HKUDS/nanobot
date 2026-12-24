import type {
  AdmonitionNode,
  BlockquoteNode,
  CheckboxInputNode,
  CheckboxNode,
  CodeBlockNode,
  DefinitionListNode,
  EmojiNode,
  EmphasisNode,
  FootnoteNode,
  FootnoteReferenceNode,
  HardBreakNode,
  HeadingNode,
  HighlightNode,
  HtmlBlockNode,
  HtmlInlineNode,
  ImageNode,
  InlineCodeNode,
  InsertNode,
  LinkNode,
  ListItemNode,
  ListNode,
  MathBlockNode,
  MathInlineNode,
  ParagraphNode,
  ParsedNode,
  ReferenceNode,
  StrikethroughNode,
  StrongNode,
  SubscriptNode,
  SuperscriptNode,
  TableNode,
  TextNode,
  ThematicBreakNode,
  VmrContainerNode,
} from 'stream-markdown-parser'

export type MarkdownNode = ParsedNode

/**
 * The parser's own union also admits nodes of any name, which would leave
 * nothing to tell them apart by.
 */
export type KnownNode =
  | AdmonitionNode
  | BlockquoteNode
  | CheckboxInputNode
  | CheckboxNode
  | CodeBlockNode
  | DefinitionListNode
  | EmojiNode
  | EmphasisNode
  | FootnoteNode
  | FootnoteReferenceNode
  | HardBreakNode
  | HeadingNode
  | HighlightNode
  | HtmlBlockNode
  | HtmlInlineNode
  | ImageNode
  | InlineCodeNode
  | InsertNode
  | LinkNode
  | ListItemNode
  | ListNode
  | MathBlockNode
  | MathInlineNode
  | ParagraphNode
  | ReferenceNode
  | StrikethroughNode
  | StrongNode
  | SubscriptNode
  | SuperscriptNode
  | TableNode
  | TextNode
  | ThematicBreakNode
  | VmrContainerNode

/**
 * What an answer can do besides being read.
 */
export interface MarkdownHost {
  openFile?: (path: string, line?: number) => void
  /**
   * Turns an address in the text into one an image can be loaded from.
   */
  mediaUrl?: (src: string) => string
  /**
   * Finds out about the page behind a link.
   */
  lookAt?: (url: string) => Promise<LinkFacts | undefined>
}

export interface LinkFacts {
  title: string
  description: string
  domain: string
  image: string | null
}
