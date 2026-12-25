/**
 * Makes something that outlives the component that first asks for it. What
 * it derives would otherwise stop at its last value when that component
 * goes.
 */
export function lasting<T>(make: () => T): T {
  const made: T[] = []
  $effect.root(() => {
    made.push(make())
  })
  return made[0] as T
}
