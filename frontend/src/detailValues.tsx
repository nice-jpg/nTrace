import { useState } from 'react'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function display(value: unknown): string {
  if (value === undefined) return '—'
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

export function StateTree({ value, label = 'state' }: { value: unknown; label?: string }) {
  const [open, setOpen] = useState(false)
  if (value === null || typeof value !== 'object') return <div className="state-leaf"><b>{label}</b><pre>{display(value)}</pre></div>
  const entries = Object.entries(value)
  const preview = `${Array.isArray(value) ? '[' : '{'} ${entries.slice(0, 6).map(([key, item]) =>
    `${key}: ${item !== null && typeof item === 'object' ? (Array.isArray(item) ? '[…]' : '{…}') : display(item).slice(0, 80)}`
  ).join(', ')}${entries.length > 6 ? ', …' : ''} ${Array.isArray(value) ? ']' : '}'}`
  return <details className="state-node" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><b>{label}</b><span title={preview}>{preview}</span></summary>
    {open && <div className="state-children">{entries.map(([key, item]) => <StateTree key={key} label={key} value={item} />)}</div>}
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
