import { createContext } from 'svelte'

/**
 * What is looked for among the tools. It stays from one kind to the next.
 */
export class ToolSearch {
  text = $state('')
}

export const [getToolSearch, setToolSearch] = createContext<ToolSearch>()
