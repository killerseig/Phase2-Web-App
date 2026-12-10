import type { Unsubscribe } from 'firebase/firestore'
import { afterEach, expect, it, vi } from 'vitest'
import { onSnapshot, type Query } from 'firebase/firestore'
import { notifyWorkflowWrite, subscribeWorkflowQuery } from './workflowSubscriptions'

vi.mock('firebase/firestore', () => ({ onSnapshot: vi.fn<typeof import("firebase/firestore")["onSnapshot"]>() }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

it('keeps an unchanged open page idle, receives server changes, and detaches on navigation', () => {
  vi.useFakeTimers()
  const detach = vi.fn<(...args: unknown[]) => unknown>()
  vi.mocked(onSnapshot).mockReturnValue(detach)
  const read = vi.fn<() => Promise<string[]>>(), update = vi.fn<(ids: string[]) => void>()
  const stop = subscribeWorkflowQuery('dailyLogs', {} as Query, docs => docs.map(d => d.id), read, update)
  const event = (vi.mocked(onSnapshot).mock.calls[0] as unknown[])[2] as (snapshot: unknown) => void
  event({ metadata: { fromCache: true }, docs: [] })
  expect(update).not.toHaveBeenCalled()
  event({ metadata: { fromCache: false }, docs: [{ id: 'a' }] })
  vi.advanceTimersByTime(600_000)
  notifyWorkflowWrite('dailyLogs')
  expect(read).not.toHaveBeenCalled()
  expect(update).toHaveBeenCalledExactlyOnceWith(['a'])
  event({ metadata: { fromCache: false }, docs: [{ id: 'b' }] })
  expect(update).toHaveBeenLastCalledWith(['b'])
  stop()
  expect(detach).toHaveBeenCalledOnce()
  event({ metadata: { fromCache: false }, docs: [] })
  expect(update).toHaveBeenCalledTimes(2)
})

it('refreshes a callable-only assignment after saves and ignores an old response after navigation', async () => {
  vi.mocked(onSnapshot).mockReturnValue(vi.fn<Unsubscribe>())
  let finish!: (rows: string[]) => void
  const read = vi.fn<() => Promise<string[]>>()
  read.mockResolvedValueOnce(['first']).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const update = vi.fn<(ids: string[]) => void>()
  const stop = subscribeWorkflowQuery('shopOrders', {} as Query, () => [], read, update)
  const denied = (vi.mocked(onSnapshot).mock.calls[0] as unknown[])[3] as (reason: unknown) => void
  denied({ code: 'permission-denied' })
  await Promise.resolve()
  expect(update).toHaveBeenCalledExactlyOnceWith(['first'])
  notifyWorkflowWrite('dailyLogs')
  expect(read).toHaveBeenCalledTimes(1)
  notifyWorkflowWrite('shopOrders')
  stop()
  finish(['stale'])
  await Promise.resolve()
  window.dispatchEvent(new Event('focus'))
  expect(read).toHaveBeenCalledTimes(2)
  expect(update).toHaveBeenCalledTimes(1)
})
