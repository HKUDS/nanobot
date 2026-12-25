/**
 * No one says more than this on the way to something else.
 */
const LONGEST = 320
/**
 * A heading, some code, a table, a quote or a list.
 */
const STRUCTURE = /^\s*(?:#{1,6}\s|```|~~~|\||>\s|[-*+]\s|\d+[.)]\s|\$\$)/mu

/**
 * Whether a text only says what comes next, such as "I will look at the
 * tests first", and is not something to be read for itself.
 */
export function isRemark(text: string): boolean {
  return text.length <= LONGEST && !STRUCTURE.test(text)
}
