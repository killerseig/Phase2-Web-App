import { computed, ref } from 'vue'
import { useSubscribedRecords } from '@/composables/useSubscribedRecords'
import { fetchShopOrderHistory, fetchSubmittedShopOrder, sortOrders, subscribeShopOrders, type ShopHistoryCursor } from '@/services/shopOrders'
import type { ShopOrderRecord } from '@/types/domain'
import type { ReadonlyRef } from '@/types/reactivity'
import { normalizeError } from '@/utils/normalizeError'
import { replaceRecordById } from '@/utils/optimisticRecords'

export function useShopOrderRecords({ jobId }: { jobId: ReadonlyRef<string> }) {
  const history = ref<ShopOrderRecord[]>([])
  const historyLoading = ref(false)
  const historyStage = ref<'initial' | 'more' | 'legacy' | 'legacyMore' | 'done'>('initial')
  let cursor: ShopHistoryCursor | null = null
  let generation = 0

  const drafts = useSubscribedRecords<ShopOrderRecord>((onUpdate, onError) =>
    jobId.value ? subscribeShopOrders(jobId.value, onUpdate, onError) : () => {}, {
    errorMessage: 'Failed to load shop orders.',
  })
  const orders = computed(() => {
    if (!history.value.length) return drafts.records.value
    const merged = new Map(drafts.records.value.map(order => [order.id, order]))
    for (const order of history.value) {
      if (!merged.has(order.id) || order.status === 'submitted') merged.set(order.id, order)
    }
    return sortOrders([...merged.values()])
  })

  function stopOrdersSubscription() {
    generation++
    drafts.stop()
  }

  function startOrdersSubscription() {
    stopOrdersSubscription()
    drafts.records.value = []
    history.value = []
    cursor = null
    historyLoading.value = false
    historyStage.value = 'initial'
    drafts.start()
  }

  async function loadOrderHistory() {
    if (historyLoading.value || !jobId.value || historyStage.value === 'done') return
    const current = generation
    const legacy = historyStage.value === 'legacy' || historyStage.value === 'legacyMore'
    historyLoading.value = true
    drafts.error.value = ''
    try {
      const page = await fetchShopOrderHistory(jobId.value, legacy ? 'legacy' : 'history', cursor)
      if (generation !== current) return
      const merged = new Map(history.value.map(order => [order.id, order]))
      for (const order of page.orders) merged.set(order.id, order)
      history.value = [...merged.values()]
      cursor = page.nextCursor
      historyStage.value = cursor ? (legacy ? 'legacyMore' : 'more') : (legacy ? 'done' : 'legacy')
    } catch (error) {
      if (generation === current) drafts.error.value = normalizeError(error, 'Could not load order history.')
    } finally {
      if (generation === current) historyLoading.value = false
    }
  }

  async function rememberSubmittedOrder(order: ShopOrderRecord) {
    if (order.jobId !== jobId.value) return
    const current = generation
    history.value = [...history.value.filter(row => row.id !== order.id), { ...order, status: 'submitted' }]
    try {
      const saved = await fetchSubmittedShopOrder(order.jobId, order.id)
      if (saved && generation === current) history.value = replaceRecordById(history.value, saved)
    } catch (error) {
      if (generation === current) drafts.error.value = normalizeError(error, 'Submitted. Order details could not be refreshed.')
    }
  }

  function replaceOrderLocally(order: ShopOrderRecord) {
    drafts.records.value = replaceRecordById(drafts.records.value, order)
    history.value = replaceRecordById(history.value, order)
  }

  return {
    orders, ordersError: drafts.error, ordersLoading: drafts.loading, replaceOrderLocally,
    startOrdersSubscription, stopOrdersSubscription, historyStage, historyLoading, loadOrderHistory, rememberSubmittedOrder,
  }
}
