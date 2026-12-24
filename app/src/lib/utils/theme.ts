export type ThemePreference = 'system' | 'light' | 'dark'

function setThemeAttribute(theme: ThemePreference): void {
  const { dataset } = document.documentElement
  if (theme === 'system') delete dataset.theme
  else dataset.theme = theme
}

/**
 * Switches theme as a single cross-fade of the whole page.
 */
export async function applyTheme(theme: ThemePreference): Promise<void> {
  if (!('startViewTransition' in document)) {
    setThemeAttribute(theme)
    return
  }
  const { dataset } = document.documentElement
  dataset.themeSwitching = ''
  const transition = document.startViewTransition(() => {
    setThemeAttribute(theme)
  })
  try {
    await transition.finished
  } finally {
    delete dataset.themeSwitching
  }
}
