import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'
import { LABEL_WIDTH, clampDrawerHeight, formatDuration } from './traceMath'
import type { AgentSummary, TokenCostBreakdown, TraceSpan } from './types'

export interface TimeRange { startMs: number; endMs: number }
export interface RangeStatistics extends TokenCostBreakdown {
  durationMs: number
  spanCount: number
  llmCalls: number
  tools: Array<{ spanId: number; agentId: number; startedAt: string; name: string }>
}
export const intersectsRange = (span: TraceSpan, range: TimeRange) =>
  Date.parse(span.started_at) <= range.endMs &&
  (span.ended_at ? Date.parse(span.ended_at) : Infinity) >= range.startMs

export function rangeQuery(range?: TimeRange | null): string {
  return range ? `?start_ms=${range.startMs}&end_ms=${range.endMs}` : ''
}

export function useRangeDrag(viewport: RefObject<HTMLDivElement | null>, startMs: number,
  endMs: number, pixelsPerMs: number, onCommit?: (range: TimeRange) => void) {
  const overlayRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; anchor: number; x: number; initialX: number; moved: boolean } | null>(null)
  const frame = useRef(0)
  const suppressClick = useRef(false)
  const timeAt = (x: number) => {
    const element = viewport.current!
    const left = element.getBoundingClientRect().left + LABEL_WIDTH
    return Math.max(startMs, Math.min(endMs, startMs + (Math.max(0, x - left) + element.scrollLeft) / pixelsPerMs))
  }
  const update = () => {
    const active = drag.current
    const element = viewport.current
    if (!active || !element) return
    if (active.moved) {
      const rect = element.getBoundingClientRect()
      const edge = 40
      const velocity = active.x < rect.left + LABEL_WIDTH + edge ? -14
        : active.x > rect.right - edge ? 14 : 0
      element.scrollLeft = Math.max(0, Math.min(element.scrollWidth - element.clientWidth, element.scrollLeft + velocity))
      const current = timeAt(active.x)
      const next = { startMs: Math.min(active.anchor, current), endMs: Math.max(active.anchor, current) }
      const overlay = overlayRef.current
      if (overlay) {
        overlay.hidden = false
        overlay.style.left = `${LABEL_WIDTH + (next.startMs - startMs) * pixelsPerMs}px`
        overlay.style.width = `${Math.max(1, (next.endMs - next.startMs) * pixelsPerMs)}px`
        overlay.children[0].textContent = new Date(next.startMs).toISOString().slice(11, 23)
        overlay.children[1].textContent = new Date(next.endMs).toISOString().slice(11, 23)
      }
    }
    frame.current = requestAnimationFrame(update)
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const finish = (event: ReactPointerEvent<HTMLDivElement>, cancel = false) => {
    const active = drag.current
    if (!active || event.pointerId !== active.id) return
    cancelAnimationFrame(frame.current)
    if (active.moved && !cancel) {
      const current = timeAt(event.clientX)
      onCommit?.({ startMs: Math.min(active.anchor, current), endMs: Math.max(active.anchor, current) })
    }
    suppressClick.current = active.moved
    drag.current = null
    if (overlayRef.current) overlayRef.current.hidden = true
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  return { overlayRef, handlers: {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!onCommit || event.button !== 0 || !(event.target as HTMLElement).closest('.lane')) return
      suppressClick.current = false
      drag.current = { id: event.pointerId, anchor: timeAt(event.clientX), x: event.clientX, initialX: event.clientX, moved: false }
      frame.current = requestAnimationFrame(update)
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = drag.current
      if (!active || active.id !== event.pointerId) return
      active.x = event.clientX
      if (Math.abs(event.clientX - active.initialX) > 4) {
        active.moved = true
        event.currentTarget.setPointerCapture(event.pointerId)
      }
    },
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => finish(event),
    onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => finish(event, true),
    onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressClick.current) {
        if (!(event.target as HTMLElement).closest('.agent-label')) event.stopPropagation()
        suppressClick.current = false
      }
    },
  } }
}

export function RangeDrawer({ traceId, range, agents, spans, onClose, onSelect }: {
  traceId: number; range: TimeRange; agents: AgentSummary[]; spans: TraceSpan[]
  onClose: () => void; onSelect: (spanId: number) => void
}) {
  const [data, setData] = useState<RangeStatistics | null>(null)
  const [visibleTools, setVisibleTools] = useState(100)
  const [error, setError] = useState('')
  const [activeAgentId, setActiveAgentId] = useState<number | null>(null)
  const [height, setHeight] = useState(() => clampDrawerHeight(310, window.innerHeight))
  const resizeRef = useRef<{ pointerId: number; y: number; height: number } | null>(null)
  useEffect(() => {
    const resizeWindow = () => setHeight(value => clampDrawerHeight(value, window.innerHeight))
    window.addEventListener('resize', resizeWindow)
    return () => { window.removeEventListener('resize', resizeWindow); document.body.classList.remove('resizing-drawer') }
  }, [])
  const stopResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current?.pointerId !== event.pointerId) return
    resizeRef.current = null
    document.body.classList.remove('resizing-drawer')
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const involvedAgents = useMemo(() => {
    const ids = new Set(spans.filter(span => intersectsRange(span, range)).map(span => span.agent_id))
    return agents.filter(agent => ids.has(agent.agent_id)).sort((a, b) => a.activation_order - b.activation_order)
  }, [agents, spans, range])
  const activeAgent = involvedAgents.find(agent => agent.agent_id === activeAgentId) ?? involvedAgents[0]
  const tools = useMemo(() => (data?.tools ?? []).filter(tool => tool.agentId === activeAgent?.agent_id)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.spanId - b.spanId), [data, activeAgent?.agent_id])
  const toolCounts = useMemo(() => {
    const counts = new Map<string, number>()
    tools.forEach(tool => counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1))
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [tools])
  const colors = useMemo(() => new Map([...new Set(data?.tools.map(tool => tool.name) ?? [])].sort()
    .map((name, index) => [name, `hsl(${(index * 137.508 + 165) % 360} 68% 70%)`])), [data])
  useEffect(() => {
    const controller = new AbortController()
    setData(null); setError(''); setVisibleTools(100); setActiveAgentId(null)
    const timer = setTimeout(() => {
      void fetch(`/api/v1/traces/${traceId}/range-stats${rangeQuery(range)}`, { signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error(`Unable to load range (${response.status})`)
          const result: RangeStatistics = await response.json()
          if (!controller.signal.aborted) setData(result)
        }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)) })
    }, 150)
    return () => { clearTimeout(timer); controller.abort() }
  }, [traceId, range])
  return <aside className="detail-drawer range-drawer" style={{ height }} aria-label="Selected time range statistics"
    onDoubleClick={event => {
      if ((event.target as HTMLElement).matches('.range-drawer, .range-agent-content, .tool-sequence, .range-tabs')) onClose()
    }}>
    <div className="drawer-resizer" role="separator" aria-label="Resize range details" aria-orientation="horizontal" tabIndex={0}
      onPointerDown={event => {
        if (event.button !== 0) return
        resizeRef.current = { pointerId: event.pointerId, y: event.clientY, height }
        event.currentTarget.setPointerCapture(event.pointerId)
        document.body.classList.add('resizing-drawer')
        event.preventDefault()
      }}
      onPointerMove={event => {
        const drag = resizeRef.current
        if (drag?.pointerId === event.pointerId) setHeight(clampDrawerHeight(drag.height + drag.y - event.clientY, window.innerHeight))
      }}
      onPointerUp={stopResize} onPointerCancel={stopResize} onLostPointerCapture={stopResize}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        setHeight(value => clampDrawerHeight(value + (event.key === 'ArrowUp' ? 32 : -32), window.innerHeight))
        event.preventDefault()
      }}><span /></div>
    <div className="range-overview">
      <table className="range-overview-table" aria-label="选区摘要">
        <thead><tr><th rowSpan={2} scope="col">开始</th><th rowSpan={2} scope="col">结束</th><th rowSpan={2} scope="col">耗时</th><th colSpan={3} scope="colgroup">Token 开销</th></tr>
          <tr><th scope="col">未缓存</th><th scope="col">已缓存</th><th scope="col">输出</th></tr></thead>
        <tbody><tr><td>{new Date(range.startMs).toISOString().slice(11, 23)}</td><td>{new Date(range.endMs).toISOString().slice(11, 23)}</td><td>{formatDuration(range.endMs - range.startMs)}</td>
          {[data?.uncachedInputTokens, data?.cachedTokens, data?.outputTokens].map((value, index) => <td key={index}>{value?.toLocaleString() ?? '…'}</td>)}
        </tr></tbody>
      </table>
    </div>
    <div className="range-tabs" role="tablist" aria-label="选区 Agent">
      {involvedAgents.map(agent => <button key={agent.agent_id} role="tab" id={`range-tab-${agent.agent_id}`}
        aria-controls={`range-agent-${agent.agent_id}`} aria-selected={agent.agent_id === activeAgent?.agent_id}
        onClick={() => { setActiveAgentId(agent.agent_id); setVisibleTools(100) }}>{agent.agent_name}</button>)}
    </div>
    <section className="range-agent-content" role="tabpanel" id={`range-agent-${activeAgent?.agent_id}`} aria-labelledby={activeAgent ? `range-tab-${activeAgent.agent_id}` : undefined}>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">正在计算区间统计…</p>}
      {data && <>
        <div className="tool-sequence" aria-label="工具调用顺序">
          {tools.slice(0, visibleTools).map((tool, index) => <Fragment key={tool.spanId}>
            {index > 0 && <span aria-hidden="true">-</span>}
            <button style={{ color: colors.get(tool.name) }} onClick={() => onSelect(tool.spanId)}>{tool.name}</button>
          </Fragment>)}
          {visibleTools < tools.length && <button onClick={() => setVisibleTools(count => count + 100)}>加载更多</button>}
        </div>
        {tools.length === 0 ? <p className="range-empty">该泳道在选区内没有工具调用</p> : <table className="tool-count-table" aria-label="工具调用次数">
          <thead><tr><th>工具</th><th>调用次数</th></tr></thead>
          <tbody>{toolCounts.map(([name, count]) => <tr key={name}><td>{name}</td><td>{count}</td></tr>)}</tbody>
        </table>}
      </>}
    </section>
  </aside>
}
