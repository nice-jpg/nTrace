import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { intersectsRange, rangeQuery, useRangeDrag, RangeDrawer } from './rangeSelection'
import type { TraceSpan } from './types'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('shows only involved agents, ordered colored tool names and descending counts', async () => {
  const agents = [1, 2, 3].map(id => ({ agent_id: id, parent_agent_id: null, agent_name: `agent${id}`, activation_order: id, first_seen_at: new Date(0).toISOString() }))
  const spans = [1, 2].map(id => ({ agent_id: id, started_at: new Date(0).toISOString(), ended_at: new Date(1000).toISOString() } as TraceSpan))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
    uncachedInputTokens: 20, cachedTokens: 5, outputTokens: 3,
    tools: ['read', 'search', 'read', 'child'].map((name, index) => ({ name, spanId: index, agentId: index === 3 ? 2 : 1, startedAt: new Date(index * 100).toISOString() })),
  }) })))
  const close = vi.fn()
  const select = vi.fn()
  const { container } = render(<RangeDrawer traceId={1} range={{ startMs: 0, endMs: 1000 }} agents={agents} spans={spans} onClose={close} onSelect={select} />)
  expect(screen.queryByRole('button', { name: '清除选区' })).not.toBeInTheDocument()
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  const summary = screen.getByRole('table', { name: '选区摘要' })
  expect(within(summary).getByRole('columnheader', { name: 'Token 开销' })).toHaveAttribute('colspan', '3')
  expect(within(summary).getByRole('columnheader', { name: '开始' })).toHaveAttribute('rowspan', '2')
  const table = await screen.findByRole('table', { name: '工具调用次数' })
  expect(within(table).getAllByRole('row')[1]).toHaveTextContent('read2')
  expect(within(table).getAllByRole('row')[2]).toHaveTextContent('search1')
  expect(within(table).getByText('read').style.color).toBe('')
  const drawer = screen.getByLabelText('Selected time range statistics')
  const originalHeight = parseFloat(drawer.style.height)
  const resizer = screen.getByRole('separator', { name: 'Resize range details' })
  fireEvent.keyDown(resizer, { key: 'ArrowUp' })
  expect(parseFloat(drawer.style.height)).toBe(originalHeight + 32)
  vi.stubGlobal('PointerEvent', MouseEvent)
  resizer.setPointerCapture = vi.fn()
  resizer.hasPointerCapture = vi.fn(() => false)
  fireEvent.pointerDown(resizer, { button: 0, clientY: 500 })
  fireEvent.pointerMove(resizer, { clientY: 400 })
  expect(parseFloat(drawer.style.height)).toBe(originalHeight + 132)
  fireEvent.pointerUp(resizer, { clientY: 400 })
  expect(document.body).not.toHaveClass('resizing-drawer')
  const sequence = screen.getByLabelText('工具调用顺序')
  expect(sequence.textContent).toBe('read-search-read')
  const buttons = within(sequence).getAllByRole('button')
  expect(buttons[0].style.color).toBe(buttons[2].style.color)
  expect(buttons[0].style.color).not.toBe(buttons[1].style.color)
  fireEvent.doubleClick(buttons[0])
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: 'agent2' }))
  expect(sequence.textContent).toBe('child')
  fireEvent.doubleClick(container.querySelector('.range-agent-content')!)
  expect(close).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('uses inclusive real timestamps rather than rendered widths', () => {
  const span = { started_at: new Date(100).toISOString(), ended_at: new Date(300).toISOString() } as TraceSpan
  expect(intersectsRange(span, { startMs: 300, endMs: 400 })).toBe(true)
  expect(intersectsRange(span, { startMs: 301, endMs: 400 })).toBe(false)
  expect(intersectsRange({ ...span, ended_at: null }, { startMs: 400, endMs: 500 })).toBe(true)
  expect(rangeQuery({ startMs: 100, endMs: 300 })).toBe('?start_ms=100&end_ms=300')
})

it('normalizes reverse dragging, suppresses span clicks and scrolls at both edges', () => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  let frame: FrameRequestCallback = () => undefined
  vi.stubGlobal('requestAnimationFrame', vi.fn(callback => { frame = callback; return 1 }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const commit = vi.fn()
  const click = vi.fn()
  let renders = 0
  function Harness() {
    renders += 1
    const ref = useRef<HTMLDivElement>(null)
    const { handlers, overlayRef } = useRangeDrag(ref, 0, 2000, 1, commit)
    return <div ref={ref} {...handlers}><div className="lane"><button onClick={click}>span</button></div>
      <div ref={overlayRef} hidden><time /><time /></div></div>
  }
  const { container, getByText } = render(<Harness />)
  const viewport = container.firstChild as HTMLDivElement
  viewport.setPointerCapture = vi.fn()
  viewport.hasPointerCapture = vi.fn(() => false)
  viewport.getBoundingClientRect = () => ({ left: 0, right: 800 } as DOMRect)
  Object.defineProperties(viewport, { scrollWidth: { value: 2400 }, clientWidth: { value: 800 } })
  fireEvent.pointerDown(getByText('span'), { button: 0, clientX: 600 })
  fireEvent.pointerMove(viewport, { clientX: 300 })
  act(() => frame(0))
  expect(renders).toBe(1)
  expect(commit).not.toHaveBeenCalled()
  expect(viewport.querySelector('time')?.textContent).toBe('00:00:00.112')
  fireEvent.pointerUp(viewport, { clientX: 300 })
  expect(commit).toHaveBeenLastCalledWith({ startMs: 112, endMs: 412 })
  fireEvent.click(getByText('span'))
  expect(click).not.toHaveBeenCalled()
  fireEvent.pointerDown(getByText('span'), { button: 0, clientX: 600 })
  fireEvent.pointerMove(viewport, { clientX: 790 })
  act(() => frame(16))
  expect(viewport.scrollLeft).toBe(14)
  fireEvent.pointerMove(viewport, { clientX: 190 })
  act(() => frame(32))
  expect(renders).toBe(1)
  expect(viewport.scrollLeft).toBe(0)
  fireEvent.pointerCancel(viewport, { clientX: 190 })
  expect(commit).toHaveBeenCalledTimes(1)
})
