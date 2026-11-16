import { useMemo, useState } from 'react'
import { alignList, listChangeMask } from './listDiff'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function display(value: unknown): string {
  if (value === undefined) return '—'
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

export type StateChanges = Record<string, { existed: boolean; before: unknown }>
const pointer = (parent: string, key: string) => parent + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')
const decodeKey = (key: string) => key.replaceAll('~1', '/').replaceAll('~0', '~')

export function StateTree({ value, changes, remember = false }: {
  value: unknown; changes?: StateChanges; remember?: boolean
}) {
  const { removedCandidates, branchChanges, lists } = useMemo(() => {
    const parents = new Map<string, string[]>()
    const branches = new Map<string, number>()
    const lists = new Map<string, ReturnType<typeof alignList>>()
    for (const [path, change] of Object.entries(changes ?? {})) {
      const parts = path.slice(1).split('/')
      let current: unknown = value
      let present = true
      for (const part of parts) {
        const name = decodeKey(part)
        if (current === null || typeof current !== 'object' || !Object.hasOwn(current, name)) {
          present = false
          break
        }
        current = (current as Record<string, unknown>)[name]
      }
      if ((!present && !change.existed) || (present && change.existed &&
          JSON.stringify(current) === JSON.stringify(change.before))) continue
      const rows = present && change.existed && Array.isArray(current) && Array.isArray(change.before)
        ? alignList(change.before, current) : null
      if (rows) lists.set(path, rows)
      const mask = rows ? listChangeMask(rows) : !present ? 2 : change.existed ? 4 : 1
      if (!mask) continue
      for (let slash = path.lastIndexOf('/'); slash >= 0; slash = path.lastIndexOf('/', slash - 1)) {
        const parent = path.slice(0, slash)
        branches.set(parent, (branches.get(parent) ?? 0) | mask)
        if (slash === 0) break
      }
      if (!change.existed) continue
      const slash = path.lastIndexOf('/')
      if (slash < 0) continue
      const parent = path.slice(0, slash)
      const keys = parents.get(parent) ?? []
      keys.push(decodeKey(path.slice(slash + 1)))
      parents.set(parent, keys)
    }
    return { removedCandidates: parents, branchChanges: branches, lists }
  }, [changes, value])
  return <StateNode label="state" path="" value={value} remember={remember} changes={changes} candidates={removedCandidates} branches={branchChanges} lists={lists} />
}

function StateNode({ value, label, path, remember, changes, candidates, branches, lists, tone, itemBefore }: {
  value: unknown; label: string; path: string; remember: boolean; changes?: StateChanges
  candidates?: Map<string, string[]>; tone?: 'added' | 'removed'
  branches?: Map<string, number>
  lists?: Map<string, ReturnType<typeof alignList>>
  itemBefore?: { value: unknown }
}) {
  const key = `ntrace:agent-state:node:${path}`
  const [open, setOpen] = useState(() => {
    try {
      const saved = remember ? sessionStorage.getItem(key) : null
      if (saved !== null) return saved === 'true'
    } catch { /* Storage may be disabled. */ }
    return path === '' && !!changes
  })
  const change = itemBefore ? { existed: true, before: itemBefore.value }
    : changes && Object.hasOwn(changes, path) ? changes[path] : undefined
  const listBefore = Array.isArray(value) && Array.isArray(change?.before) ? change.before : null
  const listRows = useMemo(() => lists?.get(path) ??
    (listBefore && Array.isArray(value) ? alignList(listBefore, value) : null), [lists, path, listBefore, value])
  const updated = !listRows && !!change?.existed && JSON.stringify(change.before) !== JSON.stringify(value)
  const style = tone ?? (change && !change.existed ? 'added' : undefined)
  const className = updated ? ' state-value-updated' : style ? ` state-value-${style}` : ''
  const indicators = listRows ? listChangeMask(listRows) : branches?.get(path) ?? 0
  const comparison = (before: string, after: string) => <span className="state-update-pair">
    <code className="state-update-old">{before}</code><span aria-hidden="true">→</span><code className="state-update-new">{after}</code>
  </span>
  if (value === null || typeof value !== 'object') return <div className={`state-leaf${className}`}><b>{label}</b>
    {updated ? comparison(display(change?.before), display(value)) : <code>{display(value)}</code>}</div>
  const entries = Object.entries(value)
  const preview = Array.isArray(value) ? '[...]' : `{ ${entries.slice(0, 6).map(([name, item]) =>
    `${name}: ${item !== null && typeof item === 'object' ? (Array.isArray(item) ? '[...]' : '{…}') : display(item).slice(0, 80)}`
  ).join(', ')}${entries.length > 6 ? ', …' : ''} }`
  return <details className={`state-node${className}`} open={open} onToggle={event => {
    const next = event.currentTarget.open
    setOpen(next)
    if (remember) {
      try { sessionStorage.setItem(key, String(next)) } catch { /* Storage may be disabled. */ }
    }
  }}>
    <summary><b>{label}</b>{updated ? comparison(
      Array.isArray(change?.before) ? '[...]' : change?.before && typeof change.before === 'object' ? '{…}' : display(change?.before),
      Array.isArray(value) ? '[...]' : '{…}',
    ) : <span title={preview}>{preview}</span>}
      {!!indicators && <i className={`state-diff-indicator diff-${indicators}`} aria-label={`Contains ${
        [indicators & 1 ? 'additions' : '', indicators & 2 ? 'removals' : '', indicators & 4 ? 'updates' : '']
          .filter(Boolean).join(' and ')
      }`} role="img" />}
    </summary>
    {open && <div className="state-children">
      {updated && <pre className="state-update-old" aria-label="Previous value">{display(change?.before)}</pre>}
      {listRows && listBefore && Array.isArray(value) ? listRows.map(row => {
        if (row.afterIndex === undefined) {
          const index = row.beforeIndex!
          return <StateNode key={`removed-${index}`} label={String(index)} value={listBefore[index]}
            path={`${path}/~removed-${index}`} remember={remember} tone="removed" />
        }
        const index = row.afterIndex
        return <StateNode key={index} label={String(index)} value={value[index]} path={pointer(path, String(index))}
          remember={remember} tone={row.kind === 'added' ? 'added' : style}
          itemBefore={row.kind === 'updated' ? { value: listBefore[row.beforeIndex!] } : undefined} />
      }) : entries.map(([name, item]) => <StateNode key={name} label={name} value={item} path={pointer(path, name)}
        remember={remember} changes={changes} candidates={candidates} branches={branches} lists={lists} tone={style} />)}
      {candidates?.get(path)?.filter(name => !Object.hasOwn(value, name)).map(name =>
        <StateNode key={name} label={name} value={changes?.[pointer(path, name)].before}
          path={pointer(path, name)} remember={remember} tone="removed" />)}
    </div>}
  </details>
}

function expectedType(value: unknown): string {
  const schema = record(value)
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.split('/').pop() ?? ''
    return name || '未知'
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[key])) return schema[key].map(item => expectedType(item)).join(key === 'allOf' ? ' & ' : ' | ')
  }
  if (Array.isArray(schema.enum)) return schema.enum.map(item => JSON.stringify(item)).join(' | ')
  if (schema.type === 'array') return `array<${expectedType(schema.items)}>`
  return Array.isArray(schema.type) ? schema.type.join(' | ') : typeof schema.type === 'string' ? schema.type : '未知'
}

export function ToolCalls({ calls, tools = [], showTypes = false, showName = true }: { calls: unknown; tools?: unknown[]; showTypes?: boolean; showName?: boolean }) {
  if (!Array.isArray(calls) || !calls.length) return <div className="detail-empty">No tool calls</div>
  return <div className="tool-detail-list">{calls.map((value, index) => {
    const call = record(value)
    const fn = Object.keys(record(call.function)).length ? record(call.function) : call
    const name = typeof fn.name === 'string' ? fn.name : 'Tool'
    let args = fn.args ?? fn.arguments ?? {}
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { /* Keep malformed arguments visible. */ } }
    const definition = tools.map(record).map(tool => Object.keys(record(tool.function)).length ? record(tool.function) : tool).find(tool => tool.name === name)
    const schema = record(definition?.parameters)
    const properties = record(schema.properties)
    const entries: [string, unknown][] = args !== null && typeof args === 'object' && !Array.isArray(args) ? Object.entries(args) : [['arguments', args]]
    return <article className="tool-detail" key={index}>{showName && <h4>{name}</h4>}
      {entries.length === 0 && <pre>{'{}'}</pre>}
      {entries.map(([key, actual]) => <div className="tool-argument" key={key}>
        {showTypes ? <pre>{`${key}: ${expectedType(properties[key])} = [${display(actual)}]`}</pre>
          : <><header><b>{key}</b></header><pre>{display(actual)}</pre></>}
      </div>)}
    </article>
  })}</div>
}

export function toolResultContents(value: unknown): unknown[] {
  if (value == null) return []
  if (Array.isArray(value)) return value.flatMap(toolResultContents)
  if (typeof value !== 'object') return [value]
  const item = record(value)
  if ('content' in item) return [item.content]
  // LangGraph tools can return Command(update={messages: [ToolMessage(...)]}).
  const messages = record(item.update).messages
  return Array.isArray(messages) ? messages.filter(message => record(message).type === 'tool').flatMap(toolResultContents) : []
}

export function ToolResults({ results }: { results: unknown }) {
  const contents = toolResultContents(results)
  return <div className="tool-detail-list">{contents.length ? contents.map((content, index) => <pre key={index}>{display(content)}</pre>) : <div className="detail-empty">No tool result content</div>}</div>
}
