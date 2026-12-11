import type { DocumentData } from 'firebase-admin/firestore'
import { serializeFirestoreRecord } from './utils'
import { queueFieldSubmission } from './fieldSubmissionQueue'
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type DocumentSnapshot,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore'
import { HttpsError, onCall } from 'firebase-functions/v2/https'
import {
  type CurrentFunctionUser,
  buildCurrentFunctionUser,
  currentFunctionUserHasAnyRole,
} from './roleAccess'
import { canWriteFieldWorkflowForJob, type FieldWorkflowWriteAction } from './fieldWorkflowAccess'
import { getJobDetails } from './firestoreService'
import { isFunctionShopJob } from './jobIdentity'
import { db } from './runtime'

type ShopOrderStatus = 'draft' | 'submitted'

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function textOrNull(value: unknown) {
  const normalized = text(value)
  return normalized || null
}

function toStatus(value: unknown): ShopOrderStatus {
  return value === 'submitted' ? 'submitted' : 'draft'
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
  return `item-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

const shopOrderItemCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

function sanitizeItem(item: DocumentData) {
  return {
    id: text(item?.id) || makeItemId(),
    sourceType: text(item?.sourceType) === 'custom' ? 'custom' : 'catalog',
    catalogItemId: textOrNull(item?.catalogItemId),
    description: text(item?.description),
    quantity: toQuantity(item?.quantity),
    price: toPrice(item?.price),
    note: text(item?.note),
    categoryId: textOrNull(item?.categoryId),
    sku: textOrNull(item?.sku),
  }
}

function getShopOrderItemDisplayName(item: DocumentData) {
  const description = text(item?.description) || 'Untitled Item'
  if (text(item?.sourceType) !== 'catalog') return description

  return description
    .split(' / ')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .at(-1) || description
}

function sortShopOrderItems<T extends { description: string; id?: string; sourceType?: string }>(items: T[]) {
  return items.slice().sort((left, right) => {
    const displayComparison = shopOrderItemCollator.compare(
      getShopOrderItemDisplayName(left),
      getShopOrderItemDisplayName(right),
    )
    if (displayComparison !== 0) return displayComparison

    const descriptionComparison = shopOrderItemCollator.compare(text(left.description), text(right.description))
    if (descriptionComparison !== 0) return descriptionComparison

    return text(left.id).localeCompare(text(right.id))
  })
}

// Apply only this editor's item changes. Other items may have changed on another device.
function mergeOrderItems(stored: unknown[], before: unknown[], after: unknown[]) {
  function byId(items: unknown[]) {
    const rows = items.map((value, index) => {
      const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
      return sanitizeItem({ ...item, id: text(item.id) || `legacy-row-${index}` })
    }).filter(item => item.description)
    const indexed = new Map(rows.map(row => [row.id, row]))
    if (indexed.size !== rows.length) throw new HttpsError('failed-precondition', 'This order contains duplicate item IDs and needs review.')
    return indexed
  }
  const current = byId(stored)
  const base = byId(before)
  const next = byId(after)
  for (const id of new Set([...base.keys(), ...next.keys()])) {
    const original = JSON.stringify(base.get(id))
    const desired = JSON.stringify(next.get(id))
    if (original === desired) continue
    const saved = JSON.stringify(current.get(id))
    if (desired === saved) continue
    if (original !== saved) throw new HttpsError('failed-precondition', 'Someone else changed this order item. Reopen the order and reapply your change.')
    const item = next.get(id)
    if (item) current.set(id, item)
    else current.delete(id)
  }
  return sortShopOrderItems([...current.values()])
}

async function getAuthorizedUser(uid: string): Promise<CurrentFunctionUser> {
  const userSnap = await db.collection('users').doc(uid).get()
  if (!userSnap.exists) {
    throw new HttpsError('failed-precondition', 'Your user profile was not found.')
  }

  const data = userSnap.data() || {}
  const user = buildCurrentFunctionUser(uid, data)

  if (!user.active) {
    throw new HttpsError('permission-denied', 'Your account is inactive.')
  }

  if (!currentFunctionUserHasAnyRole(user, ['admin', 'foreman', 'shop-foreman', 'project-manager'])) {
    throw new HttpsError('permission-denied', 'Your account does not have access to shop orders.')
  }

  return user
}

async function getAuthorizedReader(uid: string): Promise<CurrentFunctionUser> {
  const userSnap = await db.collection('users').doc(uid).get()
  if (!userSnap.exists) {
    throw new HttpsError('failed-precondition', 'Your user profile was not found.')
  }

  const data = userSnap.data() || {}
  const user = buildCurrentFunctionUser(uid, data)

  if (!user.active) {
    throw new HttpsError('permission-denied', 'Your account is inactive.')
  }

  if (!currentFunctionUserHasAnyRole(user, ['admin', 'foreman', 'shop-foreman', 'project-manager'])) {
    throw new HttpsError('permission-denied', 'Your account does not have access to shop orders.')
  }

  return user
}

function canReadJobShopOrders(
  user: CurrentFunctionUser,
  jobId: string,
  jobDetails: Awaited<ReturnType<typeof getJobDetails>>,
) {
  if (user.role === 'admin') return true

  const assignedJobIds = new Set(user.assignedJobIds)
  if ((jobDetails?.assignedForemanIds ?? []).includes(user.uid)) {
    assignedJobIds.add(jobId)
  }

  if (assignedJobIds.has(jobId)) return true
  return user.role === 'shop-foreman' && isFunctionShopJob(jobDetails)
}

function assertCanWriteJob(
  user: CurrentFunctionUser,
  jobId: string,
  jobDetails: Awaited<ReturnType<typeof getJobDetails>>,
  action: FieldWorkflowWriteAction,
) {
  if (canWriteFieldWorkflowForJob(user, jobId, jobDetails, action)) return
  throw new HttpsError('permission-denied', 'You are not assigned to this job.')
}

async function getShopOrderDoc(orderId: string) {
  const orderRef = db.collection('shopOrders').doc(orderId)
  const orderSnap = await orderRef.get()
  if (!orderSnap.exists) {
    throw new HttpsError('not-found', 'Shop order not found.')
  }

  const order = orderSnap.data() || {}
  const jobId = text(order.jobId)
  if (!jobId) {
    throw new HttpsError('failed-precondition', 'Shop order is missing its job assignment.')
  }

  return { orderRef, orderSnap, order, jobId }
}

function normalizeOrderForResponse(doc: QueryDocumentSnapshot | DocumentSnapshot) {
  return {
    id: doc.id,
    ...serializeFirestoreRecord(doc.data() || {}),
  }
}

function getOrderSortTimestamp(order: DocumentData) {
  const submitted = Date.parse(text(order?.submittedAt))
  if (Number.isFinite(submitted)) return submitted

  const updated = Date.parse(text(order?.updatedAt))
  if (Number.isFinite(updated)) return updated

  const created = Date.parse(text(order?.createdAt))
  return Number.isFinite(created) ? created : 0
}

function sortOrderResponses(orders: DocumentData[]) {
  return orders.slice().sort((left, right) => (
    getOrderSortTimestamp(right) - getOrderSortTimestamp(left)
    || text(right.id).localeCompare(text(left.id))
  ))
}

export const listShopOrdersForCurrentUser = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const jobId = text(request.data?.jobId)
  if (!jobId || jobId.includes('/')) {
    throw new HttpsError('invalid-argument', 'jobId is required.')
  }

  const user = await getAuthorizedReader(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  if (!canReadJobShopOrders(user, jobId, jobDetails)) {
    throw new HttpsError('permission-denied', 'Your account does not have access to this job shop order workspace.')
  }

  const jobOrders = db.collection('shopOrders').where('jobId', '==', jobId)
  const scope = request.data?.scope
  if (scope === 'submittedOrder') {
    const id = text(request.data?.id)
    if (!id || id.includes('/')) throw new HttpsError('invalid-argument', 'Invalid shop order.')
    const order = await db.collection('shopOrders').doc(id).get()
    return { orders: order.exists && order.get('jobId') === jobId && order.get('status') === 'submitted'
      ? [normalizeOrderForResponse(order as QueryDocumentSnapshot)] : [] }
  }
  if (!scope || scope === 'drafts') {
    const drafts = await jobOrders.where('status', '==', 'draft').get()
    if (scope === 'drafts') return { orders: sortOrderResponses(drafts.docs.map(normalizeOrderForResponse)) }
    // Old clients have a single list and cannot request additional pages.
    const recent = await jobOrders.where('status', '==', 'submitted').orderBy('submittedAt', 'desc').limit(25).get()
    return { orders: sortOrderResponses([...drafts.docs, ...recent.docs].map(normalizeOrderForResponse)) }
  }
  if (scope !== 'history' && scope !== 'legacy') throw new HttpsError('invalid-argument', 'Invalid order list.')
  const pageSize = 25
  const cursor = request.data?.cursor
  let page = scope === 'legacy' ? jobOrders.orderBy(FieldPath.documentId())
    : jobOrders.where('status', '==', 'submitted').orderBy('submittedAt', 'desc').orderBy(FieldPath.documentId(), 'desc')
  if (cursor) {
    if (typeof cursor.id !== 'string' || !cursor.id || cursor.id.includes('/')) {
      throw new HttpsError('invalid-argument', 'Invalid order history cursor.')
    }
    if (scope === 'legacy') page = page.startAfter(cursor.id)
    else {
      const value = cursor.time
      const time = value && typeof value === 'object' ? new Timestamp(value.seconds, value.nanoseconds) : value
      page = page.startAfter(time, cursor.id)
    }
  }
  const rows = (await page.limit(pageSize + 1).get()).docs
  const visible = rows.slice(0, pageSize)
  const last = visible.at(-1)
  const time = last?.get('submittedAt')
  const nextCursor = rows.length > pageSize && last
    ? { id: last.id, time: time instanceof Timestamp ? { seconds: time.seconds, nanoseconds: time.nanoseconds } : time ?? null }
    : null
  // Firestore omits records missing the ordered field. Offer those older formats on demand.
  const matching = scope === 'legacy' ? visible.filter(doc =>
    doc.get('status') !== 'draft' && (doc.get('status') !== 'submitted' || doc.get('submittedAt') === undefined)) : visible
  return { orders: matching.map(normalizeOrderForResponse), nextCursor }
})

export const createShopOrderRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const jobId = text(request.data?.jobId)
  if (!jobId) throw new HttpsError('invalid-argument', 'jobId is required')

  const user = await getAuthorizedUser(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  assertCanWriteJob(user, jobId, jobDetails, 'create')

  const created = await db.collection('shopOrders').add({
    jobId,
    jobCode: textOrNull(request.data?.jobCode),
    jobName: textOrNull(request.data?.jobName),
    deliveryDate: textOrNull(request.data?.deliveryDate),
    status: 'draft',
    comments: '',
    foremanUserId: request.auth.uid,
    foremanName: user.displayName,
    createdByUserId: request.auth.uid,
    updatedByUserId: request.auth.uid,
    submittedByUserId: null,
    items: [],
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    submittedAt: null,
  })

  return { id: created.id }
})

export const updateShopOrderRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const orderId = text(request.data?.orderId)
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId is required')

  const { orderRef, jobId } = await getShopOrderDoc(orderId)
  const user = await getAuthorizedUser(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  const writeAction: FieldWorkflowWriteAction = (
    'status' in request.data && toStatus(request.data?.status) === 'submitted'
  ) ? 'submit' : 'edit-draft'
  assertCanWriteJob(user, jobId, jobDetails, writeAction)

  return db.runTransaction(async tx => {
    const snapshot = await tx.get(orderRef)
    if (!snapshot.exists) throw new HttpsError('not-found', 'Shop order not found.')
    const order = snapshot.data()!
    if (toStatus(order.status) === 'submitted' && user.role !== 'admin') {
      throw new HttpsError('failed-precondition', 'Submitted shop orders cannot be changed by field users.')
    }

    const payload: Record<string, unknown> = {}

    if (order.status !== 'draft' && order.status !== 'submitted') payload.status = 'draft'
    for (const field of ['deliveryDate', 'comments'] as const) {
      if (!(field in request.data)) continue
      const normalize = field === 'deliveryDate' ? textOrNull : text
      const value = normalize(request.data[field])
      const current = normalize(order[field])
      if (current === value) continue
      const base = request.data.baseMeta
      if (!base || typeof base !== 'object' || !Object.prototype.hasOwnProperty.call(base, field)) {
        throw new HttpsError('failed-precondition', 'Refresh this tab before editing order details.')
      }
      if (normalize(base[field]) !== current) {
        const label = field === 'comments' ? 'comments' : 'delivery date'
        throw new HttpsError('aborted', `Another person changed the ${label}. Copy your edit, then refresh to review their change.`)
      }
      payload[field] = value
    }

    if ('items' in request.data) {
      if (!Array.isArray(request.data.items) || !Array.isArray(request.data.baseItems)) {
        throw new HttpsError('failed-precondition', 'Refresh this tab before editing order items.')
      }
      payload.items = mergeOrderItems(order.items || [], request.data.baseItems, request.data.items)
    }

    if ('status' in request.data && request.data?.status) {
      const status = toStatus(request.data.status)
      payload.status = status

      if (status === 'submitted') {
        payload.submittedAt = FieldValue.serverTimestamp()
        payload.submittedByUserId = user.uid
        payload.submittedByName = user.displayName
        if (order.status !== 'submitted') await queueFieldSubmission(tx, 'shopOrder', orderId, jobId, user.uid)
      }
    }

    if (Object.keys(payload).length) {
      tx.update(orderRef, { ...payload, updatedAt: FieldValue.serverTimestamp(), updatedByUserId: user.uid })
    }
    return { success: true }
  })
})

export const deleteShopOrderRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const orderId = text(request.data?.orderId)
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId is required')

  const { orderRef, order, jobId } = await getShopOrderDoc(orderId)
  const user = await getAuthorizedUser(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  assertCanWriteJob(user, jobId, jobDetails, 'edit-draft')

  if (toStatus(order.status) === 'submitted' && user.role !== 'admin') {
    throw new HttpsError('failed-precondition', 'Submitted shop orders cannot be deleted by field users.')
  }

  await orderRef.delete()
  return { success: true }
})
