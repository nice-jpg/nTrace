import type { AgentTokenStatistics, TraceDetail, TraceEvent, TraceListItem, TraceSpan } from './types'
import { rangeQuery, type TimeRange } from './rangeSelection'

export async function fetchTraces(favorite = false): Promise<TraceListItem[]> {
  const response = await fetch(`/api/v1/traces?favorite=${favorite}`)
  if (!response.ok) throw new Error(`Unable to load traces (${response.status})`)
  return (await response.json()).traces
}

export async function fetchAgentTokenStatistics(
  traceId: number,
  agentId: number,
  range?: TimeRange | null,
): Promise<AgentTokenStatistics> {
  const response = await fetch(`/api/v1/traces/${traceId}/agents/${agentId}/token-stats${rangeQuery(range)}`)
  if (!response.ok) throw new Error(`Unable to load token statistics (${response.status})`)
  return response.json()
}

export async function fetchTrace(traceId: number): Promise<TraceDetail> {
  const response = await fetch(`/api/v1/traces/${traceId}/timeline`)
  if (!response.ok) throw new Error(`Unable to load trace (${response.status})`)
  const timeline = await response.json() as Omit<TraceDetail, 'events'>
  return { ...timeline, events: [] }
}

export async function fetchSpan(traceId: number, spanId: number): Promise<TraceSpan> {
  const response = await fetch(`/api/v1/traces/${traceId}/spans/${spanId}/details`)
  if (!response.ok) throw new Error(`Unable to load span (${response.status})`)
  return response.json()
}

export interface UserInputsPage {
  items: unknown[]
  offset: number
  limit: number
  total: number
  has_more: boolean
}

export async function fetchUserInputs(
  traceId: number,
  spanId: number,
  offset: number,
  limit = 10,
): Promise<UserInputsPage> {
  const response = await fetch(
    `/api/v1/traces/${traceId}/spans/${spanId}/user-inputs?offset=${offset}&limit=${limit}`,
  )
  if (!response.ok) throw new Error(`Unable to load user inputs (${response.status})`)
  return response.json()
}

export async function deleteTrace(traceId: number): Promise<void> {
  const response = await fetch(`/api/v1/traces/${traceId}`, { method: 'DELETE' })
  if (!response.ok) throw new Error(`Unable to delete trace (${response.status})`)
}

export async function updateTraceMetadata(
  traceId: number,
  updates: { display_name?: string; favorite?: boolean },
): Promise<TraceListItem> {
  const response = await fetch(`/api/v1/traces/${traceId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  })
  if (!response.ok) throw new Error(`Unable to update trace (${response.status})`)
  return response.json()
}

export function openTraceStream(
  onEvent: (event: TraceEvent) => void,
  onReady: (reconnected: boolean) => void,
  onDeleted: (traceId: number) => void,
  onUpdated: (trace: TraceListItem) => void,
): () => void {
  let socket: WebSocket | null = null
  let stopped = false
  let retry = 0
  let timer: number | undefined
  const connect = () => {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    socket = new WebSocket(`${protocol}//${location.host}/api/v1/stream`)
    socket.onopen = () => {
      const reconnected = retry > 0
      retry = 0
      onReady(reconnected)
      if (reconnected) window.dispatchEvent(new CustomEvent('ntrace:state-commits'))
    }
    socket.onmessage = (message) => {
      const payload = JSON.parse(message.data)
      if (payload.kind === 'event.created') onEvent(payload.event)
      if (payload.kind === 'state_commits_updated') window.dispatchEvent(new CustomEvent('ntrace:state-commits', { detail: payload }))
      if (payload.kind === 'trace.deleted') onDeleted(payload.trace_id)
      if (payload.kind === 'trace.updated') onUpdated(payload.trace)
    }
    socket.onclose = () => {
      if (stopped) return
      const delay = Math.min(10_000, 500 * 2 ** retry++)
      timer = window.setTimeout(connect, delay)
    }
  }
  connect()
  return () => {
    stopped = true
    if (timer) window.clearTimeout(timer)
    socket?.close()
  }
}
