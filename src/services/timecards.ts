import { useAuthStore } from '@/stores/auth'
import { subscribeWorkflowQuery, notifyWorkflowWrite } from './workflowSubscriptions'
import {
  collection,
  query,
  where,
  onSnapshot,
  type DocumentData,
  type Unsubscribe,
} from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { requireFirebaseServices } from '@/firebase'
import {
  DEFAULT_TIMECARD_BURDEN,
  buildCardDisplayName,
  buildEmployeeCard,
  getWeekStartFromSaturday,
  recalculateCardTotals,
  type TimecardEmployeeSeed,
} from '@/features/timecards/workbook'
import type {
  TimecardCardRecord,
  TimecardWeekRecord,
  TimecardWeekStatus,
} from '@/types/domain'
import {
  createE2ETimecardCard,
  deleteE2ETimecardCard,
  deleteE2ETimecardWeek,
  ensureE2ETimecardWeek,
  isE2EActive,
  reopenE2ETimecardWeek,
  subscribeE2EAllTimecardWeeks,
  subscribeE2ETimecardCards,
  subscribeE2ETimecardWeeks,
  submitE2ETimecardWeek,
  updateE2ETimecardCard,
} from '@/testing/e2eRuntime'
import { normalizeError } from '@/utils/normalizeError'

export interface EnsureTimecardWeekInput {
  jobId: string
  jobCode: string | null
  jobName: string | null
  ownerForemanUserId: string | null
  ownerForemanName: string | null
  weekEndDate: string
}

export interface TimecardWeekActor {
  userId: string | null
  displayName: string | null
}

export interface SubmitTimecardWeekResult {
  success: boolean
  emailSent: boolean
  emailMessage: string
}

export type TimecardWeekSubscriptionStatus = Extract<TimecardWeekStatus, 'submitted'>

interface ListTimecardWeeksInput {
  jobId: string
  ownerForemanUserId: string | null
  statusFilter: TimecardWeekSubscriptionStatus | null
}

interface ListTimecardWeeksResponse {
  weeks: Array<Record<string, unknown> & { id: string }>
}

interface ListTimecardCardsResponse {
  cards: Array<Record<string, unknown> & { id: string }>
}

function toNullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length ? value.trim() : null
}

function toSafeStatus(value: unknown): TimecardWeekStatus {
  return value === 'submitted' ? 'submitted' : 'draft'
}

function toSafeNumber(value: unknown) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return 0
  return Math.max(0, parsed)
}

function normalizeWeek(id: string, data: DocumentData): TimecardWeekRecord {
  return {
    id,
    jobId: typeof data.jobId === 'string' ? data.jobId : '',
    jobCode: toNullableText(data.jobCode),
    jobName: toNullableText(data.jobName),
    ownerForemanUserId: toNullableText(data.ownerForemanUserId),
    ownerForemanName: toNullableText(data.ownerForemanName),
    weekStartDate: typeof data.weekStartDate === 'string' ? data.weekStartDate : '',
    weekEndDate: typeof data.weekEndDate === 'string' ? data.weekEndDate : '',
    status: toSafeStatus(data.status),
    employeeCardCount: toSafeNumber(data.employeeCardCount),
    submittedAt: data.submittedAt,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

export function normalizeTimecardCardData(
  id: string,
  data: DocumentData,
  weekStartDate: string,
  burden = DEFAULT_TIMECARD_BURDEN,
): TimecardCardRecord {
  const timestamp = data.updatedAt
  const millis = typeof timestamp?.toMillis === 'function' ? Math.floor(timestamp.toMillis()) : Date.parse(timestamp)
  const normalized: TimecardCardRecord = {
    id,
    editVersion: data.editVersion || `legacy-${Number.isFinite(millis) ? millis : 0}`,
    sourceType: data.sourceType === 'custom' ? 'custom' : 'employee',
    employeeId: toNullableText(data.employeeId),
    firstName: typeof data.firstName === 'string' ? data.firstName : '',
    lastName: typeof data.lastName === 'string' ? data.lastName : '',
    fullName: typeof data.fullName === 'string' ? data.fullName : '',
    employeeNumber: typeof data.employeeNumber === 'string' ? data.employeeNumber : '',
    occupation: typeof data.occupation === 'string' ? data.occupation : '',
    wageRate: data.wageRate == null ? null : toSafeNumber(data.wageRate),
    isContractor: data.isContractor === true,
    sortIndex: toSafeNumber(data.sortIndex),
    lines: Array.isArray(data.lines) ? data.lines : [],
    footerJobOrGl: typeof data.footerJobOrGl === 'string' ? data.footerJobOrGl : '',
    footerAccount: typeof data.footerAccount === 'string' ? data.footerAccount : '',
    footerOffice: typeof data.footerOffice === 'string' ? data.footerOffice : '',
    footerAmount: typeof data.footerAmount === 'string' ? data.footerAmount : '',
    footerSecondJobOrGl: typeof data.footerSecondJobOrGl === 'string' ? data.footerSecondJobOrGl : '',
    footerSecondAccount: typeof data.footerSecondAccount === 'string' ? data.footerSecondAccount : '',
    footerSecondOffice: typeof data.footerSecondOffice === 'string' ? data.footerSecondOffice : '',
    footerSecondAmount: typeof data.footerSecondAmount === 'string' ? data.footerSecondAmount : '',
    notes: typeof data.notes === 'string' ? data.notes : '',
    regularHoursOverride: data.regularHoursOverride == null ? null : toSafeNumber(data.regularHoursOverride),
    overtimeHoursOverride: data.overtimeHoursOverride == null ? null : toSafeNumber(data.overtimeHoursOverride),
    totals: {
      hoursByDay: Array.isArray(data.totals?.hoursByDay) ? data.totals.hoursByDay.map((entry: unknown) => toSafeNumber(entry)) : Array(7).fill(0),
      productionByDay: Array.isArray(data.totals?.productionByDay) ? data.totals.productionByDay.map((entry: unknown) => toSafeNumber(entry)) : Array(7).fill(0),
      hoursTotal: toSafeNumber(data.totals?.hoursTotal),
      productionTotal: toSafeNumber(data.totals?.productionTotal),
      lineTotal: toSafeNumber(data.totals?.lineTotal),
    },
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }

  recalculateCardTotals(normalized, weekStartDate, burden)
  normalized.fullName = buildCardDisplayName(normalized)
  return normalized
}

function sortWeeks(weeks: TimecardWeekRecord[]) {
  return weeks.slice().sort((left, right) => (
    right.weekEndDate.localeCompare(left.weekEndDate)
    || Number(right.status === 'submitted') - Number(left.status === 'submitted')
    || Number(right.employeeCardCount ?? 0) - Number(left.employeeCardCount ?? 0)
    || right.id.localeCompare(left.id)
  ))
}

function sortCards(cards: TimecardCardRecord[]) {
  return cards.slice().sort((left, right) => (
    left.sortIndex - right.sortIndex
    || buildCardDisplayName(left).localeCompare(buildCardDisplayName(right))
    || left.id.localeCompare(right.id)
  ))
}

async function fetchTimecardWeeksViaCallable(
  jobId: string,
  ownerForemanUserId: string | null,
  statusFilter: TimecardWeekSubscriptionStatus | null,
) {
  const { functions } = requireFirebaseServices()
  const callable = httpsCallable<ListTimecardWeeksInput, ListTimecardWeeksResponse>(
    functions,
    'listTimecardWeeksForCurrentUser',
  )
  const result = await callable({
    jobId,
    ownerForemanUserId,
    statusFilter,
  })

  return sortWeeks((result.data?.weeks ?? []).map((week) => normalizeWeek(week.id, week)))
}

async function fetchTimecardCardsViaCallable(
  weekId: string,
  weekStartDate: string,
  burden: number,
) {
  const { functions } = requireFirebaseServices()
  const callable = httpsCallable<{ weekId: string }, ListTimecardCardsResponse>(
    functions,
    'listTimecardCardsForCurrentUser',
  )
  const result = await callable({ weekId })

  return sortCards((result.data?.cards ?? []).map((card) => (
    normalizeTimecardCardData(card.id, card, weekStartDate, burden)
  )))
}

export function sanitizeTimecardCardPayload(
  card: Omit<TimecardCardRecord, 'id'> | TimecardCardRecord,
  weekStartDate: string,
  burden = DEFAULT_TIMECARD_BURDEN,
  options?: { includeUpdatedAt?: boolean },
) {
  const snapshot: TimecardCardRecord = {
    ...card,
    id: 'id' in card ? card.id : 'new',
    fullName: buildCardDisplayName(card as TimecardCardRecord),
    lines: Array.isArray(card.lines) ? card.lines : [],
    totals: card.totals,
  }

  recalculateCardTotals(snapshot, weekStartDate, burden)

  const payload: Record<string, unknown> = {
    sourceType: snapshot.sourceType === 'custom' ? 'custom' : 'employee',
    employeeId: toNullableText(snapshot.employeeId),
    firstName: snapshot.firstName.trim(),
    lastName: snapshot.lastName.trim(),
    fullName: buildCardDisplayName(snapshot),
    employeeNumber: snapshot.employeeNumber.trim(),
    occupation: snapshot.occupation.trim(),
    wageRate: snapshot.wageRate == null ? null : toSafeNumber(snapshot.wageRate),
    isContractor: !!snapshot.isContractor,
    sortIndex: toSafeNumber(snapshot.sortIndex),
    lines: snapshot.lines,
    footerJobOrGl: snapshot.footerJobOrGl.trim(),
    footerAccount: snapshot.footerAccount.trim(),
    footerOffice: snapshot.footerOffice.trim(),
    footerAmount: snapshot.footerAmount.trim(),
    footerSecondJobOrGl: snapshot.footerSecondJobOrGl.trim(),
    footerSecondAccount: snapshot.footerSecondAccount.trim(),
    footerSecondOffice: snapshot.footerSecondOffice.trim(),
    footerSecondAmount: snapshot.footerSecondAmount.trim(),
    notes: typeof snapshot.notes === 'string' ? snapshot.notes : '',
    regularHoursOverride: snapshot.regularHoursOverride == null ? null : toSafeNumber(snapshot.regularHoursOverride),
    overtimeHoursOverride: snapshot.overtimeHoursOverride == null ? null : toSafeNumber(snapshot.overtimeHoursOverride),
    totals: snapshot.totals,
  }

  if (options?.includeUpdatedAt !== false) {
    payload.updatedAt = new Date()
  }

  return payload
}

export function subscribeTimecardWeeks(
  jobId: string,
  onUpdate: (weeks: TimecardWeekRecord[]) => void,
  onError?: (error: unknown) => void,
  ownerForemanUserId: string | null = null,
  statusFilter: TimecardWeekSubscriptionStatus | null = null,
): Unsubscribe {
  if (isE2EActive()) {
    return subscribeE2ETimecardWeeks(jobId, ownerForemanUserId, onUpdate, statusFilter)
  }

  const { db } = requireFirebaseServices()
  const constraints = [where('jobId', '==', jobId)]
  if (statusFilter) constraints.push(where('status', '==', statusFilter))
  if (ownerForemanUserId) {
    const role = useAuthStore().rawRole
    if (role !== 'foreman' && role !== 'shop-foreman') {
      constraints.push(where('ownerForemanUserId', '==', ownerForemanUserId))
    }
  }
  return subscribeWorkflowQuery(
    'timecards',
    query(collection(db, 'timecardWeeks'), ...constraints),
    (docs) => sortWeeks(docs.map((doc) => normalizeWeek(doc.id, doc.data()))),
    () => fetchTimecardWeeksViaCallable(jobId, ownerForemanUserId, statusFilter),
    onUpdate,
    onError,
  )
}

export function subscribeArchiveWeeks(
  bounds: { startDate: string; endDate: string },
  onUpdate: (weeks: TimecardWeekRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const { startDate, endDate } = bounds
  if (!startDate || !endDate) {
    onUpdate([])
    return () => {}
  }
  if (isE2EActive()) {
    return subscribeE2EAllTimecardWeeks(weeks => onUpdate(weeks.filter(
      week => week.weekEndDate >= startDate && week.weekEndDate <= endDate,
    )))
  }
  const { db } = requireFirebaseServices()
  const weeks = collection(db, 'timecardWeeks')
  const selected = startDate === endDate
    ? query(weeks, where('weekEndDate', '==', startDate))
    : query(weeks, where('weekEndDate', '>=', startDate), where('weekEndDate', '<=', endDate))
  return onSnapshot(selected, { includeMetadataChanges: true }, snapshot => {
    if (!snapshot.metadata.fromCache) onUpdate(sortWeeks(snapshot.docs.map(doc => normalizeWeek(doc.id, doc.data()))))
  }, onError)
}

export function subscribeTimecardCards(
  weekId: string,
  weekStartDate: string,
  burden: number,
  onUpdate: (cards: TimecardCardRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  if (isE2EActive()) {
    return subscribeE2ETimecardCards(weekId, weekStartDate, burden, onUpdate)
  }

  const { db } = requireFirebaseServices()
  return subscribeWorkflowQuery(
    'timecards',
    collection(db, 'timecardWeeks', weekId, 'cards'),
    (docs) => sortCards(docs.map((doc) => normalizeTimecardCardData(doc.id, doc.data(), weekStartDate, burden))),
    () => fetchTimecardCardsViaCallable(weekId, weekStartDate, burden),
    onUpdate,
    onError,
  )
}

// The archive already listens to week headers. A changed header invalidates only its own cards.
export function loadArchiveWeekCards(
  weekId: string, weekStartDate: string, burden: number,
  onUpdate: (cards: TimecardCardRecord[]) => void, onError: (error: unknown) => void,
): Unsubscribe {
  if (isE2EActive()) {
    const stop = subscribeE2ETimecardCards(weekId, weekStartDate, burden, onUpdate)
    stop()
    return () => {}
  }
  let active = true
  void fetchTimecardCardsViaCallable(weekId, weekStartDate, burden).then(
    (cards) => { if (active) onUpdate(cards) },
    (error) => { if (active) onError(error) },
  )
  return () => { active = false }
}

export async function ensureTimecardWeek(input: EnsureTimecardWeekInput): Promise<string> {
  if (isE2EActive()) {
    return ensureE2ETimecardWeek(input)
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<EnsureTimecardWeekInput, { id: string }>(functions, 'ensureTimecardWeekRecord')
    const result = await callable(input)
    const id = String(result.data?.id || '').trim()
    if (!id) {
      throw new Error('Timecard week did not return an id.')
    }

    notifyWorkflowWrite('timecards')
    return id
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to open the timecard week.'))
  }
}

const pendingCardCreates = new Map<string, string>()

async function cardCreateRequest(identity: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  const key = 'timecard-create-' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  let id = pendingCardCreates.get(key)
  try {
    id ??= sessionStorage.getItem(key) ?? undefined
  } catch { /* Storage can be disabled in private browsing. */ }
  id ??= crypto.randomUUID()
  pendingCardCreates.set(key, id)
  try { sessionStorage.setItem(key, id) } catch { /* The in-memory ID still protects retries. */ }
  return { id, complete() {
    if (pendingCardCreates.get(key) !== id) return
    pendingCardCreates.delete(key)
    try { sessionStorage.removeItem(key) } catch { /* Storage is optional. */ }
  } }
}

export async function createTimecardCard(
  weekId: string,
  weekStartDate: string,
  employee: TimecardEmployeeSeed,
  sortIndex: number,
  linkedJobNumber?: string | null,
): Promise<string> {
  if (isE2EActive()) {
    return createE2ETimecardCard(weekId, weekStartDate, employee, sortIndex, linkedJobNumber)
  }

  try {
    const { functions, auth } = requireFirebaseServices()
    const card = buildEmployeeCard(employee, getWeekEndDateFromStart(weekStartDate), sortIndex, linkedJobNumber ?? '')
    const identity = JSON.stringify([auth.currentUser?.uid, weekId, employee.employeeId || employee, linkedJobNumber])
    const request = await cardCreateRequest(identity)
    const callable = httpsCallable<
      {
        weekId: string
        creationRequestId: string
        weekStartDate: string
        card: Record<string, unknown>
      },
      { id: string }
    >(functions, 'createTimecardCardRecord')

    const result = await callable({
      creationRequestId: request.id,
      weekId,
      weekStartDate,
      card: sanitizeTimecardCardPayload(card, weekStartDate, DEFAULT_TIMECARD_BURDEN, { includeUpdatedAt: false }),
    })

    const cardId = String(result.data?.id || '').trim()
    if (!cardId) {
      throw new Error('Timecard card did not return an id.')
    }

    request.complete()
    notifyWorkflowWrite('timecards')
    return cardId
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to add the employee card.'))
  }
}

function getWeekEndDateFromStart(weekStartDate: string) {
  const start = new Date(`${weekStartDate}T00:00:00`)
  start.setDate(start.getDate() + 6)
  const year = start.getFullYear()
  const month = String(start.getMonth() + 1).padStart(2, '0')
  const day = String(start.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export async function updateTimecardCard(
  weekId: string,
  cardId: string,
  weekStartDate: string,
  card: TimecardCardRecord,
  burden = DEFAULT_TIMECARD_BURDEN,
): Promise<void> {
  if (isE2EActive()) {
    await updateE2ETimecardCard(weekId, cardId, weekStartDate, card, burden)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      {
        weekId: string
        cardId: string
        expectedVersion: string
        weekStartDate: string
        card: Record<string, unknown>
      },
      { success: boolean; editVersion: string }
    >(functions, 'updateTimecardCardRecord')

    const result = await callable({
      weekId,
      cardId,
      expectedVersion: card.editVersion || 'legacy-0',
      weekStartDate,
      card: sanitizeTimecardCardPayload(card, weekStartDate, burden, { includeUpdatedAt: false }),
    })
    if (result.data.editVersion) card.editVersion = result.data.editVersion
    notifyWorkflowWrite('timecards')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to save the timecard card.'))
  }
}

export async function deleteTimecardCard(weekId: string, cardId: string): Promise<void> {
  if (isE2EActive()) {
    await deleteE2ETimecardCard(weekId, cardId)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<{ weekId: string; cardId: string }, { success: boolean }>(
      functions,
      'deleteTimecardCardRecord',
    )
    await callable({ weekId, cardId })
    notifyWorkflowWrite('timecards')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to remove the timecard card.'))
  }
}

export async function deleteTimecardWeek(weekId: string): Promise<void> {
  if (isE2EActive()) {
    await deleteE2ETimecardWeek(weekId)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<{ weekId: string }, { success: boolean }>(
      functions,
      'deleteTimecardWeekRecord',
    )
    await callable({ weekId })
    notifyWorkflowWrite('timecards')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to delete the timecard week.'))
  }
}

export async function submitTimecardWeek(
  weekId: string,
  actor?: TimecardWeekActor,
): Promise<SubmitTimecardWeekResult> {
  if (isE2EActive()) {
    return submitE2ETimecardWeek(weekId, actor)
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      { weekId: string; actor?: TimecardWeekActor },
      SubmitTimecardWeekResult
    >(functions, 'submitTimecardWeekRecord')

    const result = await callable({
      weekId,
      actor,
    })
    notifyWorkflowWrite('timecards')
    return result.data
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to submit the timecard week.'))
  }
}

export async function reopenTimecardWeek(weekId: string): Promise<void> {
  if (isE2EActive()) {
    await reopenE2ETimecardWeek(weekId)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<{ weekId: string }, { success: boolean }>(
      functions,
      'reopenTimecardWeekRecord',
    )
    await callable({ weekId })
    notifyWorkflowWrite('timecards')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to re-open the submitted timecard week for corrections.'))
  }
}
