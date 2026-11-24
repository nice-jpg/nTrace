import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { EChartsOption } from 'echarts'
import HostStateExplorer from './HostStateExplorer'
import { ToolCalls, ToolResults } from './detailValues'
import {
  deleteTrace as deleteTraceRequest,
  fetchAgentTokenStatistics,
  fetchSpan,
  fetchTrace,
  fetchTraces,
  fetchUserInputs,
  openTraceStream,
  updateTraceMetadata,
} from './api'
import {
  LABEL_WIDTH,
  RULER_HEIGHT,
  centeredZoomScrollLeft,
  childConnectorSpans,
  clampDrawerHeight,
  decodeEscapedText,
  formatDuration,
  formatTickLabel,
  layoutAgentRows,
  layoutSpan,
  tokenColor,
  tokenCost,
  tokenCostBreakdown,
  upsertTimelineSpan,
  upsertEvent,
} from './traceMath'
import type {
  AgentSummary,
  AgentTokenStatistics,
  TokenStatPoint,
  TraceDetail,
  TraceEvent,
  TraceListItem,
  TraceSpan,
} from './types'
import type { AgentRowLayout } from './traceMath'
import { getCachedTrace, putCachedTrace } from './traceCache'
import { RangeDrawer, intersectsRange, useRangeDrag, type TimeRange } from './rangeSelection'

const ReactECharts = lazy(() => import('./TokenChartRenderer'))

type TracePage = 'trace' | 'favorites'

const Icon = ({ name }: { name: 'trace' | 'favorite' | 'activity' | 'chevron' | 'copy' | 'close' }) => {
  const paths = {
    trace: <><path d="M4 18V9m5 9V5m5 13v-7m5 7V3" /><path d="M2 21h20" /></>,
    favorite: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z" />,
    activity: <path d="M3 12h4l2.2-6 4.2 12 2.1-6H21" />,
    chevron: <path d="m9 18 6-6-6-6" />,
    copy: <><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true">{paths[name]}</svg>
}

interface SpanSelection {
  timeline: TraceSpan
  detail: TraceSpan | null
  loading: boolean
  error: string
}

interface AgentStatsSelection {
  data: AgentTokenStatistics | null
  loading: boolean
  error: string
}

export default function App() {
  const [activePage, setActivePage] = useState<TracePage>('trace')
  const [traceLists, setTraceLists] = useState<Record<TracePage, TraceListItem[]>>({ trace: [], favorites: [] })
  const [renameTrace, setRenameTrace] = useState<TraceListItem | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<TraceDetail | null>(null)
  const [selectedSpan, setSelectedSpan] = useState<SpanSelection | null>(null)
  const [selectedRange, setSelectedRange] = useState<TimeRange | null>(null)
  useEffect(() => { setSelectedRange(null) }, [selectedId])
  const [selectedAgentId, setSelectedAgentId] = useState<number | null>(null)
  const [statsMode, setStatsMode] = useState<'agent' | 'range'>('agent')
  const statisticsRange = statsMode === 'range' ? selectedRange : null
  const [agentStats, setAgentStats] = useState<AgentStatsSelection | null>(null)
  const [liveStats, setLiveStats] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(true)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const selectedIdRef = useRef<number | null>(null)
  const traceCacheRef = useRef(new Map<number, TraceDetail>())
  const spanCacheRef = useRef(new Map<number, Map<number, TraceSpan>>())
  const statsCacheRef = useRef(new Map<number, Map<number, AgentTokenStatistics>>())
  const spanRequestRef = useRef(0)
  const statsRequestRef = useRef(0)
  const activePageRef = useRef<TracePage>('trace')
  const loadedPagesRef = useRef(new Set<TracePage>())

  const traces = traceLists[activePage]

  useEffect(() => { selectedIdRef.current = selectedId }, [selectedId])

  const refreshTraces = useCallback(async (page: TracePage = activePageRef.current) => {
    try {
      const next = await fetchTraces(page === 'favorites')
      loadedPagesRef.current.add(page)
      setTraceLists((current) => ({ ...current, [page]: next }))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const applyTraceUpdate = useCallback((trace: TraceListItem) => {
    setTraceLists((current) => {
      const withoutTrace = {
        trace: current.trace.filter((item) => item.trace_id !== trace.trace_id),
        favorites: current.favorites.filter((item) => item.trace_id !== trace.trace_id),
      }
      const target: TracePage = trace.favorite ? 'favorites' : 'trace'
      return { ...withoutTrace, [target]: [trace, ...withoutTrace[target]] }
    })
    setDetail((current) => current?.trace_id === trace.trace_id
      ? { ...current, display_name: trace.display_name, favorite: trace.favorite }
      : current)
  }, [])

  const cacheTrace = useCallback((trace: TraceDetail) => {
    const evicted = putCachedTrace(traceCacheRef.current, trace)
    evicted.forEach((traceId) => {
      spanCacheRef.current.delete(traceId)
      statsCacheRef.current.delete(traceId)
    })
  }, [])

  const refreshSelected = useCallback(async (
    traceId: number | null = selectedIdRef.current,
    force = false,
  ) => {
    if (traceId === null) return
    if (!force) {
      const cached = getCachedTrace(traceCacheRef.current, traceId)
      if (cached) {
        setDetail(cached)
        setError('')
        return
      }
    }
    setDetail(null)
    try {
      const next = await fetchTrace(traceId)
      cacheTrace(next)
      if (selectedIdRef.current !== traceId) return
      setDetail(next)
      setError('')
    } catch (reason) {
      if (selectedIdRef.current !== traceId) return
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [cacheTrace])

  const removeTraceLocally = useCallback((traceId: number) => {
    traceCacheRef.current.delete(traceId)
    spanCacheRef.current.delete(traceId)
    statsCacheRef.current.delete(traceId)
    setTraceLists((current) => ({
      trace: current.trace.filter((trace) => trace.trace_id !== traceId),
      favorites: current.favorites.filter((trace) => trace.trace_id !== traceId),
    }))
    if (selectedIdRef.current === traceId) {
      setSelectedSpan(null)
      setSelectedAgentId(null)
      setAgentStats(null)
      setDetail(null)
      setSelectedId(null)
    }
  }, [])

  const deleteTrace = useCallback(async (traceId: number) => {
    try {
      await deleteTraceRequest(traceId)
      removeTraceLocally(traceId)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [removeTraceLocally])

  const updateTrace = useCallback(async (
    traceId: number,
    updates: { display_name?: string; favorite?: boolean },
  ) => {
    try {
      const next = await updateTraceMetadata(traceId, updates)
      applyTraceUpdate(next)
      if (updates.favorite !== undefined && selectedIdRef.current === traceId) {
        setSelectedSpan(null)
        setSelectedAgentId(null)
        setAgentStats(null)
        setDetail(null)
        setSelectedId(null)
      }
      setError('')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    }
  }, [applyTraceUpdate])

  const switchPage = useCallback((page: TracePage) => {
    if (page === activePageRef.current) return
    activePageRef.current = page
    setActivePage(page)
    setSelectedSpan(null)
    setSelectedAgentId(null)
    setAgentStats(null)
    setDetail(null)
    setSelectedId(null)
    if (!loadedPagesRef.current.has(page)) void refreshTraces(page)
  }, [refreshTraces])

  const selectSpan = useCallback((span: TraceSpan) => {
    setSelectedRange(null)
    spanRequestRef.current += 1
    setSelectedSpan({ timeline: span, detail: null, loading: false, error: '' })
  }, [])

  const loadSpanDetails = useCallback(async (span: TraceSpan) => {
    const cached = spanCacheRef.current.get(span.trace_id)?.get(span.span_id)
    if (cached) {
      setSelectedSpan((current) => current?.timeline.span_id === span.span_id
        ? { ...current, detail: cached, loading: false, error: '' }
        : current)
      return
    }
    const requestId = ++spanRequestRef.current
    setSelectedSpan((current) => current?.timeline.span_id === span.span_id
      ? { ...current, loading: true, error: '' }
      : current)
    try {
      const next = await fetchSpan(span.trace_id, span.span_id)
      let traceSpans = spanCacheRef.current.get(span.trace_id)
      if (!traceSpans) {
        traceSpans = new Map<number, TraceSpan>()
        spanCacheRef.current.set(span.trace_id, traceSpans)
      }
      traceSpans.set(span.span_id, next)
      if (requestId !== spanRequestRef.current) return
      setSelectedSpan({ timeline: span, detail: next, loading: false, error: '' })
    } catch (reason) {
      if (requestId !== spanRequestRef.current) return
      setSelectedSpan({
        timeline: span,
        detail: null,
        loading: false,
        error: reason instanceof Error ? reason.message : String(reason),
      })
    }
  }, [])

  const clearSelectedSpan = useCallback(() => {
    spanRequestRef.current += 1
    setSelectedSpan(null)
  }, [])

  useEffect(() => { void refreshTraces('trace') }, [refreshTraces])
  useEffect(() => { void refreshSelected(selectedId) }, [selectedId, refreshSelected])
  useEffect(() => {
    if (!selectedSpan || detail?.trace_id !== selectedSpan.timeline.trace_id) return
    const next = detail.spans.find(span => span.span_id === selectedSpan.timeline.span_id)
    if (!next || next.ended_at === selectedSpan.timeline.ended_at) return
    spanRequestRef.current += 1
    setSelectedSpan({ timeline: next, detail: null, loading: false, error: '' })
  }, [detail, selectedSpan])
  useEffect(() => {
    if (!selectedSpan || selectedSpan.detail || selectedSpan.loading) return
    void loadSpanDetails(selectedSpan.timeline)
  }, [loadSpanDetails, selectedSpan])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const requestId = ++statsRequestRef.current
    if (selectedId === null || selectedAgentId === null) {
      setAgentStats(null)
      return
    }
    const cached = statisticsRange ? undefined : statsCacheRef.current.get(selectedId)?.get(selectedAgentId)
    if (cached && !liveStats) {
      setAgentStats({ data: cached, loading: false, error: '' })
      return
    }
    setAgentStats({ data: cached ?? null, loading: true, error: '' })
    const refresh = () => {
      const request = fetchAgentTokenStatistics(selectedId, selectedAgentId, statisticsRange)
      void request.then((statistics) => {
      if (cancelled || requestId !== statsRequestRef.current) return
      let traceStats = statsCacheRef.current.get(selectedId)
      if (!traceStats) {
        traceStats = new Map()
        statsCacheRef.current.set(selectedId, traceStats)
      }
      if (!statisticsRange) traceStats.set(selectedAgentId, statistics)
      if (!cancelled && requestId === statsRequestRef.current) {
        setAgentStats({ data: statistics, loading: false, error: '' })
      }
    }).catch((reason) => {
      if (!cancelled && requestId === statsRequestRef.current) {
        setAgentStats((current) => ({
          data: current?.data ?? null,
          loading: false,
          error: reason instanceof Error ? reason.message : String(reason),
        }))
      }
    }).finally(() => {
      if (liveStats && !cancelled) timer = setTimeout(refresh, 2000)
    }) }
    refresh()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [selectedAgentId, selectedId, liveStats, statisticsRange])

  useEffect(() => openTraceStream(
    (event) => {
      setConnected(true)
      setTraceLists((current) => current.favorites.some((trace) => trace.trace_id === event.trace_id)
        ? current
        : { ...current, trace: updateTraceList(current.trace, event) })
      spanCacheRef.current.get(event.trace_id)?.delete(event.span_id)
      statsCacheRef.current.delete(event.trace_id)
      const cached = traceCacheRef.current.get(event.trace_id)
      const cachedUpdate = cached ? mergeLiveEvent(cached, event) : null
      if (cachedUpdate) traceCacheRef.current.set(event.trace_id, cachedUpdate)
      setDetail((current) => {
        if (!current || current.trace_id !== event.trace_id) return current
        return cachedUpdate ?? mergeLiveEvent(current, event)
      })
    },
    (reconnected) => {
      setConnected(true)
      void refreshTraces()
      if (reconnected) void refreshSelected(undefined, true)
    },
    removeTraceLocally,
    applyTraceUpdate,
  ), [applyTraceUpdate, refreshSelected, refreshTraces, removeTraceLocally])

  return (
    <div className="app-shell">
      <nav className="app-nav">
        <div className="brand-mark"><Icon name="activity" /></div>
        <button className={`nav-item ${activePage === 'trace' ? 'active' : ''}`} aria-label="Trace" onClick={() => switchPage('trace')}>
          <Icon name="trace" />
          <span>Trace</span>
        </button>
        <button className={`nav-item ${activePage === 'favorites' ? 'active' : ''}`} aria-label="Favorites" onClick={() => switchPage('favorites')}>
          <Icon name="favorite" />
          <span>Favorites</span>
        </button>
        <div className="nav-spacer" />
        <div className={`connection-dot ${connected ? 'online' : ''}`} title={connected ? 'Live stream connected' : 'Reconnecting'} />
      </nav>

      <HistoryPanel
        open={historyOpen}
        traces={traces}
        selectedId={selectedId}
        onToggle={() => setHistoryOpen((value) => !value)}
        onSelect={(id) => {
          setSelectedId(id)
          setSelectedAgentId(null)
          setAgentStats(null)
          clearSelectedSpan()
        }}
        onDelete={(id) => void deleteTrace(id)}
        title={activePage === 'favorites' ? 'Favorites' : 'Trace history'}
        favoritePage={activePage === 'favorites'}
        onRename={(trace) => setRenameTrace(trace)}
        onFavorite={(id, favorite) => void updateTrace(id, { favorite })}
      />

      <main className={`workspace ${selectedSpan || selectedRange ? 'detail-open' : ''}`}>
        <header className="topbar">
          <div>
            <span className="eyebrow">AGENT SMART TRACE</span>
            <h1>{detail ? traceHeading(detail) : activePage === 'favorites' ? 'Favorite traces' : 'Trace timeline'}</h1>
          </div>
          {detail && (
            <div className="trace-meta">
              <Status status={detail.status} />
              <span>{detail.agents.length} agents</span>
              <span>{detail.spans.length} spans</span>
            </div>
          )}
        </header>

        {error && <div className="error-banner">{error}</div>}
        {!detail && !error && <EmptyState />}
        {detail && <div className={`trace-main-row ${selectedAgentId !== null ? 'stats-open' : ''}`}>
          <Timeline
            key={detail.trace_id}
            trace={detail}
            selectedRange={selectedRange}
            onClearRange={() => { setSelectedRange(null); if (statsMode === 'range') setSelectedAgentId(null) }}
            onSelectRange={(range, agentId) => {
              setSelectedSpan(null); setSelectedRange(range); setStatsMode('range'); setLiveStats(false)
              setSelectedAgentId(agentId)
            }}
            selectedAgentId={statsMode === 'agent' ? selectedAgentId : null}
            selectedSpanId={selectedSpan?.timeline.span_id ?? null}
            onSelectAgent={(id) => { setStatsMode('agent'); setSelectedAgentId(id); setLiveStats(false) }}
            onSelectSpan={selectSpan}
          />
          {selectedAgentId !== null && detail.agents.some((agent) => agent.agent_id === selectedAgentId) && (
            <AgentStatsPanel
              agent={detail.agents.find((agent) => agent.agent_id === selectedAgentId)!}
              trace={detail}
              statistics={agentStats}
              live={liveStats}
              onToggleLive={() => setLiveStats((current) => !current)}
              onSelectSpan={selectSpan}
              onClose={() => { setSelectedAgentId(null); setAgentStats(null); setLiveStats(false) }}
            />
          )}
        </div>}
        {selectedRange && detail && <RangeDrawer traceId={detail.trace_id} range={selectedRange}
          agents={detail.agents} spans={detail.spans}
          onClose={() => { setSelectedRange(null); if (statsMode === 'range') setSelectedAgentId(null) }}
          onSelect={(id) => { const span = detail.spans.find(item => item.span_id === id); if (span) selectSpan(span) }} />}
        {selectedSpan && !selectedRange && (
          <DetailDrawer
            key={`${selectedSpan.timeline.trace_id}:${selectedSpan.timeline.span_id}`}
            span={selectedSpan.detail ?? selectedSpan.timeline}
            toolSpans={detail?.spans ?? []}
            loading={selectedSpan.loading}
            error={selectedSpan.error}
            onLoadDetails={() => void loadSpanDetails(selectedSpan.timeline)}
            onClose={clearSelectedSpan}
          />
        )}
      </main>
      {renameTrace && (
        <RenameTraceDialog
          trace={renameTrace}
          onClose={() => setRenameTrace(null)}
          onSave={async (displayName) => {
            if (await updateTrace(renameTrace.trace_id, { display_name: displayName })) {
              setRenameTrace(null)
            }
          }}
        />
      )}
    </div>
  )
}

function HistoryPanel({
  open, traces, selectedId, title, favoritePage, onToggle, onSelect, onDelete, onRename, onFavorite,
}: {
  open: boolean
  traces: TraceListItem[]
  selectedId: number | null
  title: string
  favoritePage: boolean
  onToggle: () => void
  onSelect: (traceId: number) => void
  onDelete: (traceId: number) => void
  onRename: (trace: TraceListItem) => void
  onFavorite: (traceId: number, favorite: boolean) => void
}) {
  const [contextMenu, setContextMenu] = useState<{ traceId: number; x: number; y: number } | null>(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextMenu])

  return (
    <aside className={`history-panel ${open ? 'open' : 'closed'}`}>
      <div className="history-heading">
        {open && <><span>{title}</span><strong>{traces.length}</strong></>}
        <button onClick={onToggle} aria-label={open ? 'Collapse history' : 'Expand history'}>
          <Icon name="chevron" />
        </button>
      </div>
      {open && <div className="history-list">
        {traces.map((trace) => (
          <button
            key={trace.trace_id}
            className={`history-card ${selectedId === trace.trace_id ? 'selected' : ''}`}
            onClick={() => onSelect(trace.trace_id)}
            onContextMenu={(event) => {
              event.preventDefault()
              setContextMenu({ traceId: trace.trace_id, x: event.clientX, y: event.clientY })
            }}
          >
            <div className="history-card-top">
              <code>{traceDisplayName(trace)}</code>
            </div>
          </button>
        ))}
        {traces.length === 0 && <div className="history-empty">{favoritePage ? 'No favorite traces yet.' : 'Waiting for the first trace…'}</div>}
      </div>}
      {contextMenu && (
        <div
          className="trace-context-menu"
          role="menu"
          style={{
            left: Math.min(contextMenu.x, window.innerWidth - 156),
            top: Math.min(contextMenu.y, window.innerHeight - 132),
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            role="menuitem"
            onClick={() => {
              const trace = traces.find((item) => item.trace_id === contextMenu.traceId)
              if (trace) onRename(trace)
              setContextMenu(null)
            }}
          >Rename</button>
          <button
            role="menuitem"
            onClick={() => {
              onFavorite(contextMenu.traceId, !favoritePage)
              setContextMenu(null)
            }}
          >{favoritePage ? 'Remove from favorites' : 'Add to favorites'}</button>
          <button
            className="danger"
            role="menuitem"
            onClick={() => {
              onDelete(contextMenu.traceId)
              setContextMenu(null)
            }}
          >Delete trace #{shortId(contextMenu.traceId)}</button>
        </div>
      )}
    </aside>
  )
}

function RenameTraceDialog({ trace, onClose, onSave }: {
  trace: TraceListItem
  onClose: () => void
  onSave: (displayName: string) => Promise<void>
}) {
  const [value, setValue] = useState(trace.display_name ?? `#${shortId(trace.trace_id)}`)
  const [saving, setSaving] = useState(false)
  const submit = async () => {
    const displayName = value.trim()
    if (!displayName || saving) return
    setSaving(true)
    await onSave(displayName)
    setSaving(false)
  }
  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <form
        className="rename-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-trace-title"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => { event.preventDefault(); void submit() }}
      >
        <span className="eyebrow">TRACE NAME</span>
        <h2 id="rename-trace-title">Rename trace</h2>
        <input
          autoFocus
          maxLength={256}
          aria-label="Trace name"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}
        />
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!value.trim() || saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  )
}

export function Timeline({ trace, selectedAgentId, selectedSpanId, onSelectAgent, onSelectSpan, selectedRange = null, onSelectRange, onClearRange }: {
  trace: TraceDetail
  selectedAgentId: number | null
  selectedSpanId: number | null
  onSelectAgent: (agentId: number) => void
  onSelectSpan: (span: TraceSpan) => void
  selectedRange?: TimeRange | null
  onSelectRange?: (range: TimeRange, agentId: number) => void
  onClearRange?: () => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const pointerAgentRef = useRef<number | null>(null)
  const agentUnderPointer = (event: ReactPointerEvent<HTMLDivElement>): number | null => {
    // Pointer capture retargets events to the viewport; hit-test the real cursor position.
    const target = document.elementFromPoint?.(event.clientX, event.clientY) ?? event.target as HTMLElement
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-agent-id]') : null
    return row ? Number(row.dataset.agentId) : null
  }
  const locatedSelection = useRef<string | null>(null)
  const [viewportWidth, setViewportWidth] = useState(900)
  const [zoom, setZoom] = useState(1)
  const [follow, setFollow] = useState(true)
  const [collapsedAgentIds, setCollapsedAgentIds] = useState<Set<number>>(() => new Set())

  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setViewportWidth(entry.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const agents = useMemo(() => [...trace.agents].sort((a, b) => a.activation_order - b.activation_order), [trace.agents])
  const rowLayouts = useMemo(
    () => layoutAgentRows(agents.map((agent) => agent.agent_id), collapsedAgentIds),
    [agents, collapsedAgentIds],
  )
  const rowsHeight = rowLayouts.reduce((height, row) => height + row.height, 0)
  const spans = trace.spans
  const startMs = Math.min(...spans.map((span) => Date.parse(span.started_at)), Date.parse(trace.started_at))
  const latestMs = Math.max(
    startMs,
    ...spans.flatMap((span) => [Date.parse(span.started_at), span.ended_at ? Date.parse(span.ended_at) : Number.NEGATIVE_INFINITY]),
  )
  const durationMs = Math.max(1_000, latestMs - startMs)
  const contentViewport = Math.max(320, viewportWidth - LABEL_WIDTH)
  const fitPixelsPerMs = contentViewport / durationMs
  const basePixelsPerMs = Math.max(0.01, fitPixelsPerMs)
  const pixelsPerMs = basePixelsPerMs * zoom
  const canvasWidth = Math.max(contentViewport, durationMs * pixelsPerMs + 80)
  const rangeDrag = useRangeDrag(viewportRef, startMs, latestMs, pixelsPerMs, onSelectRange ? range => {
    if (pointerAgentRef.current !== null) onSelectRange(range, pointerAgentRef.current)
  } : undefined)
  const visibleRange = selectedRange
  const selectedSpanIds = useMemo(() => new Set(visibleRange
    ? spans.filter(span => intersectsRange(span, visibleRange)).map(span => span.span_id) : []), [spans, visibleRange])
  const connectorSpans = useMemo(() => childConnectorSpans(spans), [spans])
  const childParentIds = useMemo(() => new Set(
    connectorSpans.map((span) => span.parent_span_id!),
  ), [connectorSpans])
  const zoomAtCenter = useCallback((direction: 'in' | 'out') => {
    const viewport = viewportRef.current
    if (!viewport) return
    const nextZoom = direction === 'in'
      ? Math.min(24, zoom * 1.35)
      : Math.max(0.5, zoom / 1.35)
    if (nextZoom === zoom) return
    const nextPixelsPerMs = basePixelsPerMs * nextZoom
    const nextCanvasWidth = Math.max(contentViewport, durationMs * nextPixelsPerMs + 80)
    const nextScrollLeft = centeredZoomScrollLeft({
      scrollLeft: viewport.scrollLeft,
      clientWidth: viewport.clientWidth,
      labelWidth: LABEL_WIDTH,
      oldPixelsPerMs: pixelsPerMs,
      newPixelsPerMs: nextPixelsPerMs,
      durationMs,
      newStageWidth: nextCanvasWidth + LABEL_WIDTH,
    })
    setFollow(false)
    setZoom(nextZoom)
    window.requestAnimationFrame(() => {
      if (viewportRef.current) viewportRef.current.scrollLeft = nextScrollLeft
    })
  }, [basePixelsPerMs, contentViewport, durationMs, pixelsPerMs, zoom])

  const panTimeline = useCallback((direction: 'left' | 'right') => {
    const viewport = viewportRef.current
    if (!viewport) return
    setFollow(false)
    viewport.scrollBy({
      left: (direction === 'left' ? -1 : 1) * Math.max(120, viewport.clientWidth * 0.24),
      behavior: 'instant',
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.matches('input, textarea, select, [contenteditable="true"]') || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.code === 'KeyW') zoomAtCenter('in')
      else if (event.code === 'KeyS') zoomAtCenter('out')
      else if (event.code === 'KeyA') panTimeline('left')
      else if (event.code === 'KeyD') panTimeline('right')
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panTimeline, zoomAtCenter])

  useEffect(() => {
    if (follow && viewportRef.current) viewportRef.current.scrollLeft = viewportRef.current.scrollWidth
  }, [follow, spans.length, latestMs])

  useEffect(() => {
    if (selectedSpanId === null) {
      locatedSelection.current = null
      return
    }
    const selectionKey = `${trace.trace_id}:${selectedSpanId}`
    if (locatedSelection.current === selectionKey) return
    setFollow(false)
    const selected = spans.find((span) => span.span_id === selectedSpanId)
    if (selected && collapsedAgentIds.has(selected.agent_id)) {
      setCollapsedAgentIds((current) => {
        const next = new Set(current)
        next.delete(selected.agent_id)
        return next
      })
      return
    }
    const frame = window.requestAnimationFrame(() => {
      const viewport = viewportRef.current
      const block = viewport?.querySelector<HTMLElement>(`[data-span-id="${selectedSpanId}"]`)
      if (!viewport || !block) return
      locatedSelection.current = selectionKey
      const viewportRect = viewport.getBoundingClientRect()
      const blockRect = block.getBoundingClientRect()
      const left = Math.max(0, viewport.scrollLeft + blockRect.left - viewportRect.left - viewport.clientWidth / 2 + blockRect.width / 2)
      const top = Math.max(0, viewport.scrollTop + blockRect.top - viewportRect.top - viewport.clientHeight / 2 + blockRect.height / 2)
      if (typeof viewport.scrollTo === 'function') viewport.scrollTo({ left, top, behavior: 'smooth' })
      else {
        viewport.scrollLeft = left
        viewport.scrollTop = top
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [collapsedAgentIds, selectedSpanId, spans, trace.trace_id])

  const tickSegments = Math.max(8, Math.min(64, Math.floor((canvasWidth - 80) / 108)))
  const ticks = Array.from({ length: tickSegments + 1 }, (_, index) => ({
    left: (canvasWidth - 80) * index / tickSegments,
    elapsed: durationMs * index / tickSegments,
  }))

  return (
    <section className="timeline-card">
      <div className="timeline-toolbar">
        <div className="legend">
          <span><i className="legend-host" />Host runtime</span>
          <span><i className="legend-llm" />LLM call · depth = tokens</span>
          <span><i className="legend-tool" />Tool execution</span>
        </div>
        <div className="timeline-actions">
          <span className="key-hint"><kbd>W</kbd><kbd>S</kbd> zoom · <kbd>A</kbd><kbd>D</kbd> move</span>
          <button className={follow ? 'active' : ''} onClick={() => setFollow((value) => !value)}>Live follow</button>
          <button onClick={() => zoomAtCenter('out')} aria-label="Zoom out around viewport center">−</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button onClick={() => zoomAtCenter('in')} aria-label="Zoom in around viewport center">+</button>
        </div>
      </div>
      <div
        className="timeline-viewport"
        {...rangeDrag.handlers}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).matches('.lane, .timeline-stage, .timeline-viewport')) onClearRange?.()
        }}
        onPointerDown={(event) => {
          pointerAgentRef.current = agentUnderPointer(event)
          setFollow(false); rangeDrag.handlers.onPointerDown(event)
        }}
        onPointerMove={(event) => {
          rangeDrag.handlers.onPointerMove(event)
          if (!event.buttons) return
          const agentId = agentUnderPointer(event)
          if (agentId !== null) pointerAgentRef.current = agentId
        }}
        onPointerUp={(event) => {
          pointerAgentRef.current = agentUnderPointer(event) ?? pointerAgentRef.current
          rangeDrag.handlers.onPointerUp(event)
        }}
        ref={viewportRef}
        tabIndex={0}
        aria-label="Trace timeline. W and S zoom; A and D move horizontally."
        onScroll={() => {
          const element = viewportRef.current
          if (element && element.scrollWidth - element.scrollLeft - element.clientWidth > 48) setFollow(false)
        }}
      >
        <div className="timeline-stage" style={{ width: canvasWidth + LABEL_WIDTH, height: RULER_HEIGHT + rowsHeight }}>
          <div className="ruler-corner">AGENT / SOURCE</div>
          <div className="time-ruler" style={{ left: LABEL_WIDTH, width: canvasWidth }}>
            {ticks.map((tick) => <div className="tick" key={tick.left} style={{ left: tick.left }}><span>{formatTickLabel(tick.elapsed, durationMs)}</span></div>)}
          </div>
          <ConnectorLayer rowLayouts={rowLayouts} spans={spans} connectors={connectorSpans} startMs={startMs} pixelsPerMs={pixelsPerMs} width={canvasWidth} height={rowsHeight} />
          <div ref={rangeDrag.overlayRef} hidden className="time-range-selection" style={{ height: RULER_HEIGHT + rowsHeight }}>
            <time className="range-start" /><time className="range-end" />
          </div>
          {visibleRange && <div className="time-range-selection" data-testid="time-range-selection" style={{
            left: LABEL_WIDTH + (visibleRange.startMs - startMs) * pixelsPerMs,
            width: Math.max(1, (visibleRange.endMs - visibleRange.startMs) * pixelsPerMs),
            height: RULER_HEIGHT + rowsHeight,
          }}><time className="range-start">{new Date(visibleRange.startMs).toISOString().slice(11, 23)}</time>
            <time className="range-end">{new Date(visibleRange.endMs).toISOString().slice(11, 23)}</time></div>}
          {agents.map((agent, agentIndex) => (
            <AgentRows
              key={agent.agent_id}
              agent={agent}
              layout={rowLayouts[agentIndex]}
              statsSelected={selectedAgentId === agent.agent_id}
              spans={spans.filter((span) => span.agent_id === agent.agent_id)}
              startMs={startMs}
              timelineEndMs={latestMs}
              pixelsPerMs={pixelsPerMs}
              canvasWidth={canvasWidth}
              viewportWidth={contentViewport}
              childParentIds={childParentIds}
              selectedSpanId={selectedSpanId}
              selectedSpanIds={selectedSpanIds}
              onSelectAgent={() => onSelectAgent(agent.agent_id)}
              onSelectSpan={onSelectSpan}
              onToggleCollapsed={() => setCollapsedAgentIds((current) => {
                const next = new Set(current)
                if (next.has(agent.agent_id)) next.delete(agent.agent_id)
                else next.add(agent.agent_id)
                return next
              })}
            />
          ))}
        </div>
      </div>
    </section>
  )
}

function AgentRows({ agent, layout, statsSelected, spans, startMs, timelineEndMs, pixelsPerMs, canvasWidth, viewportWidth, childParentIds, selectedSpanId, selectedSpanIds, onSelectAgent, onSelectSpan, onToggleCollapsed }: {
  agent: AgentSummary
  layout: AgentRowLayout
  statsSelected: boolean
  spans: TraceSpan[]
  startMs: number
  timelineEndMs: number
  pixelsPerMs: number
  canvasWidth: number
  viewportWidth: number
  childParentIds: Set<number>
  selectedSpanId: number | null
  selectedSpanIds: Set<number>
  onSelectAgent: () => void
  onSelectSpan: (span: TraceSpan) => void
  onToggleCollapsed: () => void
}) {
  return (
    <div data-agent-id={agent.agent_id} className={`agent-row ${layout.collapsed ? 'collapsed' : ''} ${statsSelected ? 'stats-selected' : ''}`} style={{ top: RULER_HEIGHT + layout.top, height: layout.height }}>
      <div className="agent-label">
        <span className="agent-index">{String(agent.activation_order).padStart(2, '0')}</span>
        <button className="agent-name-button" onClick={onSelectAgent} aria-label={`Show token statistics for agent ${agent.agent_name}`}>
          <strong>{agent.agent_name}</strong><small>{agent.parent_agent_id ? `child of ${agent.parent_agent_id}` : 'main agent'}</small>
        </button>
        <button
          className="agent-collapse-button"
          onClick={onToggleCollapsed}
          aria-label={`${layout.collapsed ? 'Expand' : 'Collapse'} agent ${agent.agent_name}`}
          title={`${layout.collapsed ? 'Expand' : 'Collapse'} agent lanes`}
        ><Icon name="chevron" /></button>
      </div>
      {!layout.collapsed && (['host', 'llm', 'tool'] as const).map((sender) => (
        <div key={sender} className={`lane lane-${sender}`} style={{ left: LABEL_WIDTH, width: canvasWidth }}>
          <span className="lane-name">{sender}</span>
          {spans.filter((span) => span.sender === sender).map((span) => {
            const hasChild = childParentIds.has(span.span_id)
            const layout = layoutSpan(span, startMs, timelineEndMs, pixelsPerMs, viewportWidth, hasChild)
            const cost = sender === 'llm' ? tokenCost(span) : 0
            return (
              <button
                key={span.span_id}
                data-span-id={span.span_id}
                className={`trace-block ${sender} ${span.tool_error ? 'tool-error' : ''} ${span.running ? 'running' : ''} ${selectedSpanId === span.span_id || selectedSpanIds.has(span.span_id) ? 'selected' : ''}`}
                style={{
                  left: layout.left,
                  width: layout.width,
                  background: sender === 'llm' ? tokenColor(cost) : undefined,
                }}
                onClick={() => onSelectSpan(span)}
                title={`${sender === 'tool' ? `${span.tool_name || 'Tool'} · ` : ''}${sender.toUpperCase()} · ${formatPreciseTime(span.started_at)} · ${formatDuration(span.duration_ms)}`}
              >
                {sender === 'tool' ? <span className="block-title">{span.tool_name || 'Tool'}</span>
                  : <span className="block-duration">{formatDuration(span.duration_ms)}</span>}
                {layout.clipped && <b className="clip-mark">//</b>}
              </button>
            )
          })}
        </div>
      ))}
    </div>
  )
}

function ConnectorLayer({ rowLayouts, spans, connectors, startMs, pixelsPerMs, width, height }: {
  rowLayouts: AgentRowLayout[]
  spans: TraceSpan[]
  connectors: TraceSpan[]
  startMs: number
  pixelsPerMs: number
  width: number
  height: number
}) {
  const layoutByAgent = new Map(rowLayouts.map((layout) => [layout.agentId, layout]))
  return (
    <svg className="connector-layer" style={{ left: LABEL_WIDTH, top: RULER_HEIGHT, width, height }}>
      {connectors.map((span) => {
        const parent = spans.find((candidate) => candidate.span_id === span.parent_span_id)
        const fromLayout = parent ? layoutByAgent.get(parent.agent_id) : undefined
        const toLayout = layoutByAgent.get(span.agent_id)
        if (!fromLayout || !toLayout) return null
        const x = Math.max(4, (Date.parse(span.started_at) - startMs) * pixelsPerMs)
        const fromY = fromLayout.top + (fromLayout.collapsed ? fromLayout.height / 2 : 27 + (parent?.sender === 'tool' ? 104 : parent?.sender === 'llm' ? 52 : 0))
        const toY = toLayout.top + (toLayout.collapsed ? toLayout.height / 2 : 27)
        return <path key={span.span_id} d={`M ${x} ${fromY} h 14 V ${toY} h 9`} />
      })}
    </svg>
  )
}

function AgentStatsPanel({ agent, trace, statistics, live, onToggleLive, onSelectSpan, onClose }: {
  agent: AgentSummary
  trace: TraceDetail
  statistics: AgentStatsSelection | null
  live: boolean
  onToggleLive: () => void
  onSelectSpan: (span: TraceSpan) => void
  onClose: () => void
}) {
  const [panelWidth, setPanelWidth] = useState(() => Math.min(380, window.innerWidth * 0.32))
  const resizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const spanById = useMemo(
    () => new Map(trace.spans.map((span) => [span.span_id, span])),
    [trace.spans],
  )
  const selectPoint = (point: TokenStatPoint) => {
    const span = spanById.get(point.spanId)
    if (span) onSelectSpan(span)
  }
  const data = statistics?.data
  const llmCost = data?.llmCalls.reduce((sum, point) => sum + point.weightedCost, 0) ?? 0
  const subagentCost = data?.subagentCalls.reduce((sum, point) => sum + point.weightedCost, 0) ?? 0
  const clampPanelWidth = (width: number) => Math.max(300, Math.min(window.innerWidth * 0.68, width))
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: panelWidth }
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('resizing-stats-panel')
    event.preventDefault()
  }
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    setPanelWidth(clampPanelWidth(drag.startWidth + drag.startX - event.clientX))
  }
  const stopResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current?.pointerId !== event.pointerId) return
    resizeRef.current = null
    document.body.classList.remove('resizing-stats-panel')
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  return (
    <aside
      className="agent-stats-panel"
      style={{ flexBasis: panelWidth }}
      aria-label={`Token statistics for agent ${agent.agent_name}`}
    >
      <div
        className="stats-panel-resizer"
        role="separator"
        aria-label="Resize token statistics panel"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={startResize}
        onPointerMove={resize}
        onPointerUp={stopResize}
        onPointerCancel={stopResize}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          setPanelWidth((current) => clampPanelWidth(current + (event.key === 'ArrowLeft' ? 48 : -48)))
          event.preventDefault()
        }}
      ><span /></div>
      <header className="drawer-header stats-header">
        <div className="drawer-actions">
          <button className={`icon-button refresh-toggle ${live ? 'active' : ''}`} aria-label="动态刷新" title="动态刷新" aria-pressed={live} onClick={onToggleLive}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1" /></svg>
          </button>
          <button className="icon-button" onClick={onClose} aria-label="Close agent statistics"><Icon name="close" /></button>
        </div>
      </header>
      {statistics?.loading && <div className="stats-loading">Loading token statistics…</div>}
      {statistics?.error && <div className="stats-error">{statistics.error}</div>}
      {data && <>
        <div className="drawer-summary stats-summary">
          <Metric label="Total cost" value={formatCompactNumber(data.totalCost)} />
          <Metric label="LLM calls" value={String(data.llmCalls.length)} />
          <Metric label="Subagent calls" value={String(data.subagentCalls.length)} />
        </div>
        <div className="stats-chart-list">
          <ToolCostChart costs={data.toolCosts ?? []} />
          <TokenLineChart
            title="LLM call token cost"
            subtitle={`${formatCompactNumber(llmCost)} weighted cost`}
            points={data.llmCalls}
            color="#a879ff"
            panelWidth={panelWidth}
            onSelect={selectPoint}
          />
          <TokenLineChart
            title="Subagent call token cost"
            subtitle={`${formatCompactNumber(subagentCost)} including descendants`}
            points={data.subagentCalls}
            color="#35d4c7"
            panelWidth={panelWidth}
            onSelect={selectPoint}
          />
        </div>
      </>}
    </aside>
  )
}

export function toolCostSlices(costs: NonNullable<AgentTokenStatistics['toolCosts']>) {
  const sorted = costs.filter((item) => item.weightedCost > 0).sort((a, b) => a.weightedCost - b.weightedCost || a.name.localeCompare(b.name))
  const total = sorted.reduce((sum, item) => sum + item.weightedCost, 0)
  let other = 0
  let count = 0
  while (count < sorted.length && other + sorted[count].weightedCost < total * 0.1) {
    other += sorted[count++].weightedCost
  }
  return [...sorted.slice(count).reverse().map((item) => ({ name: item.name, value: item.weightedCost })),
    ...(other > 0 ? [{ name: '其他', value: other }] : [])]
}

function ToolCostChart({ costs }: { costs: NonNullable<AgentTokenStatistics['toolCosts']> }) {
  const slices = useMemo(() => toolCostSlices(costs), [costs])
  const option = useMemo<EChartsOption>(() => ({
    tooltip: { trigger: 'item', renderMode: 'richText', formatter: '{b}\n加权开销: {c}\n占比: {d}%' },
    legend: { type: 'scroll', bottom: 0, textStyle: { color: '#a6b8cf' } },
    series: [{ type: 'pie', radius: ['35%', '65%'], center: ['50%', '44%'],
      label: { show: false }, emphasis: { label: { show: true, color: '#cbd8e9' } }, data: slices }],
  }), [slices])
  return <section className="token-chart-card" aria-label="工具开销统计">
    <header><div><strong>工具开销统计</strong><small>工具后下一次思考的加权开销；并行调用平分</small></div></header>
    {slices.length === 0 ? <div className="chart-empty">暂无已归属的工具开销</div> :
      <Suspense fallback={<div className="chart-library-loading">Loading chart…</div>}>
        <ReactECharts option={option} notMerge opts={{ renderer: 'svg' }} style={{ height: 250, width: '100%' }} />
      </Suspense>}
  </section>
}

function TokenLineChart({ title, subtitle, points, color, panelWidth, onSelect }: {
  title: string
  subtitle: string
  points: TokenStatPoint[]
  color: string
  panelWidth: number
  onSelect: (point: TokenStatPoint) => void
}) {
  const previousWidthRef = useRef(panelWidth)
  const [visibleRange, setVisibleRange] = useState({ start: 0, end: 100 })
  const minimumRange = Math.min(100, 100 / Math.max(1, points.length))
  const changeZoom = useCallback((direction: 'in' | 'out') => {
    setVisibleRange((current) => {
      const center = (current.start + current.end) / 2
      const currentSize = current.end - current.start
      const nextSize = direction === 'in'
        ? Math.max(minimumRange, currentSize / 1.35)
        : Math.min(100, currentSize * 1.35)
      let start = Math.max(0, center - nextSize / 2)
      let end = Math.min(100, center + nextSize / 2)
      if (start === 0) end = nextSize
      if (end === 100) start = 100 - nextSize
      return { start, end }
    })
  }, [minimumRange])
  const pan = useCallback((direction: 'left' | 'right') => {
    setVisibleRange((current) => {
      const size = current.end - current.start
      const shift = size * 0.22 * (direction === 'left' ? -1 : 1)
      const start = Math.max(0, Math.min(100 - size, current.start + shift))
      return { start, end: start + size }
    })
  }, [])

  useEffect(() => {
    const previousWidth = previousWidthRef.current
    previousWidthRef.current = panelWidth
    if (panelWidth > previousWidth) {
      setVisibleRange((current) => {
        const size = current.end - current.start
        if (size >= 99.99) return current
        const center = (current.start + current.end) / 2
        const nextSize = Math.min(100, size * panelWidth / previousWidth)
        let start = Math.max(0, center - nextSize / 2)
        let end = Math.min(100, center + nextSize / 2)
        if (start === 0) end = nextSize
        if (end === 100) start = 100 - nextSize
        return { start, end }
      })
    }
  }, [panelWidth])

  const option = useMemo<EChartsOption>(() => ({
    animation: false,
    backgroundColor: 'transparent',
    title: { show: false, text: title },
    grid: { left: 50, right: 18, top: 22, bottom: 36, containLabel: false },
    tooltip: {
      trigger: 'item',
      backgroundColor: 'rgba(7,16,29,.97)',
      borderColor: 'rgba(167,191,222,.25)',
      textStyle: { color: '#aabbd0', fontSize: 11 },
      formatter: (raw: unknown) => {
        const params = raw as { dataIndex: number }
        const point = points[params.dataIndex]
        if (!point) return ''
        return [
          `<strong>#${point.index} · ${escapeHtml(point.label)}</strong>`,
          `Weighted cost&nbsp;&nbsp;<b>${point.weightedCost.toLocaleString()}</b>`,
          `Uncached input&nbsp;&nbsp;<b>${point.uncachedInputTokens.toLocaleString()}</b>`,
          `Cached&nbsp;&nbsp;<b>${point.cachedTokens.toLocaleString()}</b>`,
          `Output&nbsp;&nbsp;<b>${point.outputTokens.toLocaleString()}</b>`,
          ...(point.llmCalls > 1 ? [`LLM calls&nbsp;&nbsp;<b>${point.llmCalls}</b>`] : []),
        ].join('<br/>')
      },
    },
    xAxis: {
      type: 'category',
      data: points.map((point) => String(point.index)),
      boundaryGap: points.length <= 1,
      axisLabel: { color: '#5f738d', fontSize: 9 },
      axisLine: { lineStyle: { color: 'rgba(145,171,205,.18)' } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      axisLabel: { color: '#526780', fontSize: 9, formatter: (value: number) => formatCompactNumber(value) },
      splitLine: { lineStyle: { color: 'rgba(145,171,205,.12)', type: 'dashed' } },
    },
    dataZoom: [{
      type: 'inside',
      start: visibleRange.start,
      end: visibleRange.end,
      minSpan: minimumRange,
      zoomOnMouseWheel: true,
      moveOnMouseWheel: false,
      moveOnMouseMove: true,
    }],
    series: [{
      type: 'line',
      data: points.map((point) => point.weightedCost),
      smooth: false,
      symbol: 'circle',
      symbolSize: 8,
      lineStyle: { color, width: 2 },
      itemStyle: { color, borderColor: '#eef7ff', borderWidth: 1 },
      emphasis: { scale: 1.5 },
    }],
  }), [color, minimumRange, points, title, visibleRange])

  return (
    <section className="token-chart-card">
      <header>
        <div><strong>{title}</strong><small>{subtitle}</small></div>
        <span>{points.length} points</span>
      </header>
      {points.length === 0 ? <div className="chart-empty">No calls recorded</div> : <div
        className="chart-canvas"
        tabIndex={0}
        aria-label={`${title}. W and S zoom; A and D move.`}
        onKeyDown={(event) => {
          if (event.code === 'KeyW') changeZoom('in')
          else if (event.code === 'KeyS') changeZoom('out')
          else if (event.code === 'KeyA') pan('left')
          else if (event.code === 'KeyD') pan('right')
          else return
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <div className="chart-key-hint"><kbd>W</kbd><kbd>S</kbd> zoom · <kbd>A</kbd><kbd>D</kbd> move</div>
        <Suspense fallback={<div className="chart-library-loading">Loading chart…</div>}>
          <ReactECharts
            option={option}
            notMerge
            opts={{ renderer: 'svg' }}
            style={{ height: 220, width: '100%' }}
            onEvents={{
              click: (params: { dataIndex?: number }) => {
                if (typeof params.dataIndex === 'number' && points[params.dataIndex]) onSelect(points[params.dataIndex])
              },
              datazoom: (params: { start?: number; end?: number; batch?: Array<{ start?: number; end?: number }> }) => {
                const zoom = params.batch?.[0] ?? params
                if (typeof zoom.start === 'number' && typeof zoom.end === 'number') {
                  setVisibleRange({ start: zoom.start, end: zoom.end })
                }
              },
            }}
          />
        </Suspense>
      </div>}
    </section>
  )
}

function DetailDrawer({ span, toolSpans, loading, error, onLoadDetails, onClose }: {
  span: TraceSpan
  toolSpans: TraceSpan[]
  loading: boolean
  error: string
  onLoadDetails: () => void
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [height, setHeight] = useState(() => clampDrawerHeight(Math.min(window.innerHeight * 0.46, 480), window.innerHeight))
  const dragRef = useRef<{ pointerId: number; startY: number; startHeight: number } | null>(null)
  const raw = JSON.stringify(span, null, 2)
  const copy = async () => {
    await navigator.clipboard.writeText(raw)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1_200)
  }
  useEffect(() => {
    const onResize = () => setHeight((current) => clampDrawerHeight(current, window.innerHeight))
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      document.body.classList.remove('resizing-drawer')
    }
  }, [])
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: height }
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('resizing-drawer')
    event.preventDefault()
  }
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    setHeight(clampDrawerHeight(drag.startHeight + drag.startY - event.clientY, window.innerHeight))
  }
  const stopResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    dragRef.current = null
    document.body.classList.remove('resizing-drawer')
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  return (
    <aside className="detail-drawer" style={{ height }}>
      <div
        className="drawer-resizer"
        role="separator"
        aria-label="Resize trace details"
        aria-orientation="horizontal"
        tabIndex={0}
        onPointerDown={startResize}
        onPointerMove={resize}
        onPointerUp={stopResize}
        onPointerCancel={stopResize}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
          setHeight((current) => clampDrawerHeight(current + (event.key === 'ArrowUp' ? 32 : -32), window.innerHeight))
          event.preventDefault()
        }}
      ><span /></div>
      <header className="drawer-header">
        <div>
          <span className={`sender-chip ${span.sender}`}>{span.sender}</span>
          <h2>{span.agent_name}</h2>
        </div>
        <div className="drawer-actions">
          <button onClick={() => void copy()}><Icon name="copy" />{copied ? 'Copied' : 'Copy JSON'}</button>
          <button className="icon-button" onClick={onClose} aria-label="Close details"><Icon name="close" /></button>
        </div>
      </header>
      <div className="drawer-summary">
        <Metric label="Duration" value={formatDuration(span.duration_ms)} />
        <Metric label="Started" value={formatPreciseTime(span.started_at)} />
        <Metric label="Status" value={span.running ? 'Running' : 'Complete'} />
        {span.sender === 'llm' && <Metric label="Weighted cost" value={tokenCost(span)?.toLocaleString() ?? '—'} />}
      </div>
      <DisclosureType.Provider value={span.sender}><div className="drawer-grid">
        {span.sender === 'llm' && <>
        <JsonSection title="System prompt" value={span.system_prompt} wide loading={loading} error={error} onOpen={onLoadDetails} />
        <LazyUserInputsSection key={span.ended_at ?? 'running'} traceId={span.trace_id} spanId={span.span_id} />
        <JsonSection title="Output" value={outputText(span.output)} loading={loading} error={error} onOpen={onLoadDetails} />
        <JsonSection title="Tools called" loading={loading} error={error} onOpen={onLoadDetails}><ToolCalls calls={span.tools_called} /></JsonSection>
        <TokenUsageSection usage={span.token_usage ?? {}} loading={loading} error={error} onOpen={onLoadDetails} />
        </>}
        {span.sender === 'host' && <JsonSection title="Agent state" wide loading={loading} error={error} onOpen={onLoadDetails}>
          <HostStateExplorer traceId={span.trace_id} hostId={span.span_id}
            state={span.data && typeof span.data === 'object' && 'state' in span.data ? span.data.state : span.data} />
        </JsonSection>}
        {span.sender === 'tool' && toolInvocationGroup(span, toolSpans).map(item =>
          <ToolInvocation key={item.span_id} timeline={item} selected={item.span_id === span.span_id ? span : undefined}
            selectedLoading={loading} selectedError={error} onLoadSelected={onLoadDetails} />)}
        {span.sender === 'llm' && <JsonSection title="Execution status" value={span.data} loading={loading} error={error} onOpen={onLoadDetails} />}
      </div></DisclosureType.Provider>
    </aside>
  )
}

export function toolInvocationGroup(selected: TraceSpan, spans: TraceSpan[]): TraceSpan[] {
  if (selected.parent_span_id == null) return [selected]
  const group = spans.filter(item => item.sender === 'tool' && item.trace_id === selected.trace_id
    && item.agent_id === selected.agent_id && item.parent_span_id === selected.parent_span_id
    && item.span_id !== selected.span_id)
  return [...group, selected].sort((a, b) => a.started_at.localeCompare(b.started_at) || a.span_id - b.span_id)
}

function ToolInvocation({ timeline, selected, selectedLoading, selectedError, onLoadSelected }: {
  timeline: TraceSpan; selected?: TraceSpan; selectedLoading: boolean; selectedError: string; onLoadSelected: () => void
}) {
  const [requested, setRequested] = useState(false)
  const [detail, setDetail] = useState<TraceSpan | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!requested || selected) return
    let cancelled = false
    setDetail(null)
    setError('')
    void fetchSpan(timeline.trace_id, timeline.span_id).then(value => {
      if (!cancelled) setDetail(value)
    }).catch(reason => { if (!cancelled) setError(String(reason)) })
    return () => { cancelled = true }
  }, [requested, !!selected, timeline.trace_id, timeline.span_id, timeline.ended_at])
  const span = selected ?? detail ?? timeline
  const loading = selected ? selectedLoading : !detail && !error
  const failure = selected ? selectedError : error
  const onOpen = selected ? onLoadSelected : () => setRequested(true)
  return <section className="tool-invocation wide" aria-label={`Tool invocation ${timeline.span_id}`}>
    <h3>{span.tool_name ?? 'Tool'}</h3>
    <div className="tool-invocation-fields">
      <JsonSection title="Tool arguments" loading={loading} error={failure} onOpen={onOpen}><ToolCalls calls={span.tools_called} tools={span.tools} showTypes showName={false} /></JsonSection>
      <JsonSection title="Tool result" loading={loading} error={failure} onOpen={onOpen}><ToolResults results={span.tool_call_results} /></JsonSection>
      <JsonSection title="Execution status" value={{ status: span.running ? 'running' : span.tool_error ? 'error' : 'complete', ...((span.data && typeof span.data === 'object') ? span.data : {}) }} loading={loading} error={failure} onOpen={onOpen} />
    </div>
  </section>
}

export function UserInputsSection({ inputs, defaultOpen = false }: { inputs: unknown[]; defaultOpen?: boolean }) {
  const visibleInputs = inputs.filter(isVisibleInput)
  return (
    <details className="user-inputs-section wide" open={defaultOpen}>
      <summary>User inputs <span>{visibleInputs.length}</span></summary>
      <div className="user-input-list input-chat">
        {visibleInputs.length === 0 && <div className="detail-empty">No user inputs</div>}
        {visibleInputs.map((input, index) => (
          <InputMessage input={input} key={index} />
        ))}
      </div>
    </details>
  )
}

const DisclosureType = createContext('host')

function useRememberedDisclosure(field: string, onOpen: () => void): [boolean, (value: boolean) => void] {
  const sender = useContext(DisclosureType)
  const key = `ntrace:details:${sender}:${field}`
  const [open, updateOpen] = useState(() => {
    try { return sessionStorage.getItem(key) === 'true' } catch { return false }
  })
  const callback = useRef(onOpen)
  callback.current = onOpen
  useEffect(() => { if (open) callback.current() }, [open])
  const setOpen = (value: boolean) => {
    updateOpen(value)
    try { sessionStorage.setItem(key, String(value)) } catch { /* Storage may be disabled. */ }
  }
  return [open, setOpen]
}

export function LazyUserInputsSection({ traceId, spanId }: { traceId: number; spanId: number }) {
  const [inputs, setInputs] = useState<unknown[]>([])
  const visibleInputs = useMemo(() => inputs.filter(isVisibleInput), [inputs])
  const [total, setTotal] = useState<number | null>(null)
  const [hasMore, setHasMore] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const loadingRef = useRef(false)

  const loadMore = useCallback(async () => {
    if (loadingRef.current || !hasMore) return
    loadingRef.current = true
    setLoading(true)
    setError('')
    try {
      const page = await fetchUserInputs(traceId, spanId, inputs.length, 10)
      setInputs((current) => [...current, ...page.items])
      setTotal(page.total)
      setHasMore(page.has_more)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      loadingRef.current = false
      setLoading(false)
    }
  }, [hasMore, inputs.length, spanId, traceId])
  const [open, setOpen] = useRememberedDisclosure('User inputs', () => {
    if (total === null) void loadMore()
  })
  useEffect(() => {
    // Keep offsets based on raw items; an invisible page must not block pagination.
    if (open && total !== null && !visibleInputs.length && hasMore && !loading && !error) void loadMore()
  }, [open, total, visibleInputs.length, hasMore, loading, error, loadMore])

  return (
    <details
      className="user-inputs-section wide"
      open={open}
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open
        setOpen(nextOpen)
      }}
    >
      <summary>User inputs {total !== null && <span>{visibleInputs.length}{hasMore ? '+' : ''}</span>}</summary>
      {open && <div
        className="user-input-list input-chat lazy"
        onScroll={(event) => {
          const element = event.currentTarget
          if (element.scrollHeight - element.scrollTop - element.clientHeight <= 40) void loadMore()
        }}
      >
        {!loading && !error && !hasMore && visibleInputs.length === 0 && <div className="detail-empty">No user inputs</div>}
        {visibleInputs.map((input, index) => (
          <InputMessage input={input} key={index} />
        ))}
        {loading && <div className="section-loading">Loading inputs…</div>}
        {error && <button className="section-retry" onClick={() => void loadMore()}>{error} · Retry</button>}
        {!loading && !error && hasMore && <button className="section-retry" onClick={() => void loadMore()}>Load more inputs</button>}
        {!loading && !error && visibleInputs.length > 0 && !hasMore && <div className="detail-empty">All inputs loaded</div>}
      </div>}
    </details>
  )
}

function isVisibleInput(input: unknown): boolean {
  const item = inputRecord(input)
  return item?.type !== 'reasoning' || decodeEscapedText(reasoningText(item.summary)).trim().length > 0
}

function InputMessage({ input }: { input: unknown }) {
  const item = inputRecord(input)
  const role = item?.role ?? item?.type
  const model = ['function_call', 'reasoning', 'ai', 'assistant'].includes(String(item?.type))
    || role === 'ai' || role === 'assistant'
  const source = inputRecord(item?.source)
  const name = model ? 'model' : role === 'tool' || role === 'function_call_output'
    ? (typeof item?.name === 'string' && item.name ? item.name : 'tool')
    : role === 'system' || role === 'developer'
      ? (typeof source?.id === 'string' && source.id ? source.id : 'system') : 'human'
  const avatar = role === 'system' || role === 'developer'
    ? (typeof source?.avatar === 'string' && source.avatar ? source.avatar : name.slice(0, 1).toUpperCase())
    : model ? 'M' : name.slice(0, 1).toUpperCase()
  return <article className={`input-message ${model ? 'from-model' : 'from-context'}`} aria-label={`${inputLabel(input)} from ${name}`}>
    <div className="user-input-item input-bubble">
      <header><b>{inputLabel(input)}</b></header>
      <InputContent input={input} />
    </div>
    <footer className="input-identity"><span className="input-avatar" aria-hidden="true">{avatar}</span><span>{name}</span></footer>
  </article>
}

function InputContent({ input }: { input: unknown }) {
  const item = inputRecord(input)
  if (item?.type === 'function_call') {
    return <div className="function-call-input">
      <div><span>Name</span><strong>{formatValue(item.name)}</strong></div>
      <div><span>Arguments</span><pre>{decodeEscapedText(formatValue(item.arguments))}</pre></div>
    </div>
  }
  if (item?.type === 'reasoning') {
    return <pre>{decodeEscapedText(reasoningText(item.summary))}</pre>
  }
  const content = item?.type === 'message' ? item.content : input
  return <pre>{decodeEscapedText(messageContentText(content))}</pre>
}

function messageContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(messageContentText).join('\n')
  const block = inputRecord(content)
  return typeof block?.text === 'string' ? block.text : formatValue(content)
}

function inputRecord(input: unknown): Record<string, unknown> | null {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null
}

function inputLabel(input: unknown): string {
  const item = inputRecord(input)
  const type = typeof item?.type === 'string' ? item.type : 'message'
  const role = type === 'message' && typeof item?.role === 'string' ? ` · ${item.role}` : ''
  return `${type}${role}`
}

function reasoningText(summary: unknown): string {
  if (typeof summary === 'string') return summary
  if (Array.isArray(summary)) {
    return summary.map(reasoningText).filter(Boolean).join('\n')
  }
  const record = inputRecord(summary)
  return typeof record?.text === 'string' ? record.text : ''
}

function TokenUsageSection({ usage, loading, error, onOpen }: {
  usage: Record<string, unknown>
  loading: boolean
  error: string
  onOpen: () => void
}) {
  const [open, setOpen] = useRememberedDisclosure('Token usage', onOpen)
  const cost = tokenCostBreakdown(usage)
  return (
    <details
      className="token-usage-section wide"
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open)
      }}
    >
      <summary>Token usage</summary>
      {open && <SectionContent loading={loading} error={error}>
        <div className="token-focus-grid">
          <TokenMetric label="Uncached input tokens" value={cost.uncachedInputTokens} tone="input" />
          <TokenMetric label="Output tokens" value={cost.outputTokens} tone="output" />
          <TokenMetric label="Cached tokens" value={cost.cachedTokens} tone="cached" />
          <TokenMetric label="Weighted cost" value={cost.weightedCost} tone="cost" />
        </div>
        <div className="token-formula">output × 100 + cached + uncached input × 50</div>
        <pre>{formatValue(usage)}</pre>
      </SectionContent>}
    </details>
  )
}

function TokenMetric({ label, value, tone }: { label: string; value: number; tone: string }) {
  return <div className={`token-metric ${tone}`}><span>{label}</span><strong>{value.toLocaleString()}</strong></div>
}

export function outputText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(outputText).filter(Boolean).join('\n')
  if (!value || typeof value !== 'object') return ''
  const item = value as Record<string, unknown>
  // Ignore reasoning, function calls, images and provider metadata.
  if (typeof item.type === 'string' && !['text', 'output_text', 'message', 'ai', 'AIMessage', 'AIMessageChunk'].includes(item.type)) return ''
  if (typeof item.text === 'string') return item.text
  if ('content' in item) return outputText(item.content)
  if ('output' in item) return outputText(item.output)
  if ('message' in item) return outputText(item.message)
  return ''
}

function JsonSection({ title, value, children, wide = false, loading, error, onOpen }: {
  title: string
  value?: unknown
  children?: ReactNode
  wide?: boolean
  loading: boolean
  error: string
  onOpen: () => void
}) {
  const [open, setOpen] = useRememberedDisclosure(title, onOpen)
  return <details
    className={wide ? 'wide' : ''}
    open={open}
    onToggle={(event) => {
      setOpen(event.currentTarget.open)
    }}
  >
    <summary>{title}</summary>
    {open && <SectionContent loading={loading} error={error}>{children ?? <pre>{formatValue(value)}</pre>}</SectionContent>}
  </details>
}

function SectionContent({ loading, error, children }: {
  loading: boolean
  error: string
  children: ReactNode
}) {
  if (loading) return <div className="section-loading">Loading span details…</div>
  if (error) return <div className="section-error">{error}</div>
  return <>{children}</>
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="metric"><span>{label}</span><strong>{value}</strong></div>
}

function Status({ status, compact = false }: { status: string; compact?: boolean }) {
  return <span className={`status ${status} ${compact ? 'compact' : ''}`}><i />{compact ? status : status === 'running' ? 'Live recording' : 'Completed'}</span>
}

function EmptyState() {
  return <div className="empty-state"><div className="empty-pulse"><Icon name="activity" /></div><h2>Select a trace</h2><p>Choose a trace from the history list to load its lightweight timeline.</p><code>Details and token costs load on demand</code></div>
}

function mergeLiveEvent(detail: TraceDetail, event: TraceEvent): TraceDetail {
  const events = upsertEvent(detail.events, event)
  const agents = detail.agents.some((agent) => agent.agent_id === event.agent_id)
    ? detail.agents
    : [...detail.agents, {
      agent_id: event.agent_id,
      parent_agent_id: event.parent_agent_id,
      agent_name: event.agent_name,
      activation_order: event.activation_order,
      first_seen_at: event.timestamp,
    }]
  return {
    ...detail,
    events,
    agents,
    spans: upsertTimelineSpan(detail.spans, event),
    updated_at: event.timestamp,
    status: detail.status,
  }
}

function updateTraceList(current: TraceListItem[], event: TraceEvent): TraceListItem[] {
  const existing = current.find((trace) => trace.trace_id === event.trace_id)
  return [{
    trace_id: event.trace_id,
    display_name: existing?.display_name ?? null,
    favorite: false,
  }, ...current.filter((trace) => trace.trace_id !== event.trace_id)]
}

function traceDisplayName(trace: Pick<TraceListItem, 'trace_id' | 'display_name'>): string {
  return trace.display_name || `#${shortId(trace.trace_id)}`
}

function traceHeading(trace: Pick<TraceListItem, 'trace_id' | 'display_name'>): string {
  return trace.display_name || `Trace ${shortId(trace.trace_id)}`
}

function shortId(value: number): string {
  const text = String(value)
  return text.length > 8 ? text.slice(-8) : text
}

function formatPreciseTime(value: string): string {
  const date = new Date(value)
  const time = date.toLocaleTimeString(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
  return `${time}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

function formatCompactNumber(value: number): string {
  return new Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  })[character]!)
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}
