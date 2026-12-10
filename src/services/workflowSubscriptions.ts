import { onSnapshot, type Query, type QueryDocumentSnapshot } from 'firebase/firestore'

type Workflow = 'timecards' | 'dailyLogs' | 'shopOrders'
const saved = new EventTarget()

export function notifyWorkflowWrite(workflow: Workflow) {
  saved.dispatchEvent(new Event(workflow))
}

/** Existing callable access also supports older job assignments and role spellings. */
export function subscribeWorkflowQuery<T>(
  workflow: Workflow,
  query: Query,
  decode: (docs: QueryDocumentSnapshot[]) => T[],
  readViaCallable: () => Promise<T[]>,
  onUpdate: (items: T[]) => void,
  onError?: (error: unknown) => void,
) {
  let active = true
  let generation = 0
  async function refresh() {
    const request = ++generation
    try {
      const rows = await readViaCallable()
      if (active && request === generation) onUpdate(rows)
    } catch (error) {
      if (active && request === generation) {
        onUpdate([])
        onError?.(error)
      }
    }
  }
  const stop = onSnapshot(query, { includeMetadataChanges: true }, (snapshot) => {
    if (active && !snapshot.metadata.fromCache) onUpdate(decode(snapshot.docs))
  }, (error) => {
    if (!active) return
    if (error.code !== 'permission-denied' && error.code !== 'failed-precondition') {
      onError?.(error)
      return
    }
    saved.addEventListener(workflow, refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    void refresh()
  })
  return () => {
    active = false
    stop()
    saved.removeEventListener(workflow, refresh)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', refresh)
  }
}
