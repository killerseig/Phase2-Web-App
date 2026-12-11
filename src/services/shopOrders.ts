import { collection, query, where } from 'firebase/firestore'
import { subscribeWorkflowQuery, notifyWorkflowWrite } from './workflowSubscriptions'
import type {
  DocumentData,
  Unsubscribe,
} from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { requireFirebaseServices } from '@/firebase'
import {
  createE2EShopOrder,
  getShopOrdersForJob,
  deleteE2EShopOrder,
  isE2EActive,
  sendE2EShopOrderSubmissionEmail,
  subscribeE2EShopOrders,
  updateE2EShopOrder,
} from '@/testing/e2eRuntime'
import type { ShopOrderItemRecord, ShopOrderRecord, ShopOrderStatus } from '@/types/domain'
import { toAppMillis } from '@/utils/dateTime'
import { normalizeError } from '@/utils/normalizeError'
import { sortShopOrderItems } from '@/utils/shopOrders'

export interface CreateShopOrderInput {
  jobId: string
  jobCode: string | null
  jobName: string | null
  foremanUserId: string | null
  foremanName: string | null
  deliveryDate: string | null
}

export interface ShopOrderMetaValues {
  deliveryDate?: string | null
  comments?: string
}

export interface ShopOrderMetaUpdate extends ShopOrderMetaValues {
  baseMeta: ShopOrderMetaValues
}

export interface ShopOrderUpdateInput extends ShopOrderMetaValues {
  baseMeta?: ShopOrderMetaValues
  items?: ShopOrderItemRecord[]
  baseItems?: ShopOrderItemRecord[]
  status?: ShopOrderStatus
}

export interface ShopOrderActor {
  userId: string | null
  displayName: string | null
}

export interface ShopHistoryCursor {
  id: string
  time?: unknown
}

interface ListShopOrdersResponse {
  nextCursor?: ShopHistoryCursor | null
  orders: Array<Record<string, unknown> & { id: string }>
}

function toNullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length ? value.trim() : null
}

function toQuantity(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 1 ? Math.round(value) : null
  }

  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : null
  }

  return null
}

function toPrice(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 100) / 100
  }

  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value.replace(/[$,]/g, ''))
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) / 100 : null
  }

  return null
}

function makeItemId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }

  return `item-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function sanitizeShopOrderItem(item: ShopOrderItemRecord): ShopOrderItemRecord {
  return {
    id: item.id?.trim() || makeItemId(),
    sourceType: item.sourceType === 'custom' ? 'custom' : 'catalog',
    catalogItemId: toNullableText(item.catalogItemId),
    description: item.description.trim(),
    quantity: toQuantity(item.quantity),
    price: toPrice(item.price),
    note: item.note.trim(),
    categoryId: toNullableText(item.categoryId),
    sku: toNullableText(item.sku),
  }
}

function sanitizeShopOrderItems(items: ShopOrderItemRecord[]) {
  return sortShopOrderItems(items
    .map((item) => sanitizeShopOrderItem(item))
    .filter((item) => item.description.length > 0))
}

function normalizeShopOrderItem(data: Record<string, unknown>, index: number): ShopOrderItemRecord {
  return {
    id: typeof data.id === 'string' && data.id.trim().length ? data.id.trim() : `legacy-row-${index}`,
    sourceType: data.sourceType === 'custom' ? 'custom' : 'catalog',
    catalogItemId: toNullableText(data.catalogItemId),
    description: typeof data.description === 'string' ? data.description.trim() : '',
    quantity: toQuantity(data.quantity),
    price: toPrice(data.price),
    note: typeof data.note === 'string' ? data.note.trim() : '',
    categoryId: toNullableText(data.categoryId),
    sku: toNullableText(data.sku),
  }
}

function normalizeShopOrder(id: string, data: DocumentData): ShopOrderRecord {
  const rawItems = Array.isArray(data.items) ? data.items : []

  return {
    id,
    jobId: typeof data.jobId === 'string' ? data.jobId : '',
    jobCode: toNullableText(data.jobCode),
    jobName: toNullableText(data.jobName),
    orderNumber: toNullableText(data.orderNumber),
    orderDate: data.orderDate,
    deliveryDate: toNullableText(data.deliveryDate),
    status: data.status === 'submitted' ? 'submitted' : 'draft',
    comments: typeof data.comments === 'string' ? data.comments.trim() : '',
    foremanUserId: toNullableText(data.foremanUserId),
    foremanName: toNullableText(data.foremanName),
    items: sortShopOrderItems(rawItems
      .map((item, index) => (item && typeof item === 'object' ? normalizeShopOrderItem(item as Record<string, unknown>, index) : null))
      .filter((item): item is ShopOrderItemRecord => item !== null && item.description.length > 0)),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    submittedAt: data.submittedAt,
  }
}

function getOrderSortTimestamp(order: ShopOrderRecord) {
  return toAppMillis(order.submittedAt) || toAppMillis(order.updatedAt) || toAppMillis(order.createdAt)
}

export function sortOrders(orders: ShopOrderRecord[]) {
  return orders
    .slice()
    .sort((left, right) => {
      const rightTimestamp = getOrderSortTimestamp(right)
      const leftTimestamp = getOrderSortTimestamp(left)
      if (rightTimestamp !== leftTimestamp) return rightTimestamp - leftTimestamp

      return right.id.localeCompare(left.id)
    })
}

async function fetchShopOrderPage(jobId: string, scope: 'drafts' | 'history' | 'legacy', cursor: ShopHistoryCursor | null = null) {
  const { functions } = requireFirebaseServices()
  const callable = httpsCallable<{ jobId: string; scope: string; cursor: ShopHistoryCursor | null }, ListShopOrdersResponse>(
    functions, 'listShopOrdersForCurrentUser',
  )
  const result = await callable({ jobId, scope, cursor })
  return {
    orders: sortOrders(result.data.orders.map(order => normalizeShopOrder(order.id, order))),
    nextCursor: result.data.nextCursor ?? null,
  }
}

export async function fetchShopOrderHistory(jobId: string, scope: 'history' | 'legacy', cursor: ShopHistoryCursor | null) {
  if (isE2EActive()) {
    const rows = getShopOrdersForJob(jobId).filter(order => scope === 'history' && order.status === 'submitted')
    const start = cursor ? rows.findIndex(order => order.id === cursor.id) + 1 : 0
    const orders = rows.slice(start, start + 25)
    return { orders, nextCursor: start + 25 < rows.length ? { id: orders[24]!.id } : null }
  }
  return fetchShopOrderPage(jobId, scope, cursor)
}

export async function fetchSubmittedShopOrder(jobId: string, id: string) {
  if (isE2EActive()) return getShopOrdersForJob(jobId).find(order => order.id === id)
  const { functions } = requireFirebaseServices()
  const read = httpsCallable<{ jobId: string; scope: string; id: string }, ListShopOrdersResponse>(functions, 'listShopOrdersForCurrentUser')
  const { data } = await read({ jobId, scope: 'submittedOrder', id })
  const order = data.orders[0]
  return order && normalizeShopOrder(order.id, order)
}

export function subscribeShopOrders(
  jobId: string,
  onUpdate: (orders: ShopOrderRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  if (isE2EActive()) {
    return subscribeE2EShopOrders(jobId, rows => onUpdate(rows.filter(order => order.status === 'draft')))
  }

  const { db } = requireFirebaseServices()
  return subscribeWorkflowQuery(
    'shopOrders',
    query(collection(db, 'shopOrders'), where('jobId', '==', jobId), where('status', '==', 'draft')),
    (docs) => sortOrders(docs.map((doc) => normalizeShopOrder(doc.id, doc.data()))),
    async () => (await fetchShopOrderPage(jobId, 'drafts')).orders,
    onUpdate,
    onError,
  )
}

export async function createShopOrderRecord(input: CreateShopOrderInput): Promise<string> {
  try {
    if (isE2EActive()) {
      return await createE2EShopOrder(input)
    }

    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<CreateShopOrderInput, { id: string }>(
      functions,
      'createShopOrderRecordCallable',
    )

    const result = await callable(input)
    const id = String(result.data?.id || '').trim()
    if (!id) {
      throw new Error('Shop order did not return an id.')
    }

    notifyWorkflowWrite('shopOrders')
    return id
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to create shop order.'))
  }
}

export async function updateShopOrderRecord(
  orderId: string,
  input: ShopOrderUpdateInput,
  actor?: ShopOrderActor,
): Promise<void> {
  try {
    if (isE2EActive()) {
      await updateE2EShopOrder(orderId, input, actor)
      return
    }

    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      {
        orderId: string
        deliveryDate?: string | null
        comments?: string
        baseMeta?: ShopOrderMetaValues
        baseItems?: ShopOrderItemRecord[]
        items?: ShopOrderItemRecord[]
        status?: ShopOrderStatus
        actor?: ShopOrderActor
      },
      { success: boolean }
    >(functions, 'updateShopOrderRecordCallable')

    await callable({
      orderId,
      ...(input.baseMeta ? { baseMeta: input.baseMeta } : {}),
      ...('deliveryDate' in input ? { deliveryDate: input.deliveryDate } : {}),
      ...('comments' in input ? { comments: input.comments } : {}),
      ...(input.baseItems ? { baseItems: sanitizeShopOrderItems(input.baseItems) } : {}),
      ...('items' in input && input.items ? { items: sanitizeShopOrderItems(input.items) } : {}),
      ...('status' in input && input.status ? { status: input.status } : {}),
      ...(actor ? { actor } : {}),
    })
    notifyWorkflowWrite('shopOrders')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to update shop order.'))
  }
}

export async function deleteShopOrderRecord(orderId: string): Promise<void> {
  try {
    if (isE2EActive()) {
      await deleteE2EShopOrder(orderId)
      return
    }

    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<{ orderId: string }, { success: boolean }>(
      functions,
      'deleteShopOrderRecordCallable',
    )
    await callable({ orderId })
    notifyWorkflowWrite('shopOrders')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to delete shop order.'))
  }
}

export async function sendShopOrderSubmissionEmail(jobId: string, shopOrderId: string): Promise<void> {
  try {
    if (isE2EActive()) {
      await sendE2EShopOrderSubmissionEmail()
      return
    }

    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      { jobId: string; shopOrderId: string },
      { success: boolean; message?: string }
    >(functions, 'sendShopOrderEmail')

    await callable({ jobId, shopOrderId })
  } catch (error) {
    throw new Error(normalizeError(error, 'Shop order was submitted, but the email could not be sent.'))
  }
}
