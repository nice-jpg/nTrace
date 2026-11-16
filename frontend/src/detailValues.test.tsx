import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { StateTree, ToolCalls, ToolResults, toolResultContents } from './detailValues'
import { alignList } from './listDiff'

afterEach(cleanup)

describe('detail values', () => {
  it('marks only the appended list element as added', async () => {
    render(<StateTree value={{ items: ['existing', 'appended'] }}
      changes={{ '/items': { existed: true, before: ['existing'] } }} />)
    const list = screen.getByText('items', { selector: 'summary b' }).closest('details')!
    expect(list).not.toHaveClass('state-value-updated')
    fireEvent.click(screen.getByText('items', { selector: 'summary b' }))
    expect(await screen.findByText('appended', { selector: '.state-value-added code' })).toBeInTheDocument()
    expect(screen.getByText('existing', { selector: '.state-leaf code' }).closest('.state-leaf')).not.toHaveClass('state-value-added')
  })

  it('aligns middle insertions and deletions without treating shifted items as updates', () => {
    expect(alignList(['a', 'b', 'c'], ['a', 'x', 'b', 'c']).map(row => row.kind))
      .toEqual(['same', 'added', 'same', 'same'])
    expect(alignList(['a', 'b', 'c'], ['a', 'c']).map(row => row.kind))
      .toEqual(['same', 'removed', 'same'])
    expect(alignList(['a', 'b', 'c'], ['a', 'x', 'c']).map(row => row.kind))
      .toEqual(['same', 'updated', 'same'])
  })
  it('hides the repeated name in arguments but preserves it in LLM calls', () => {
    const calls = [{ name: 'search', args: { query: 'hello' } }]
    const { rerender } = render(<ToolCalls calls={calls} showTypes showName={false} />)
    expect(screen.queryByRole('heading', { name: 'search' })).not.toBeInTheDocument()
    expect(screen.getByText('query: 未知 = [hello]')).toBeInTheDocument()
    rerender(<ToolCalls calls={calls} />)
    expect(screen.getByRole('heading', { name: 'search' })).toBeInTheDocument()
  })

  it('mounts tree children only when their block is expanded', async () => {
    const { container } = render(<StateTree value={{ page: { name: 'merchant', flags: [true, false] } }} />)
    expect(container.querySelectorAll('details')).toHaveLength(1)
    fireEvent.click(screen.getByText('state'))
    await waitFor(() => expect(container.querySelectorAll('details')).toHaveLength(2))
    fireEvent.click(screen.getByText('page'))
    await waitFor(() => expect(screen.getByText('merchant')).toBeInTheDocument())
    fireEvent.click(screen.getByText('page'))
    await waitFor(() => expect(screen.queryByText('merchant')).not.toBeInTheDocument())
  })

  it('shows expected schema types and actual arguments, not call metadata', () => {
    render(<ToolCalls showTypes calls={[{ name: 'search', id: 'secret-id', type: 'tool_call', args: { limit: 'wrong', tags: ['x'] } }]}
      tools={[{ name: 'search', parameters: { properties: { limit: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } } } }]} />)
    expect(screen.getByText('limit: integer = [wrong]')).toBeInTheDocument()
    expect(screen.getByText(/tags: array<string> =/)).toBeInTheDocument()
    expect(screen.queryByText(/secret-id|tool_call/)).not.toBeInTheDocument()
  })

  it('supports provider function calls and missing schemas on old records', () => {
    render(<ToolCalls showTypes calls={[{ function: { name: 'search', arguments: '{"query":"hello"}' }, id: 'hidden' }]} />)
    expect(screen.getByText('query: 未知 = [hello]')).toBeInTheDocument()
  })

  it('renders only returned content, including Command tool messages', () => {
    const results = [{ content: 'result text', tool_call_id: 'hidden-id', status: 'success', artifact: 'hidden-artifact' }]
    render(<ToolResults results={results} />)
    expect(screen.getByText('result text')).toBeInTheDocument()
    expect(screen.queryByText(/hidden|success/)).not.toBeInTheDocument()
    expect(toolResultContents({ update: { messages: [{ type: 'tool', content: { count: 2 } }, { type: 'ai', content: 'hidden' }] } })).toEqual([{ count: 2 }])
  })
})
