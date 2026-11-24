import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import App, { UserInputsSection, LazyUserInputsSection, Timeline, outputText, toolCostSlices, toolInvocationGroup } from './App'
import type { TraceDetail, TraceEvent, TraceSpan, TraceSummary } from './types'

vi.mock('./api', () => ({
  deleteTrace: vi.fn(),
  fetchAgentTokenStatistics: vi.fn(),
  fetchSpan: vi.fn(),
  fetchTrace: vi.fn(),
  fetchTraces: vi.fn(),
  fetchUserInputs: vi.fn(),
  openTraceStream: vi.fn(() => () => undefined),
  updateTraceMetadata: vi.fn(),
}))

vi.mock('./TokenChartRenderer', () => ({
  default: ({ option, onEvents }: {
    option: { title?: { text?: string }; series?: Array<{ data?: number[] }>; dataZoom?: Array<{ start?: number; end?: number }> }
    onEvents?: { click?: (params: { dataIndex: number }) => void }
  }) => <div
    data-testid={`echart-${option.title?.text ?? 'chart'}`}
    data-range={`${option.dataZoom?.[0]?.start ?? 0}:${option.dataZoom?.[0]?.end ?? 100}`}
  >
    {(option.series?.[0]?.data ?? []).map((_value, index) => <button
      key={index}
      aria-label={`${option.title?.text} point ${index + 1}`}
      onClick={() => onEvents?.click?.({ dataIndex: index })}
    />)}
  </div>,
}))

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock)

it('groups only the smallest categories whose combined share stays below ten percent', () => {
  const costs = [80, 11, 5, 4].map((weightedCost, index) => ({ name: `tool${index}`, weightedCost, toolCalls: 1 }))
  expect(toolCostSlices(costs)).toEqual([
    { name: 'tool0', value: 80 }, { name: 'tool1', value: 11 }, { name: '其他', value: 9 },
  ])
  expect(toolCostSlices([{ name: 'a', weightedCost: 90, toolCalls: 1 },
    { name: 'b', weightedCost: 10, toolCalls: 1 }])).toHaveLength(2)
  expect(toolCostSlices([])).toEqual([])
})

it('extracts only output text from message and Responses content blocks', () => {
  expect(outputText({ content: [
    { type: 'text', text: 'Hello' }, { type: 'output_text', text: 'world', annotations: ['hidden'] },
    { type: 'reasoning', text: 'private' }, { type: 'function_call', name: 'tool', arguments: '{}' },
    { type: 'image_url', image_url: 'hidden' },
  ], usage_metadata: { tokens: 100 } })).toBe('Hello\nworld')
  expect(outputText({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'answer' }] }] })).toBe('answer')
  expect(outputText('plain\ntext')).toBe('plain\ntext')
  expect(outputText({ metadata: 'hidden' })).toBe('')
  expect(outputText(null)).toBe('')
})

it('locates a selection once, allowing manual scrolling across live updates', async () => {
  const span = timelineSpan({ spanId: 1, agentId: 1, parentAgentId: null, parentSpanId: null,
    agentName: 'main', activationOrder: 1, second: 0 })
  const trace: TraceDetail = { trace_id: 1, started_at: span.started_at, updated_at: span.started_at,
    status: 'running', agent_count: 1, span_count: 1, events: [], spans: [span], agents: [{
      agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: span.started_at,
    }] }
  const props = { trace, selectedAgentId: null, selectedSpanId: null as number | null,
    onSelectAgent: vi.fn(), onSelectSpan: vi.fn() }
  const { container, rerender } = render(<Timeline {...props} />)
  const viewport = container.querySelector('.timeline-viewport') as HTMLElement
  const scrollTo = vi.fn()
  viewport.scrollTo = scrollTo
  rerender(<Timeline {...props} selectedSpanId={1} />)
  await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1))
  viewport.scrollLeft = 123
  rerender(<Timeline {...props} selectedSpanId={1} trace={{ ...trace, spans: [{ ...span }] }} />)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(scrollTo).toHaveBeenCalledTimes(1)
  expect(viewport.scrollLeft).toBe(123)
  rerender(<Timeline {...props} />)
  rerender(<Timeline {...props} selectedSpanId={1} />)
  await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(2))
})

it('preserves selected timestamps and span highlights when zooming', () => {
  const span = timelineSpan({ spanId: 1, agentId: 1, parentAgentId: null, parentSpanId: null,
    agentName: 'main', activationOrder: 1, second: 0 })
  const trace: TraceDetail = { trace_id: 1, started_at: span.started_at, updated_at: span.started_at,
    status: 'running', agent_count: 1, span_count: 1, events: [], spans: [span], agents: [{
      agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: span.started_at,
    }] }
  const range = { startMs: Date.parse(span.started_at), endMs: Date.parse(span.started_at) + 250 }
  const onSelectRange = vi.fn()
  const { container } = render(<Timeline trace={trace} selectedAgentId={null} selectedSpanId={null}
    selectedRange={range} onSelectRange={onSelectRange} onSelectAgent={vi.fn()} onSelectSpan={vi.fn()} />)
  const overlay = screen.getByTestId('time-range-selection')
  const timestamps = overlay.textContent
  const width = parseFloat(overlay.style.width)
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in around viewport center' }))
  expect(parseFloat(overlay.style.width)).toBeGreaterThan(width)
  expect(overlay.textContent).toBe(timestamps)
  expect(container.querySelector('[data-span-id="1"]')).toHaveClass('selected')
  expect(onSelectRange).not.toHaveBeenCalled()
  const viewport = container.querySelector('.timeline-viewport') as HTMLElement
  viewport.scrollBy = vi.fn()
  fireEvent.keyDown(viewport, { code: 'KeyD' })
  fireEvent.keyDown(viewport, { code: 'KeyD', repeat: true })
  expect(viewport.scrollBy).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: 'instant' }))
})

it('opens range charts on release, but agent names always request full statistics', async () => {
  const originalPointerEvent = window.PointerEvent
  window.PointerEvent = MouseEvent as typeof PointerEvent
  const span = timelineSpan({ spanId: 1, agentId: 1, parentAgentId: null, parentSpanId: null,
    agentName: 'main', activationOrder: 1, second: 0 })
  const trace: TraceDetail = { trace_id: 1, started_at: span.started_at, updated_at: span.started_at,
    status: 'completed', agent_count: 1, span_count: 1, events: [], spans: [span], agents: [{
      agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: span.started_at,
    }] }
  vi.mocked(api.fetchTraces).mockResolvedValue([trace])
  trace.agents.push({ agent_id: 2, parent_agent_id: 1, agent_name: 'collector', activation_order: 2, first_seen_at: span.started_at })
  vi.mocked(api.fetchTrace).mockResolvedValue(trace)
  vi.mocked(api.fetchAgentTokenStatistics).mockResolvedValue({ agentId: 1, totalCost: 0, llmCalls: [], subagentCalls: [] })
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({
    durationMs: 100, spanCount: 1, llmCalls: 0, tools: [], weightedCost: 0,
    uncachedInputTokens: 0, cachedTokens: 0, outputTokens: 0,
  }) } as Response)
  try {
    const { container } = render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    await screen.findByRole('heading', { name: 'Trace 1' })
    const viewport = container.querySelector('.timeline-viewport') as HTMLElement
    viewport.setPointerCapture = vi.fn()
    viewport.hasPointerCapture = vi.fn(() => false)
    fireEvent.pointerDown(container.querySelector('[data-agent-id="2"] .lane')!, { button: 0, clientX: 220 })
    fireEvent.pointerMove(viewport, { clientX: 400, buttons: 1 })
    expect(api.fetchAgentTokenStatistics).not.toHaveBeenCalled()
    fireEvent.pointerUp(viewport, { clientX: 400 })
    expect(screen.getByLabelText('Token statistics for agent collector')).toBeInTheDocument()
    await waitFor(() => expect(api.fetchAgentTokenStatistics).toHaveBeenCalledWith(1, 2,
      expect.objectContaining({ startMs: expect.any(Number), endMs: expect.any(Number) })))
    fireEvent.pointerMove(container.querySelector('[data-agent-id="1"] .lane')!, { clientX: 400, buttons: 0 })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(api.fetchAgentTokenStatistics).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Token statistics for agent collector')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show token statistics for agent main' }))
    await waitFor(() => expect(api.fetchAgentTokenStatistics).toHaveBeenLastCalledWith(1, 1, null))
    expect(screen.getByLabelText('Token statistics for agent main')).toBeInTheDocument()
    expect(screen.getByLabelText('Selected time range statistics')).toBeInTheDocument()
  } finally {
    cleanup(); fetchMock.mockRestore(); window.PointerEvent = originalPointerEvent
  }
})

function timelineSpan({
  spanId, agentId, parentAgentId, parentSpanId, agentName, activationOrder, second,
}: {
  spanId: number
  agentId: number
  parentAgentId: number | null
  parentSpanId: number | null
  agentName: string
  activationOrder: number
  second: number
}): TraceSpan {
  const timestamp = `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
  const start: TraceEvent = {
    schema_version: 1,
    trace_id: 1,
    span_id: spanId,
    parent_span_id: parentSpanId,
    agent_id: agentId,
    parent_agent_id: parentAgentId,
    agent_name: agentName,
    activation_order: activationOrder,
    sender: 'host',
    type: 'start',
    timestamp,
    system_prompt: null,
    user_inputs: [],
    output: null,
    tools: [],
    tools_called: [],
    tool_call_results: [],
    token_usage: {},
    data: {},
  }
  return {
    ...start,
    type: 'span',
    started_at: timestamp,
    ended_at: timestamp,
    duration_ms: 0,
    running: false,
    start_event: start,
    end_event: null,
  }
}

function llmTimelineSpan(base: TraceSpan, tokenUsage: Record<string, unknown>): TraceSpan {
  return {
    ...base,
    sender: 'llm',
    token_usage: tokenUsage,
    start_event: base.start_event ? { ...base.start_event, sender: 'llm', token_usage: tokenUsage } : null,
  }
}

afterEach(() => {
  sessionStorage.clear()
  cleanup()
  vi.clearAllMocks()
})

describe('trace input details', () => {
  it('reloads an open empty input list when the selected LLM span ends', async () => {
    const base = timelineSpan({ spanId: 2, agentId: 1, parentAgentId: null, parentSpanId: null,
      agentName: 'main', activationOrder: 1, second: 0 })
    const start: TraceSpan = { ...base, sender: 'llm', ended_at: null, duration_ms: null, running: true }
    const endEvent: TraceEvent = { ...base.start_event!, sender: 'llm', type: 'end',
      timestamp: '2026-01-01T00:00:01.000Z' }
    const ended: TraceSpan = { ...start, ended_at: endEvent.timestamp, running: false, duration_ms: 1000 }
    const trace: TraceDetail = { trace_id: 1, started_at: start.started_at, updated_at: start.started_at,
      status: 'running', agent_count: 1, span_count: 1, events: [], spans: [start], agents: [{
        agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: start.started_at,
      }] }
    vi.mocked(api.fetchTraces).mockResolvedValue([trace])
    vi.mocked(api.fetchTrace).mockResolvedValue(trace)
    vi.mocked(api.fetchSpan).mockResolvedValueOnce(start).mockResolvedValueOnce(ended)
    vi.mocked(api.fetchUserInputs)
      .mockResolvedValueOnce({ items: [], offset: 0, limit: 10, total: 0, has_more: false })
      .mockResolvedValueOnce({ items: [{ type: 'message', role: 'ai', content: 'Latest answer' }],
        offset: 0, limit: 10, total: 1, has_more: false })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    fireEvent.click(await screen.findByTitle(/LLM/))
    fireEvent.click(await screen.findByText('User inputs'))
    expect(await screen.findByText('No user inputs')).toBeInTheDocument()
    act(() => { vi.mocked(api.openTraceStream).mock.calls.at(-1)![0](endEvent) })
    expect(await screen.findByText('Latest answer')).toBeInTheDocument()
    expect(api.fetchUserInputs).toHaveBeenCalledTimes(2)
    expect(api.fetchUserInputs).toHaveBeenLastCalledWith(1, 2, 0, 10)
  })

  it('continues past invisible pages using raw offsets and stops on visible content', async () => {
    vi.mocked(api.fetchUserInputs)
      .mockResolvedValueOnce({ items: Array.from({ length: 10 }, () => ({ type: 'reasoning', summary: [] })),
        offset: 0, limit: 10, total: 12, has_more: true })
      .mockResolvedValueOnce({ items: [{ type: 'reasoning', summary: [{ text: 'Visible thought' }] },
        { type: 'reasoning', summary: [{ text: '   ' }] }], offset: 10, limit: 10, total: 12, has_more: false })
    const { container } = render(<LazyUserInputsSection traceId={1} spanId={2} />)
    expect(api.fetchUserInputs).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('User inputs'))
    expect(await screen.findByText('Visible thought')).toBeInTheDocument()
    expect(api.fetchUserInputs).toHaveBeenNthCalledWith(1, 1, 2, 0, 10)
    expect(api.fetchUserInputs).toHaveBeenNthCalledWith(2, 1, 2, 10, 10)
    expect(api.fetchUserInputs).toHaveBeenCalledTimes(2)
    expect(container.querySelectorAll('.input-message')).toHaveLength(1)
  })

  it('shows an empty state after a page of only invisible reasoning', async () => {
    vi.mocked(api.fetchUserInputs).mockResolvedValueOnce({
      items: [{ type: 'reasoning', summary: null }], offset: 0, limit: 10, total: 1, has_more: false,
    })
    const { container } = render(<LazyUserInputsSection traceId={1} spanId={2} />)
    fireEvent.click(screen.getByText('User inputs'))
    expect(await screen.findByText('No user inputs')).toBeInTheDocument()
    expect(container.querySelector('.input-message')).not.toBeInTheDocument()
    expect(api.fetchUserInputs).toHaveBeenCalledTimes(1)
  })

  it('omits reasoning bubbles without visible summary text', () => {
    const { container } = render(<UserInputsSection defaultOpen inputs={[
      ...[undefined, null, [], '', ' \n\t ', [{ text: '' }], [{ text: ' \\n\\t' }], [{}]].map(summary =>
        ({ type: 'reasoning', summary, encrypted_content: 'opaque' })),
      { type: 'reasoning', summary: [{ text: '' }, { text: 'Visible reasoning' }] },
      { type: 'message', role: 'human', content: 'hello' },
    ]} />)
    expect(container.querySelectorAll('.input-message')).toHaveLength(2)
    expect(screen.getAllByRole('article', { name: 'reasoning from model' })).toHaveLength(1)
    expect(screen.getByText('Visible reasoning')).toBeInTheDocument()
  })

  it('uses chat identities and sides for human, tool, model and middleware messages', () => {
    render(<UserInputsSection defaultOpen inputs={[
      { type: 'message', role: 'human', content: 'hello' },
      { type: 'message', role: 'tool', name: 'search', content: 'result' },
      { type: 'message', role: 'system', source: { id: 'PageInputMiddleware', avatar: 'P' }, content: 'context' },
      { type: 'reasoning', summary: [{ text: 'thinking' }] },
      { type: 'function_call', name: 'search', arguments: { query: 'shop' } },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { type: 'message', role: 'system', content: 'legacy context' },
    ]} />)
    expect(screen.getByText('answer', { selector: 'pre' })).toBeInTheDocument()
    for (const [label, avatar] of [
      ['message · human from human', 'H'], ['message · tool from search', 'S'],
      ['message · system from PageInputMiddleware', 'P'], ['message · system from system', 'S'],
    ]) {
      const row = screen.getByRole('article', { name: label })
      expect(row).toHaveClass('from-context')
      expect(row.querySelector('.input-avatar')).toHaveTextContent(avatar)
      expect(row.lastElementChild).toHaveClass('input-identity')
    }
    for (const label of ['reasoning from model', 'function_call from model', 'message · assistant from model']) {
      const row = screen.getByRole('article', { name: label })
      expect(row).toHaveClass('from-model')
      expect(row.querySelector('.input-avatar')).toHaveTextContent('M')
    }
  })

  it('shows only duration or tool name on spans without ordinal labels', () => {
    const base = timelineSpan({ spanId: 42, agentId: 1, parentAgentId: null, parentSpanId: null,
      agentName: 'main', activationOrder: 1, second: 0 })
    const spans = [base, { ...base, span_id: 43, sender: 'llm' as const },
      { ...base, span_id: 44, sender: 'tool' as const, tool_name: 'search' }]
    const trace: TraceDetail = { trace_id: 1, started_at: base.started_at, updated_at: base.started_at,
      status: 'completed', agent_count: 1, span_count: 3, events: [], spans, agents: [{
        agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: base.started_at,
      }] }
    const { container } = render(<Timeline trace={trace} selectedAgentId={null} selectedSpanId={null}
      onSelectAgent={vi.fn()} onSelectSpan={vi.fn()} />)
    const blocks = container.querySelectorAll('.trace-block')
    expect(blocks).toHaveLength(3)
    for (const block of blocks) {
      expect(block.textContent).not.toContain('#')
      expect(block.getAttribute('title')).not.toContain('#')
    }
    expect(container.querySelector('[data-span-id="44"]')).toHaveTextContent(/^search$/)
    expect(container.querySelector('[data-span-id="43"] .block-duration')).toBeInTheDocument()
    expect(container.querySelector('[data-span-id="42"] .block-duration')).toBeInTheDocument()
  })

  it('labels and formats message, reasoning, and function call inputs', () => {
    render(<UserInputsSection defaultOpen inputs={[
      { type: 'message', role: 'human', content: 'hello\nworld' },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect the page' }] },
      { type: 'function_call', name: 'search', arguments: { query: 'shop' } },
    ]} />)

    expect(screen.getByText('message · human')).toBeInTheDocument()
    expect(screen.getByText(/hello\s+world/)).toBeInTheDocument()
    expect(screen.getByText('reasoning')).toBeInTheDocument()
    expect(screen.getByText('Inspect the page')).toBeInTheDocument()
    expect(screen.getByText('function_call')).toBeInTheDocument()
    expect(screen.getByText('search')).toBeInTheDocument()
    expect(screen.getByText(/"query": "shop"/)).toBeInTheDocument()
  })

  it('lists each tool invocation in the round and lazily loads sibling arguments and results', async () => {
    const base = { ...timelineSpan({ spanId: 2, agentId: 1, parentAgentId: null, parentSpanId: 50,
      agentName: 'main', activationOrder: 1, second: 0 }), sender: 'tool' as const, tool_name: 'search' }
    const sibling = { ...base, span_id: 3, tool_name: 'read' }
    const unrelated = { ...base, span_id: 4, parent_span_id: 60 }
    const detail: TraceDetail = { trace_id: 1, started_at: base.started_at, updated_at: base.started_at,
      status: 'running', agent_count: 1, span_count: 3, events: [], spans: [sibling, unrelated, base],
      agents: [{ agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: base.started_at }] }
    expect(toolInvocationGroup(base, detail.spans).map(item => item.span_id)).toEqual([2, 3])
    expect(toolInvocationGroup({ ...base, parent_span_id: null }, detail.spans)).toHaveLength(1)
    vi.mocked(api.fetchTraces).mockResolvedValue([{ trace_id: 1 }])
    vi.mocked(api.fetchTrace).mockResolvedValue(detail)
    vi.mocked(api.fetchSpan).mockImplementation(async (_trace, id) => ({ ...base, span_id: id,
      tools_called: [{ name: id === 3 ? 'read' : 'search', args: { path: `file-${id}` }, id: 'hidden' }],
      tool_call_results: [{ content: `result-${id}`, tool_call_id: 'hidden' }] }))
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    fireEvent.click((await screen.findAllByTitle(/TOOL/))[0])
    await waitFor(() => expect(screen.getAllByText('Tool arguments')).toHaveLength(2))
    expect(screen.getAllByText('Tool result')).toHaveLength(2)
    expect(screen.getAllByText('Execution status')).toHaveLength(2)
    const selectedId = vi.mocked(api.fetchSpan).mock.calls[0][1]
    const otherId = selectedId === 2 ? 3 : 2
    expect(api.fetchSpan).not.toHaveBeenCalledWith(1, otherId)
    const section = screen.getByRole('region', { name: `Tool invocation ${otherId}` })
    fireEvent.click(Array.from(section.querySelectorAll('summary')).find(item => item.textContent === 'Tool arguments')!)
    await waitFor(() => expect(api.fetchSpan).toHaveBeenCalledWith(1, otherId))
    expect(await screen.findByText(`path: 未知 = [file-${otherId}]`)).toBeInTheDocument()
    fireEvent.click(Array.from(section.querySelectorAll('summary')).find(item => item.textContent === 'Tool result')!)
    expect(await screen.findByText(`result-${otherId}`)).toBeInTheDocument()
    expect(api.fetchSpan).not.toHaveBeenCalledWith(1, 4)
  })

  it.each(['host', 'tool'] as const)('shows only relevant %s details and all three lanes', async (sender) => {
    const span = { ...timelineSpan({ spanId: 2, agentId: 1, parentAgentId: null, parentSpanId: null,
      agentName: 'main', activationOrder: 1, second: 0 }), sender, tool_name: 'search', tool_error: sender === 'tool' }
    const detail: TraceDetail = {
      trace_id: 1, started_at: span.started_at, updated_at: span.started_at, status: 'running',
      agent_count: 1, span_count: 2, events: [], spans: [span, { ...span, span_id: 3 }],
      agents: [{ agent_id: 1, parent_agent_id: null, agent_name: 'main', activation_order: 1, first_seen_at: span.started_at }],
    }
    vi.mocked(api.fetchTraces).mockResolvedValue([{ trace_id: 1 }])
    vi.mocked(api.fetchTrace).mockResolvedValue(detail)
    vi.mocked(api.fetchSpan).mockImplementation(async (_trace, id) => ({ ...span, span_id: id }))
    const { container } = render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    fireEvent.click((await screen.findAllByTitle(new RegExp(sender.toUpperCase())))[0])
    expect(container.querySelectorAll('.lane')).toHaveLength(3)
    expect(screen.queryByText('System prompt')).not.toBeInTheDocument()
    expect(screen.queryByText(/^User inputs/)).not.toBeInTheDocument()
    if (sender === 'host') {
      expect(screen.getByText('Agent state')).toBeInTheDocument()
      expect(screen.queryByText('Tool arguments')).not.toBeInTheDocument()
    } else {
      expect(screen.getByText('Tool arguments')).toBeInTheDocument()
      expect(screen.getByText('Tool result')).toBeInTheDocument()
      expect(screen.queryByText('Agent state')).not.toBeInTheDocument()
      expect(container.querySelectorAll('.trace-block.tool.tool-error')).toHaveLength(2)
      expect(container.querySelector('.trace-block.tool .block-order')).not.toBeInTheDocument()
      expect(container.querySelector('.trace-block.tool .block-title')).toHaveTextContent('search')
    }
    const field = sender === 'host' ? 'Agent state' : 'Tool arguments'
    fireEvent.click(screen.getByText(field))
    await waitFor(() => expect(sessionStorage.getItem(`ntrace:details:${sender}:${field}`)).toBe('true'))
    fireEvent.click((await screen.findAllByTitle(new RegExp(sender.toUpperCase())))[1])
    await waitFor(() => expect(screen.getByText(field).closest('details')).toHaveAttribute('open'))
    expect(sessionStorage.getItem(`ntrace:details:llm:${field}`)).toBeNull()
  })

  it('places the expanded detail drawer after the timeline so it consumes workspace height', async () => {
    const startEvent: TraceEvent = {
      schema_version: 1,
      trace_id: 1,
      span_id: 2,
      parent_span_id: null,
      agent_id: 1,
      parent_agent_id: null,
      agent_name: 'main',
      activation_order: 1,
      sender: 'llm',
      type: 'start',
      timestamp: '2026-01-01T00:00:00.000Z',
      system_prompt: 'system',
      user_inputs: ['hello'],
      output: null,
      tools: [],
      tools_called: [],
      tool_call_results: [],
      token_usage: {},
      data: {},
    }
    const span: TraceSpan = {
      ...startEvent,
      type: 'span',
      started_at: startEvent.timestamp,
      ended_at: null,
      duration_ms: null,
      running: true,
      start_event: startEvent,
      end_event: null,
    }
    const summary: TraceSummary = {
      trace_id: 1,
      started_at: startEvent.timestamp,
      updated_at: startEvent.timestamp,
      status: 'running',
      agent_count: 1,
      span_count: 1,
    }
    const detail: TraceDetail = {
      ...summary,
      agents: [{
        agent_id: 1,
        parent_agent_id: null,
        agent_name: 'main',
        activation_order: 1,
        first_seen_at: startEvent.timestamp,
      }],
      events: [startEvent],
      spans: [span],
    }
    vi.mocked(api.fetchTraces).mockResolvedValue([summary])
    vi.mocked(api.fetchTrace).mockResolvedValue(detail)
    vi.mocked(api.fetchSpan).mockResolvedValue(span)
    vi.mocked(api.fetchUserInputs)
      .mockResolvedValueOnce({
        items: Array.from({ length: 10 }, (_, index) => `input-${12 - index}`),
        offset: 0,
        limit: 10,
        total: 12,
        has_more: true,
      })
      .mockResolvedValueOnce({
        items: ['input-2', 'input-1'],
        offset: 10,
        limit: 10,
        total: 12,
        has_more: false,
      })
    vi.mocked(api.deleteTrace).mockResolvedValue()
    vi.mocked(api.updateTraceMetadata).mockImplementation(async (traceId, updates) => ({
      trace_id: traceId,
      display_name: updates.display_name ?? null,
      favorite: updates.favorite ?? false,
    }))

    const { container } = render(<App />)
    expect(api.fetchSpan).not.toHaveBeenCalled()
    expect(api.fetchTrace).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    fireEvent.click(await screen.findByTitle(/LLM/))

    await waitFor(() => expect(container.querySelector('.detail-drawer')).toBeInTheDocument())
    await waitFor(() => expect(api.fetchSpan).toHaveBeenCalledWith(1, 2))
    expect(api.fetchUserInputs).not.toHaveBeenCalled()
    expect([...container.querySelectorAll('.drawer-grid details')].every(
      (section) => !(section as HTMLDetailsElement).open,
    )).toBe(true)

    fireEvent.click(screen.getByText('System prompt'))
    expect(api.fetchSpan).toHaveBeenCalledTimes(1)
    expect(api.fetchUserInputs).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText(/^User inputs/))
    await waitFor(() => expect(api.fetchUserInputs).toHaveBeenCalledWith(1, 2, 0, 10))
    expect(await screen.findByText('input-12')).toBeInTheDocument()
    const inputList = container.querySelector('.user-input-list.lazy') as HTMLDivElement
    Object.defineProperties(inputList, {
      scrollHeight: { configurable: true, value: 500 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 270 },
    })
    fireEvent.scroll(inputList)
    await waitFor(() => expect(api.fetchUserInputs).toHaveBeenCalledWith(1, 2, 10, 10))
    expect(await screen.findByText('input-1')).toBeInTheDocument()

    const workspace = container.querySelector('.workspace')
    const drawer = container.querySelector('.detail-drawer')
    expect(workspace).toHaveClass('detail-open')
    expect(drawer?.parentElement).toBe(workspace)
    expect(drawer?.previousElementSibling).toHaveClass('trace-main-row')
    expect(drawer?.previousElementSibling?.querySelector('.timeline-card')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    expect(container.querySelector('.detail-drawer')).not.toBeInTheDocument()
    expect(workspace).not.toHaveClass('detail-open')

    vi.mocked(api.fetchUserInputs).mockResolvedValue({ items: ['restored'], offset: 0, limit: 10, total: 1, has_more: false })
    fireEvent.click(await screen.findByTitle(/LLM/))
    await waitFor(() => expect(api.fetchUserInputs).toHaveBeenLastCalledWith(1, 2, 0, 10))
    await waitFor(() => expect(screen.getByText(/^User inputs/).closest('details')).toHaveAttribute('open'))
    expect(await screen.findByText('restored')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))

    fireEvent.click(screen.getByRole('button', { name: 'Collapse agent main' }))
    expect(container.querySelector('.agent-row')).toHaveClass('collapsed')
    expect(screen.getByRole('button', { name: 'Expand agent main' })).toBeInTheDocument()

    fireEvent.contextMenu(screen.getByRole('button', { name: '#1' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete trace #1' }))
    await waitFor(() => expect(api.deleteTrace).toHaveBeenCalledWith(1))
  })

  it('renames traces and moves them between history and favorites', async () => {
    vi.mocked(api.fetchTraces).mockImplementation(async (favorite) => favorite
      ? [{ trace_id: 2, display_name: 'Saved trace', favorite: true }]
      : [{ trace_id: 1, display_name: null, favorite: false }])
    vi.mocked(api.updateTraceMetadata).mockImplementation(async (traceId, updates) => ({
      trace_id: traceId,
      display_name: updates.display_name ?? (traceId === 2 ? 'Saved trace' : null),
      favorite: updates.favorite ?? traceId === 2,
    }))

    render(<App />)
    const historyTrace = await screen.findByRole('button', { name: '#1' })
    fireEvent.contextMenu(historyTrace)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Trace name' })
    fireEvent.change(input, { target: { value: 'Important checkout' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateTraceMetadata).toHaveBeenCalledWith(1, {
      display_name: 'Important checkout',
    }))
    expect(await screen.findByRole('button', { name: 'Important checkout' })).toBeInTheDocument()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Important checkout' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to favorites' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Important checkout' })).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }))
    expect(await screen.findByRole('button', { name: 'Saved trace' })).toBeInTheDocument()
    expect(api.fetchTraces).toHaveBeenCalledWith(true)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Saved trace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from favorites' }))
    await waitFor(() => expect(api.updateTraceMetadata).toHaveBeenCalledWith(2, { favorite: false }))
    expect(screen.queryByRole('button', { name: 'Saved trace' })).not.toBeInTheDocument()
  })

  it('reuses the three most recently visited trace pages and reloads an evicted page', async () => {
    const summaries: TraceSummary[] = [1, 2, 3, 4].map((traceId) => ({
      trace_id: traceId,
      started_at: `2026-01-01T00:00:0${traceId}.000Z`,
      updated_at: `2026-01-01T00:00:0${traceId}.000Z`,
      status: 'completed',
      agent_count: 0,
      span_count: 0,
    }))
    vi.mocked(api.fetchTraces).mockResolvedValue(summaries)
    vi.mocked(api.fetchTrace).mockImplementation(async (traceId) => ({
      ...summaries.find((trace) => trace.trace_id === traceId)!,
      agents: [],
      events: [],
      spans: [],
    }))

    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Trace timeline' })).toBeInTheDocument()
    expect(api.fetchTrace).not.toHaveBeenCalled()

    const selectTrace = async (traceId: number) => {
      fireEvent.click(screen.getByRole('button', { name: `#${traceId}` }))
      await screen.findByRole('heading', { name: `Trace ${traceId}` })
    }
    await selectTrace(2)
    await selectTrace(3)
    await selectTrace(1)
    await selectTrace(4)
    await selectTrace(1)

    expect(vi.mocked(api.fetchTrace).mock.calls.filter(([traceId]) => traceId === 1)).toHaveLength(1)

    await selectTrace(2)
    expect(vi.mocked(api.fetchTrace).mock.calls.filter(([traceId]) => traceId === 2)).toHaveLength(2)
  })

  it('keeps nested parent connectors visible when a derived agent is collapsed', async () => {
    const spans = [
      timelineSpan({ spanId: 10, agentId: 1, parentAgentId: null, parentSpanId: null, agentName: 'root', activationOrder: 1, second: 0 }),
      timelineSpan({ spanId: 20, agentId: 2, parentAgentId: 1, parentSpanId: 10, agentName: 'child', activationOrder: 2, second: 1 }),
      timelineSpan({ spanId: 30, agentId: 3, parentAgentId: 2, parentSpanId: 20, agentName: 'grandchild', activationOrder: 3, second: 2 }),
    ]
    const summary: TraceSummary = {
      trace_id: 1,
      started_at: spans[0].started_at,
      updated_at: spans[2].started_at,
      status: 'completed',
      agent_count: 3,
      span_count: 3,
    }
    vi.mocked(api.fetchTraces).mockResolvedValue([summary])
    vi.mocked(api.fetchTrace).mockResolvedValue({
      ...summary,
      agents: spans.map((span) => ({
        agent_id: span.agent_id,
        parent_agent_id: span.parent_agent_id,
        agent_name: span.agent_name,
        activation_order: span.activation_order,
        first_seen_at: span.started_at,
      })),
      events: spans.map((span) => span.start_event!),
      spans,
    })

    const { container } = render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    await screen.findByRole('heading', { name: 'Trace 1' })
    expect(container.querySelectorAll('.connector-layer path')).toHaveLength(2)
    const before = [...container.querySelectorAll('.connector-layer path')].map((path) => path.getAttribute('d'))

    fireEvent.click(screen.getByRole('button', { name: 'Collapse agent child' }))

    expect(container.querySelectorAll('.connector-layer path')).toHaveLength(2)
    const after = [...container.querySelectorAll('.connector-layer path')].map((path) => path.getAttribute('d'))
    expect(after).not.toEqual(before)
  })

  it('opens agent token charts and jumps from chart points to span details', async () => {
    const rootHost = timelineSpan({ spanId: 10, agentId: 1, parentAgentId: null, parentSpanId: null, agentName: 'root', activationOrder: 1, second: 0 })
    const rootLlm = llmTimelineSpan(
      timelineSpan({ spanId: 11, agentId: 1, parentAgentId: null, parentSpanId: 10, agentName: 'root', activationOrder: 1, second: 1 }),
      { input_tokens: 10, output_tokens: 2 },
    )
    const childHost = timelineSpan({ spanId: 20, agentId: 2, parentAgentId: 1, parentSpanId: 10, agentName: 'collector', activationOrder: 2, second: 2 })
    const childLlm = llmTimelineSpan(
      timelineSpan({ spanId: 21, agentId: 2, parentAgentId: 1, parentSpanId: 20, agentName: 'collector', activationOrder: 2, second: 3 }),
      { input_tokens: 20, output_tokens: 3, input_token_details: { cached_tokens: 5 } },
    )
    const spans = [rootHost, rootLlm, childHost, childLlm]
    const summary: TraceSummary = {
      trace_id: 1,
      started_at: rootHost.started_at,
      updated_at: childLlm.started_at,
      status: 'completed',
      agent_count: 2,
      span_count: spans.length,
    }
    vi.mocked(api.fetchTraces).mockResolvedValue([summary])
    vi.mocked(api.fetchTrace).mockResolvedValue({
      ...summary,
      agents: [
        { agent_id: 1, parent_agent_id: null, agent_name: 'root', activation_order: 1, first_seen_at: rootHost.started_at },
        { agent_id: 2, parent_agent_id: 1, agent_name: 'collector', activation_order: 2, first_seen_at: childHost.started_at },
      ],
      events: spans.map((span) => span.start_event!),
      spans,
    })
    const llmPoints = Array.from({ length: 4 }, (_, index) => ({
      index: index + 1, spanId: 11, agentId: 1, label: `LLM call ${index + 1}`, llmCalls: 1,
      inputTokens: 10, uncachedInputTokens: 10, cachedTokens: 0, outputTokens: index + 1,
      weightedCost: 500 + (index + 1) * 100,
    }))
    const subagentPoints = Array.from({ length: 4 }, (_, index) => ({
      index: index + 1, spanId: 20, agentId: 2, label: `collector-${index + 1}`, llmCalls: index + 1,
      inputTokens: 20, uncachedInputTokens: 15, cachedTokens: 5, outputTokens: index + 1,
      weightedCost: 755 + (index + 1) * 100,
    }))
    vi.mocked(api.fetchAgentTokenStatistics).mockResolvedValue({
      agentId: 1,
      totalCost: [...llmPoints, ...subagentPoints].reduce((sum, point) => sum + point.weightedCost, 0),
      llmCalls: llmPoints,
      subagentCalls: subagentPoints,
    })
    vi.mocked(api.fetchSpan).mockImplementation(async (_traceId, spanId) => {
      const span = spans.find((candidate) => candidate.span_id === spanId)
      if (!span) throw new Error('missing span')
      return span
    })

    const { container } = render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '#1' }))
    await screen.findByRole('heading', { name: 'Trace 1' })
    fireEvent.click(screen.getByRole('button', { name: 'Show token statistics for agent root' }))

    const panel = screen.getByLabelText('Token statistics for agent root')
    expect(panel).toBeInTheDocument()
    expect(await screen.findByText('LLM call token cost')).toBeInTheDocument()
    expect(screen.getByText('Subagent call token cost')).toBeInTheDocument()
    expect(panel.parentElement).toHaveClass('trace-main-row')

    await waitFor(() => expect(api.fetchAgentTokenStatistics).toHaveBeenCalledWith(1, 1, null))
    const refreshToggle = screen.getByRole('button', { name: '动态刷新' })
    expect(refreshToggle.textContent).toBe('')
    expect(screen.queryByRole('button', { name: 'Widen token statistics panel' })).not.toBeInTheDocument()
    expect(panel.querySelector('.stats-header')?.textContent).toBe('')
    expect(refreshToggle).toHaveAttribute('aria-pressed', 'false')
    const initialRequests = vi.mocked(api.fetchAgentTokenStatistics).mock.calls.length
    fireEvent.click(refreshToggle)
    expect(refreshToggle).toHaveClass('active')
    await waitFor(() => expect(api.fetchAgentTokenStatistics).toHaveBeenCalledTimes(initialRequests + 1))
    await waitFor(() => expect(api.fetchAgentTokenStatistics).toHaveBeenCalledTimes(initialRequests + 2), { timeout: 3000 })
    fireEvent.click(refreshToggle)
    await new Promise((resolve) => setTimeout(resolve, 2100))
    expect(api.fetchAgentTokenStatistics).toHaveBeenCalledTimes(initialRequests + 2)
    const llmChart = screen.getByLabelText('LLM call token cost. W and S zoom; A and D move.')
    const subagentChart = screen.getByLabelText('Subagent call token cost. W and S zoom; A and D move.')
    fireEvent.keyDown(llmChart, { code: 'KeyW' })
    fireEvent.keyDown(subagentChart, { code: 'KeyW' })
    const llmRenderer = screen.getByTestId('echart-LLM call token cost')
    const subagentRenderer = screen.getByTestId('echart-Subagent call token cost')
    await waitFor(() => expect(llmRenderer).not.toHaveAttribute('data-range', '0:100'))
    expect(subagentRenderer).not.toHaveAttribute('data-range', '0:100')

    const rangeSize = (element: HTMLElement) => {
      const [start, end] = (element.dataset.range ?? '0:100').split(':').map(Number)
      return end - start
    }
    const localRange = rangeSize(llmRenderer)
    const originalWidth = Number.parseFloat(panel.style.flexBasis)
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize token statistics panel' }), { key: 'ArrowLeft' })
    await waitFor(() => expect(Number.parseFloat(panel.style.flexBasis)).toBeGreaterThan(originalWidth))
    await waitFor(() => expect(rangeSize(llmRenderer)).toBeGreaterThan(localRange))

    const llmPoint = await screen.findByRole('button', { name: 'LLM call token cost point 1' })
    fireEvent.click(llmPoint)
    expect(container.querySelector('.detail-drawer')).toBeInTheDocument()
    expect(container.querySelector('[data-span-id="11"]')).toHaveClass('selected')

    const subagentPoint = screen.getByRole('button', { name: 'Subagent call token cost point 1' })
    fireEvent.click(subagentPoint)
    expect(container.querySelector('[data-span-id="20"]')).toHaveClass('selected')
    expect(container.querySelector('.detail-drawer h2')).toHaveTextContent('collector')
    expect(container.querySelector('.detail-drawer')?.previousElementSibling).toHaveClass('trace-main-row')
  })
})
