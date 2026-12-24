export interface DirectoryItem {
  id: string
  name: string
  detail?: string
  logo?: string | null
  /**
   * How it stands, when that is worth a word in the list.
   */
  state?: string
  tone?: 'danger'
}

export interface DirectoryGroup {
  id: string
  title: string
  items: readonly DirectoryItem[]
}
