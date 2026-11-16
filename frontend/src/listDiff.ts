type ListRow = {
  beforeIndex?: number
  afterIndex?: number
  kind: 'same' | 'added' | 'removed' | 'updated'
}

export function listChangeMask(rows: ListRow[]): number {
  return rows.reduce((mask, row) => mask |
    (row.kind === 'added' ? 1 : row.kind === 'removed' ? 2 : row.kind === 'updated' ? 4 : 0), 0)
}

function fingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  })
}

export function alignList(before: unknown[], after: unknown[]): ListRow[] {
  const oldKeys = before.map(fingerprint)
  const newKeys = after.map(fingerprint)
  const rows: ListRow[] = []
  let start = 0
  let oldEnd = before.length
  let newEnd = after.length
  while (start < oldEnd && start < newEnd && oldKeys[start] === newKeys[start]) {
    rows.push({ beforeIndex: start, afterIndex: start, kind: 'same' })
    start++
  }
  while (oldEnd > start && newEnd > start && oldKeys[oldEnd - 1] === newKeys[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  let i = start
  let j = start
  const gap = (nextOld: number, nextNew: number) => {
    while (i < nextOld && j < nextNew) rows.push({
      kind: oldKeys[i] === newKeys[j] ? 'same' : 'updated', beforeIndex: i++, afterIndex: j++,
    })
    while (i < nextOld) rows.push({ kind: 'removed', beforeIndex: i++ })
    while (j < nextNew) rows.push({ kind: 'added', afterIndex: j++ })
  }

  // Anchor unchanged values with an LCS; only align unmatched runs by position.
  // Bound the matrix for very large dissimilar lists. Prefix/suffix edits stay linear.
  const width = newEnd - start + 1
  if (oldEnd > start && newEnd > start && (oldEnd - start + 1) * width <= 250_000) {
    const table = new Uint32Array((oldEnd - start + 1) * width)
    const at = (a: number, b: number) => (a - start) * width + b - start
    for (let a = oldEnd - 1; a >= start; a--) {
      for (let b = newEnd - 1; b >= start; b--) {
        table[at(a, b)] = oldKeys[a] === newKeys[b]
          ? 1 + table[at(a + 1, b + 1)]
          : Math.max(table[at(a + 1, b)], table[at(a, b + 1)])
      }
    }
    let a = start
    let b = start
    while (a < oldEnd && b < newEnd) {
      if (oldKeys[a] === newKeys[b]) {
        gap(a, b)
        rows.push({ kind: 'same', beforeIndex: a++, afterIndex: b++ })
        i = a
        j = b
      } else if (table[at(a + 1, b)] >= table[at(a, b + 1)]) a++
      else b++
    }
  }
  gap(oldEnd, newEnd)
  while (i < before.length && j < after.length) rows.push({ kind: 'same', beforeIndex: i++, afterIndex: j++ })
  return rows
}
