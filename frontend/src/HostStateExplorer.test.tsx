import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import HostStateExplorer from './HostStateExplorer'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear() })

it('shows the host state directly when no middleware changes exist', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ items: [], next_cursor: null }) })))
  render(<HostStateExplorer traceId={1} hostId={2} state={{ page: 'merchant' }} />)
  await waitFor(() => expect(screen.queryByText('Loading middleware…')).not.toBeInTheDocument())
  expect(screen.queryByText('No recorded middleware changes in this Host span.')).not.toBeInTheDocument()
  expect(screen.getByText(/page: merchant/)).toBeInTheDocument()
})

it('opens the first recorded change instead of silently showing the uncolored host snapshot', async () => {
  const rows = [
    { observation_id: 7, middleware_name: 'ReadOnly', change_count: 0 },
    { observation_id: 8, middleware_name: 'PageVisitMiddleware', change_count: 1, branch_id: 'call_hidden' },
  ].map(item => ({ ...item, stage: 'before_model', started_at: '2026-11-16T08:00:00.001Z', ended_at: '2026-11-16T08:00:00.010Z' }))
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true, json: async () => url.endsWith('/8')
      ? { state: { visit: 2 }, changes: { '/visit': { existed: true, before: 1 } } }
      : url.endsWith('/7') ? { state: { visit: 1 }, changes: {} } : { items: rows, next_cursor: null },
  }))
  vi.stubGlobal('fetch', fetchMock)
  render(<HostStateExplorer traceId={1} hostId={2} state={{ visit: 2 }} />)
  const updated = (await screen.findByText('2', { selector: '.state-update-new' })).closest('.state-value-updated')!
  expect(updated).toHaveTextContent('visit1→2')
  expect(within(updated as HTMLElement).getAllByText('visit')).toHaveLength(1)
  expect(screen.getByText('1', { selector: '.state-update-old' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'PageVisitMiddleware' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByText('call_hidden')).not.toBeInTheDocument()
  const unchanged = screen.getByRole('button', { name: /ReadOnly/ })
  expect(unchanged).toBeDisabled()
  fireEvent.click(unchanged)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(/08:00:00/)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Host snapshot' }))
  expect(screen.getByRole('button', { name: 'Host snapshot' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByText('2', { selector: '.state-update-new' })).not.toBeInTheDocument()
})

it('lists each invocation and loads its full state with inline differences on selection', async () => {
  const commit = {
    stage: 'after_model', middleware_name: 'VisitMiddleware', middleware_id: 'strategy:VisitMiddleware',
    started_at: '2026-11-16T08:00:00.001Z', ended_at: '2026-11-16T08:00:00.010Z',
    duration_ms: 9, summary: '+1 -0 ~0', branch_id: null, activity_intervals: [], change_count: 3,
  }
  const request = vi.fn(async (url: string) => ({
    ok: true, json: async () => url.endsWith('/7')
      ? { state: { visit: 2, unchanged: 'retained', items: [1, 2], nested: { flag: 2 } }, changes: {
        '/visit': { existed: true, before: 1 }, '/gone': { existed: true, before: null },
        '/nested/flag': { existed: true, before: 1 },
      } }
      : { items: [{ ...commit, observation_id: 7, attempt_id: 7 },
        { ...commit, observation_id: 8, attempt_id: 8 }], next_cursor: null },
  }))
  vi.stubGlobal('fetch', request)
  const { unmount } = render(<HostStateExplorer traceId={1} hostId={2} state={{ visit: 1 }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Host snapshot' }))
  const cards = await screen.findAllByText('VisitMiddleware')
  expect(cards).toHaveLength(2)
  for (const stage of ['wrap_model_call', 'after_model', 'wrap_tool_call', 'before_model']) {
    expect(screen.getByRole('heading', { name: stage })).toHaveTextContent('➡️')
  }
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('state', { selector: 'summary b' }))
  await waitFor(() => expect(screen.getByText('visit', { selector: '.state-leaf b' })).toBeInTheDocument())
  fireEvent.click(cards[0])
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  const snapshot = screen.getByText('retained').closest('.state-snapshot')!
  expect(within(snapshot as HTMLElement).getByText('2', { selector: '.state-update-new' })).toBeInTheDocument()
  expect(within(snapshot as HTMLElement).getByText('null', { selector: '.state-value-removed code' })).toBeInTheDocument()
  expect(within(snapshot as HTMLElement).getByText('[...]', { selector: 'summary > span' })).toBeInTheDocument()
  const nested = screen.getByText('nested', { selector: 'summary b' }).closest('details')!
  expect(nested).not.toHaveAttribute('open')
  expect(within(nested).getByRole('img', { name: 'Contains updates' })).toBeInTheDocument()
  unmount()
  render(<HostStateExplorer traceId={1} hostId={3} state={{ visit: 3 }} />)
  expect(screen.getByText('3', { selector: '.state-leaf code' })).toBeInTheDocument()
})
