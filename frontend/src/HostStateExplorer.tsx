import { useEffect, useState } from 'react'
import { StateTree, type StateChanges } from './detailValues'

const stages = ['wrap_model_call', 'after_model', 'wrap_tool_call', 'before_model'] as const
type Commit = {
  observation_id: number; stage: typeof stages[number]; middleware_name: string; middleware_id: string
  pending_fields?: string[]
  change_count: number
}
type Page<T> = { items: T[]; next_cursor: number | null; status?: string }
type Snapshot = { state: unknown; changes: StateChanges }

function usePage<T>(url: string, refresh = 0) {
  const [page, setPage] = useState<Page<T>>({ items: [], next_cursor: null })
  const [cursor, setCursor] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => { setCursor(null) }, [refresh])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void fetch(url + (cursor === null ? '' : `?cursor=${cursor}`), { signal: controller.signal })
      .then(async response => {
        if (response.status === 404 && url.endsWith('/state-commits')) return { items: [], next_cursor: null }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return await response.json() as Page<T>
      })
      .then(result => {
        if (!controller.signal.aborted) setPage(previous => cursor === null ? result :
          { ...result, items: [...previous.items, ...result.items] })
      })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [url, cursor, refresh])
  return { ...page, loading, error, more: () => setCursor(page.next_cursor) }
}

export default function HostStateExplorer({ traceId, hostId, state }: {
  traceId: number; hostId: number; state: unknown
}) {
  const [revision, setRevision] = useState(0)
  // Undefined follows the default; null is an explicit choice of the Host snapshot.
  const [selection, setSelection] = useState<number | null>()
  const [result, setResult] = useState<{ id: number; snapshot?: Snapshot; error?: string } | null>(null)
  const route = `/api/v1/traces/${traceId}/spans/${hostId}/state-commits`
  const page = usePage<Commit>(route, revision)
  const firstChanged = page.items.find(item => item.change_count > 0)
  const selected = selection === undefined ? firstChanged?.observation_id ?? null : selection
  useEffect(() => {
    const refresh = (event: Event) => {
      const notice = (event as CustomEvent).detail
      if (!notice || (notice.trace_id === traceId && notice.host_span_id === hostId)) setRevision(previous => previous + 1)
    }
    window.addEventListener('ntrace:state-commits', refresh)
    return () => window.removeEventListener('ntrace:state-commits', refresh)
  }, [traceId, hostId])
  useEffect(() => {
    if (selected === null) return
    const controller = new AbortController()
    void fetch(`${route}/${selected}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(response.status === 404 ? 'State snapshot unavailable' : `HTTP ${response.status}`)
        const snapshot: Snapshot = await response.json()
        if (!controller.signal.aborted) setResult({ id: selected, snapshot })
      })
      .catch(error => { if (!controller.signal.aborted) setResult({ id: selected, error: String(error) }) })
    return () => controller.abort()
  }, [route, selected])

  const current = selected === result?.id ? result : null
  const commit = page.items.find(item => item.observation_id === selected)
  return <div className="host-state-explorer user-input-list">
    <nav className="user-input-item middleware-directory" aria-label="Middleware">
      <header>Middleware</header>
      <div className="middleware-directory-body">
        <button aria-pressed={selected === null} onClick={() => setSelection(null)}>Host snapshot</button>
        {page.loading && <p>Loading middleware…</p>}
        {page.error && <p className="section-error">{page.error}</p>}
        {!page.loading && !page.error && page.items.length === 0 && <p>No recorded middleware</p>}
        {stages.map(stage => <section key={stage}>
          <h4><span aria-hidden="true">➡️</span>{stage}</h4>
          {page.items.filter(item => item.stage === stage).map(item => <button key={item.observation_id}
            disabled={!(item.change_count > 0)}
            aria-pressed={selected === item.observation_id} title={item.middleware_id} onClick={() => setSelection(item.observation_id)}>
            <strong>{item.middleware_name}</strong>
          </button>)}
        </section>)}
        {page.next_cursor !== null && <button disabled={page.loading} onClick={page.more}>Load more middleware</button>}
      </div>
    </nav>
    <div className="user-input-item state-snapshot">
      <header>Agent state <b>{selected === null ? 'Host snapshot' : commit?.middleware_name}</b></header>
      {selected === null && !page.loading && !page.error && <p className="state-pending">
        {firstChanged ? 'Select a middleware to compare its changes.' : page.next_cursor === null
          ? 'No recorded middleware changes in this Host span.'
          : 'No changes in the loaded middleware. Load more to continue.'}
      </p>}
      {current?.snapshot && Object.keys(current.snapshot.changes).length === 0 &&
        <p className="state-pending">No recorded changes in this execution.</p>}
      {commit?.pending_fields?.length ? <p className="state-pending">Awaiting framework merge: {commit.pending_fields.join(', ')}</p> : null}
      {selected !== null && !current && <p className="state-pending">Loading Agent state…</p>}
      {current?.error && <p className="section-error">{current.error}</p>}
      {(selected === null || current?.snapshot) && <StateTree key={selected ?? 'host'}
        value={selected === null ? state : current?.snapshot?.state} changes={current?.snapshot?.changes} remember />}
    </div>
  </div>
}
