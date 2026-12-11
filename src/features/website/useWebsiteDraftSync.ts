import { onScopeDispose, ref, watch, type Ref } from 'vue'

export function useWebsiteDraftSync<T extends { version: number }>(options: {
  scope: () => string
  snapshot: Ref<string>
  version: Ref<number>
  ready: () => boolean
  dirty: () => boolean
  blocked: () => boolean
  subscribe: (changed: (version: number) => void, failed: () => void) => () => void
  load: () => Promise<T>
  apply: (state: T) => void
}) {
  const newerVersion = ref<number | null>(null)
  const checking = ref(false)
  let generation = 0
  let disposed = false
  let unsubscribe: (() => void) | undefined
  let pending: Promise<void> | undefined

  function available() {
    return !disposed && !!options.scope() && options.ready() && navigator.onLine &&
      document.visibilityState === 'visible'
  }

  function check(): Promise<void> {
    if (pending) return pending
    if (!available() || newerVersion.value === null || options.dirty() || options.blocked()) {
      return Promise.resolve()
    }
    const session = generation
    const snapshot = options.snapshot.value
    const baseVersion = options.version.value
    const target = newerVersion.value
    checking.value = true
    const request = Promise.resolve().then(async () => {
      if (!available() || session !== generation || target <= options.version.value) return
      const state = await options.load()
      if (!available() || session !== generation || options.dirty() || options.blocked() ||
          snapshot !== options.snapshot.value || baseVersion !== options.version.value ||
          !Number.isSafeInteger(state.version) || state.version < (newerVersion.value ?? target)) return
      options.apply(state)
    }).catch(() => {
      // Keep the notification available for an explicit reload or the next foreground event.
    }).finally(() => {
      if (pending !== request) return
      pending = undefined
      checking.value = false
      if (newerVersion.value !== null && newerVersion.value > target) void check()
    })
    pending = request
    return request
  }

  function resume() {
    if (!available()) return
    if (!unsubscribe) {
      const session = generation
      unsubscribe = options.subscribe(version => {
        if (session !== generation || !Number.isSafeInteger(version) ||
            version <= Math.max(options.version.value, newerVersion.value ?? 0)) return
        newerVersion.value = version
        void check()
      }, () => {
        if (session === generation) unsubscribe = undefined
      })
    }
    void check()
  }

  function reset() {
    generation++
    unsubscribe?.()
    unsubscribe = undefined
    pending = undefined
    checking.value = false
    newerVersion.value = null
  }
  const stopScope = watch(options.scope, reset, { flush: 'sync' })
  const stopReady = watch([options.scope, options.ready], resume, { immediate: true })
  const stopVersion = watch(options.version, value => {
    if (newerVersion.value !== null && value >= newerVersion.value) newerVersion.value = null
  }, { flush: 'sync' })
  window.addEventListener('focus', resume)
  window.addEventListener('online', resume)
  document.addEventListener('visibilitychange', resume)
  function stop() {
    disposed = true
    reset()
    stopScope()
    stopReady()
    stopVersion()
    window.removeEventListener('focus', resume)
    window.removeEventListener('online', resume)
    document.removeEventListener('visibilitychange', resume)
  }
  onScopeDispose(stop)
  return { newerVersion, checking, check, stop }
}
