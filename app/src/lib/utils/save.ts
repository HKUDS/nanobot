/**
 * Hands something to the browser to keep as a file.
 */
export function saveAs(name: string, content: BlobPart) {
  const url = URL.createObjectURL(new Blob([content]))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 0)
}
