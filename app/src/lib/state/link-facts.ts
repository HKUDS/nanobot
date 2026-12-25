import type { Http } from '#lib/api/http.js'
import { fetchLinkFacts } from '#lib/api/previews.js'
import type { LinkFacts } from '#lib/types/markdown.js'

const MOST = 100

/**
 * What is known about the pages links lead to. A page is looked up once,
 * also when nothing came of it.
 */
export class LinkIndex {
  readonly #known = new Map<string, Promise<LinkFacts | undefined>>()

  constructor(private readonly http: Http) {}

  look(url: string): Promise<LinkFacts | undefined> {
    const known = this.#known.get(url)
    if (known) return known
    const facts = fetchLinkFacts(this.http, url).catch(() => undefined)
    this.#known.set(url, facts)
    this.#forget()
    return facts
  }

  #forget() {
    if (this.#known.size <= MOST) return
    const [oldest] = this.#known.keys()
    this.#known.delete(oldest)
  }
}
