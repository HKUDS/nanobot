import {
  getMarkdown,
  isUnsafeHtmlUrl,
  type ParsedNode,
  parseMarkdownToStructure,
} from 'stream-markdown-parser'

/**
 * Reads Markdown that is still being written. Each text needs a reader of
 * its own: it keeps what it already understood, and gives the same objects
 * back for blocks that did not change, so those are not drawn again.
 */
export function createMarkdownReader() {
  const markdown = getMarkdown()
  return (text: string, final: boolean): ParsedNode[] =>
    parseMarkdownToStructure(text, markdown, {
      final,
      streamParse: true,
      reuseStableTopLevelNodes: true,
      validateLink: (url) => !isUnsafeHtmlUrl(url),
    })
}

const FILE = /^(?:~|\.{1,2})?[\w@.+-]*(?:[/\\][\w@.+ -]+)+$/u
const LINE = /[:#]L?(?<line>\d+)(?:[-:]L?\d+)?$/u

function isFile(path: string): boolean {
  return FILE.test(path) && /\.\w{1,8}$/u.test(path)
}

export interface FilePlace {
  path: string
  line?: number
}

/**
 * Tells a path to a file from other things that contain slashes: it has to
 * end in a name with an extension.
 */
export function filePlace(text: string): FilePlace | undefined {
  const found = LINE.exec(text)
  const path = found ? text.slice(0, found.index) : text
  if (!isFile(path)) return undefined
  return found ? { path, line: Number(found.groups?.line) } : { path }
}

/**
 * Whether a link leads out of the app, to the web.
 */
export function isWebLink(href: string): boolean {
  return /^(?:https?:|mailto:|tel:)/iu.test(href)
}
