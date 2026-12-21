/** Where an arrow, Home, or End key moves from one tab of `count`; null for any other key. */
export function tabKeyTarget(key: string, current: number, count: number): number | null {
  if (count === 0) return null
  switch (key) {
    case "ArrowRight":
      return (current + 1) % count
    case "ArrowLeft":
      return (current - 1 + count) % count
    case "Home":
      return 0
    case "End":
      return count - 1
    default:
      return null
  }
}
