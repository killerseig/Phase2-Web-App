import { queueFieldSubmission } from './fieldSubmissionQueue'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import {
  FieldValue,
  type DocumentSnapshot,
  type Transaction,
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

type DailyLogStatus = 'draft' | 'submitted'
type DailyLogAttachmentType = 'photo' | 'ptp' | 'qc' | 'other'
type DailyLogTextFieldKey =
  | 'weeklySchedule'
  | 'manpowerAssessment'
  | 'safetyConcerns'
  | 'ahaReviewed'
  | 'scheduleConcerns'
  | 'budgetConcerns'
  | 'deliveriesReceived'
  | 'deliveriesNeeded'
  | 'newWorkAuthorizations'
  | 'qcAssignedTo'
  | 'qcAreasInspected'
  | 'qcIssuesIdentified'
  | 'qcIssuesResolved'
  | 'notesCorrespondence'
  | 'actionItems'

const dailyLogTextFieldKeys = new Set<DailyLogTextFieldKey>([
  'weeklySchedule',
  'manpowerAssessment',
  'safetyConcerns',
  'ahaReviewed',
  'scheduleConcerns',
  'budgetConcerns',
  'deliveriesReceived',
  'deliveriesNeeded',
  'newWorkAuthorizations',
  'qcAssignedTo',
  'qcAreasInspected',
  'qcIssuesIdentified',
  'qcIssuesResolved',
  'notesCorrespondence',
  'actionItems',
])

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function textOrNull(value: unknown) {
  const normalized = text(value)
  return normalized || null
}

function normalizeRecipientList(value: unknown): string[] {
  if (!Array.isArray(value)) return []

  return Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
  )
}

function toStatus(value: unknown): DailyLogStatus {
  return value === 'submitted' ? 'submitted' : 'draft'
}

function sanitizeLineCount(value: unknown) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  return Math.max(0, Math.round(parsed))
}

function sanitizeAttachmentType(value: unknown): DailyLogAttachmentType {
  return value === 'ptp' || value === 'qc' || value === 'other' ? value : 'photo'
}

function summarizeManpowerLines(lines: Array<{ trade: string; count: number; areas: string }>) {
  const summary = lines
    .filter((line) => line.trade.length > 0 && line.count > 0)
    .map((line) =>
      line.areas ? `${line.trade}: ${line.count} (${line.areas})` : `${line.trade}: ${line.count}`,
    )

  return summary.join('; ')
}

function isBlankManpowerLine(line: { trade: string; count: number; areas: string }) {
  return !line.trade && !line.count && !line.areas
}

function isBlankIndoorClimateReading(reading: {
  area: string
  high: string
  low: string
  humidity: string
}) {
  return !reading.area && !reading.high && !reading.low && !reading.humidity
}

function expectedDailyLogThumbnailPath(path: string, dailyLogId: string) {
  const prefix = `daily-logs/${dailyLogId}/`
  if (!path.startsWith(prefix)) return ''

  const fileName = path.slice(prefix.length)
  if (!fileName || fileName.includes('/')) return ''
  return `${prefix}thumbnails/${fileName}`
}

function attachmentCreatedAt(value: unknown) {
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    const date: unknown = value.toDate()
    if (date instanceof Date) return date.toISOString()
  }
  if (value instanceof Date) return value.toISOString()
  return value ?? null
}

function sanitizePayload(payload: any, dailyLogId: string) {
  const manpowerLines = Array.isArray(payload?.manpowerLines)
    ? payload.manpowerLines
        .map((line: any) => ({
          trade: text(line?.trade),
          count: sanitizeLineCount(line?.count),
          areas: text(line?.areas),
          addedByUserId: textOrNull(line?.addedByUserId),
        }))
        .filter(
          (line: { trade: string; count: number; areas: string }) => !isBlankManpowerLine(line),
        )
    : []

  const indoorClimateReadings = Array.isArray(payload?.indoorClimateReadings)
    ? payload.indoorClimateReadings
        .map((reading: any) => ({
          area: text(reading?.area),
          high: text(reading?.high),
          low: text(reading?.low),
          humidity: text(reading?.humidity),
        }))
        .filter(
          (reading: { area: string; high: string; low: string; humidity: string }) =>
            !isBlankIndoorClimateReading(reading),
        )
    : []

  const attachments = Array.isArray(payload?.attachments)
    ? payload.attachments
        .map((attachment: any) => {
          const thumbnailUrl = text(attachment?.thumbnailUrl)
          const path = text(attachment?.path)
          const expectedThumbnailPath = expectedDailyLogThumbnailPath(path, dailyLogId)
          const suppliedThumbnailPath = text(attachment?.thumbnailPath)
          const thumbnailPath =
            suppliedThumbnailPath && suppliedThumbnailPath === expectedThumbnailPath
              ? suppliedThumbnailPath
              : ''
          return {
            name: text(attachment?.name),
            url: text(attachment?.url),
            ...(thumbnailUrl && thumbnailPath ? { thumbnailUrl } : {}),
            path,
            ...(thumbnailPath ? { thumbnailPath } : {}),
            type: sanitizeAttachmentType(attachment?.type),
            description: text(attachment?.description),
            createdAt: attachmentCreatedAt(attachment?.createdAt),
          }
        })
        .filter(
          (attachment: { name: string; url: string; path: string }) =>
            attachment.name &&
            attachment.url &&
            Boolean(expectedDailyLogThumbnailPath(attachment.path, dailyLogId)),
        )
    : []

  return {
    jobSiteNumbers: text(payload?.jobSiteNumbers),
    foremanOnSite: text(payload?.foremanOnSite),
    siteForemanAssistant: text(payload?.siteForemanAssistant),
    projectName: text(payload?.projectName),
    manpower: summarizeManpowerLines(manpowerLines),
    weeklySchedule: text(payload?.weeklySchedule),
    manpowerAssessment: text(payload?.manpowerAssessment),
    indoorClimateReadings,
    manpowerLines,
    safetyConcerns: text(payload?.safetyConcerns),
    ahaReviewed: text(payload?.ahaReviewed),
    scheduleConcerns: text(payload?.scheduleConcerns),
    budgetConcerns: text(payload?.budgetConcerns),
    deliveriesReceived: text(payload?.deliveriesReceived),
    deliveriesNeeded: text(payload?.deliveriesNeeded),
    newWorkAuthorizations: text(payload?.newWorkAuthorizations),
    qcInspection: text(payload?.qcAreasInspected),
    qcAssignedTo: text(payload?.qcAssignedTo),
    qcAreasInspected: text(payload?.qcAreasInspected),
    qcIssuesIdentified: text(payload?.qcIssuesIdentified),
    qcIssuesResolved: text(payload?.qcIssuesResolved),
    notesCorrespondence: text(payload?.notesCorrespondence),
    actionItems: text(payload?.actionItems),
    attachments,
  }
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

  if (
    !currentFunctionUserHasAnyRole(user, ['admin', 'foreman', 'shop-foreman', 'project-manager'])
  ) {
    throw new HttpsError('permission-denied', 'Your account does not have access to daily logs.')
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

  if (
    !currentFunctionUserHasAnyRole(user, ['admin', 'foreman', 'shop-foreman', 'project-manager'])
  ) {
    throw new HttpsError('permission-denied', 'Your account does not have access to daily logs.')
  }

  return user
}

function canReadJobDailyLogs(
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

function userOwnsDraftDailyLog(user: CurrentFunctionUser, log: Record<string, unknown>) {
  if (toStatus(log.status) !== 'draft') return false

  return [log.foremanUserId, log.createdByUserId].some((value) => text(value) === user.uid)
}

function canWriteExistingDailyLog(
  user: CurrentFunctionUser,
  jobId: string,
  jobDetails: Awaited<ReturnType<typeof getJobDetails>>,
  action: FieldWorkflowWriteAction,
  log: Record<string, unknown>,
) {
  if (canWriteFieldWorkflowForJob(user, jobId, jobDetails, action)) return true

  // If the user was allowed to create the draft, do not strand them if job
  // assignment metadata is stale or shaped differently than expected.
  return (
    (action === 'edit-draft' || action === 'submit') &&
    currentFunctionUserHasAnyRole(user, ['foreman', 'shop-foreman', 'project-manager']) &&
    userOwnsDraftDailyLog(user, log)
  )
}

function assertCanWriteExistingDailyLog(
  user: CurrentFunctionUser,
  jobId: string,
  jobDetails: Awaited<ReturnType<typeof getJobDetails>>,
  action: FieldWorkflowWriteAction,
  log: Record<string, unknown>,
) {
  if (canWriteExistingDailyLog(user, jobId, jobDetails, action, log)) return
  throw new HttpsError('permission-denied', 'You are not assigned to this job.')
}

async function firstAvailableSequenceNumber(tx: Transaction, jobId: string, logDate: string) {
  const snapshot = await tx.get(db.collection('dailyLogs')
    .where('jobId', '==', jobId)
    .where('logDate', '==', logDate)
    .select('sequenceNumber'))

  const maxExisting = snapshot.docs.reduce((maxValue, entry) => {
    const parsed = Number(entry.data()?.sequenceNumber)
    const sequenceNumber = Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : 1
    return Math.max(maxValue, sequenceNumber)
  }, 0)

  return maxExisting + 1
}

async function getDailyLogDoc(dailyLogId: string) {
  const logRef = db.collection('dailyLogs').doc(dailyLogId)
  const logSnap = await logRef.get()
  if (!logSnap.exists) {
    throw new HttpsError('not-found', 'Daily log not found.')
  }

  const log = logSnap.data() || {}
  const jobId = text(log.jobId)
  if (!jobId) {
    throw new HttpsError('failed-precondition', 'Daily log is missing its job assignment.')
  }

  return { logRef, logSnap, log, jobId }
}

function serializeFirestoreValue(value: any): any {
  if (value === null || value === undefined) return value
  if (typeof value?.toDate === 'function') {
    return value.toDate().toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((entry) => serializeFirestoreValue(entry))
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, serializeFirestoreValue(entry)]),
    )
  }
  return value
}

function normalizeLogForResponse(doc: QueryDocumentSnapshot | DocumentSnapshot) {
  return {
    id: doc.id,
    ...serializeFirestoreValue(doc.data() || {}),
  }
}

function getLogSortTimestamp(log: any) {
  const submitted = Date.parse(text(log?.submittedAt))
  if (Number.isFinite(submitted)) return submitted

  const updated = Date.parse(text(log?.updatedAt))
  if (Number.isFinite(updated)) return updated

  const created = Date.parse(text(log?.createdAt))
  return Number.isFinite(created) ? created : 0
}

function sortLogResponses(logs: any[]) {
  const rank = (status: unknown) => (text(status) === 'submitted' ? 0 : 1)

  return logs
    .slice()
    .sort(
      (left, right) =>
        rank(left.status) - rank(right.status) ||
        getLogSortTimestamp(right) - getLogSortTimestamp(left) ||
        Number(right.sequenceNumber || 0) - Number(left.sequenceNumber || 0) ||
        text(right.id).localeCompare(text(left.id)),
    )
}

export const listDailyLogsForCurrentUser = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const jobId = text(request.data?.jobId)
  const logDate = text(request.data?.logDate)
  if (!jobId || jobId.includes('/')) {
    throw new HttpsError('invalid-argument', 'jobId is required.')
  }
  if (!logDate) {
    throw new HttpsError('invalid-argument', 'logDate is required.')
  }

  const user = await getAuthorizedReader(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  if (!canReadJobDailyLogs(user, jobId, jobDetails)) {
    throw new HttpsError(
      'permission-denied',
      'Your account does not have access to this job daily log workspace.',
    )
  }

  const snapshot = await db
    .collection('dailyLogs')
    .where('jobId', '==', jobId)
    .where('logDate', '==', logDate)
    .get()

  return {
    logs: sortLogResponses(snapshot.docs.map(normalizeLogForResponse)),
  }
})

export const createDailyLogRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const jobId = text(request.data?.jobId)
  const logDate = text(request.data?.logDate)
  if (!jobId) throw new HttpsError('invalid-argument', 'jobId is required')
  if (!logDate) throw new HttpsError('invalid-argument', 'logDate is required')

  const user = await getAuthorizedUser(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  assertCanWriteJob(user, jobId, jobDetails, 'create')

  const key = createHash('sha256').update(JSON.stringify([jobId, logDate])).digest('hex')
  const counter = db.collection('dailyLogCounters').doc(key)
  const requestId = text(request.data?.creationRequestId)
  if (requestId && !/^[a-zA-Z0-9-]{1,128}$/.test(requestId)) {
    throw new HttpsError('invalid-argument', 'Invalid draft creation request ID.')
  }
  const logs = db.collection('dailyLogs')
  const created = requestId
    ? logs.doc(createHash('sha256').update(JSON.stringify([user.uid, jobId, logDate, requestId])).digest('hex'))
    : logs.doc()
  const draft = {
    jobId,
    jobCode: textOrNull(request.data?.jobCode),
    jobName: textOrNull(request.data?.jobName),
    logDate,
    status: 'draft',
    foremanUserId: request.auth.uid,
    foremanName: user.displayName,
    createdByUserId: request.auth.uid,
    updatedByUserId: request.auth.uid,
    submittedByUserId: null,
    additionalRecipients: normalizeRecipientList(request.data?.additionalRecipients),
    payload: sanitizePayload(request.data?.payload, created.id),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    submittedAt: null,
  }
  await db.runTransaction(async (tx) => {
    if (requestId && (await tx.get(created)).exists) return
    const last = await tx.get(counter)
    const sequenceNumber = last.exists ? last.get('lastNumber') + 1 : await firstAvailableSequenceNumber(tx, jobId, logDate)
    tx.set(counter, { lastNumber: sequenceNumber })
    tx.create(created, { ...draft, sequenceNumber })
  })

  return { id: created.id }
})

export const updateDailyLogRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const dailyLogId = text(request.data?.dailyLogId)
  if (!dailyLogId || dailyLogId.includes('/')) {
    throw new HttpsError('invalid-argument', 'A valid dailyLogId is required')
  }
  const submissionRequestId = text(request.data?.submissionRequestId)
  if (submissionRequestId.length > 128) {
    throw new HttpsError('invalid-argument', 'Invalid submission request ID')
  }
  const user = await getAuthorizedUser(request.auth.uid)
  const logRef = db.collection('dailyLogs').doc(dailyLogId)
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(logRef)
    if (!snapshot.exists) throw new HttpsError('not-found', 'Daily log not found.')
    const log = snapshot.data() || {}
    const jobId = text(log.jobId)
    if (!jobId)
      throw new HttpsError('failed-precondition', 'Daily log is missing its job assignment.')
    // A response can be lost after committing. Acknowledge this user's exact
    // request again without changing the submitted content or timestamp.
    if (
      request.data?.status === 'submitted' &&
      log.status === 'submitted' &&
      submissionRequestId &&
      log.submissionRequestId === submissionRequestId &&
      log.submittedByUserId === user.uid
    )
      return { success: true }
    const jobDetails = await getJobDetails(jobId)
    const writeAction: FieldWorkflowWriteAction =
      'status' in request.data && toStatus(request.data?.status) === 'submitted'
        ? 'submit'
        : 'edit-draft'
    assertCanWriteExistingDailyLog(user, jobId, jobDetails, writeAction, log)

    if (toStatus(log.status) === 'submitted' && user.role !== 'admin') {
      throw new HttpsError(
        'failed-precondition',
        'Submitted daily logs cannot be changed by field users.',
      )
    }

    const payload: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
      updatedByUserId: user.uid,
    }

    if ('payload' in request.data && request.data?.payload) {
      if (!request.data.basePayload) throw new HttpsError('failed-precondition', 'Copy your edits and refresh this tab to save the daily log.')
      const base = sanitizePayload(request.data.basePayload, dailyLogId)
      const current = sanitizePayload(log.payload, dailyLogId)
      const next = sanitizePayload(request.data.payload, dailyLogId)
      const merged: Record<string, unknown> = { ...current }
      for (const key of Object.keys(next) as Array<keyof typeof next>) {
        if (isDeepStrictEqual(next[key], current[key])) continue
        if (isDeepStrictEqual(base[key], current[key])) {
          merged[key] = next[key]
        } else if (!isDeepStrictEqual(base[key], next[key]) || request.data.status === 'submitted') {
          throw new HttpsError('failed-precondition', 'This log changed on another device. Copy your edits and reopen the latest draft before saving or submitting.')
        }
      }
      payload.payload = merged
    }

    if ('payloadFields' in request.data && request.data?.payloadFields) {
      if (
        typeof request.data.payloadFields !== 'object' ||
        Array.isArray(request.data.payloadFields)
      ) {
        throw new HttpsError('invalid-argument', 'payloadFields must be an object.')
      }

      for (const [fieldKey, fieldValue] of Object.entries(request.data.payloadFields)) {
        if (!dailyLogTextFieldKeys.has(fieldKey as DailyLogTextFieldKey)) {
          throw new HttpsError('invalid-argument', `Unsupported daily log field: ${fieldKey}`)
        }

        const previous = request.data.baseFields
        if (!previous || !(fieldKey in previous)) {
          throw new HttpsError('failed-precondition', 'Copy your edits and refresh this tab to save the daily log.')
        }
        const saved = text(log.payload?.[fieldKey])
        if (saved !== text(previous[fieldKey]) && saved !== text(fieldValue)) {
          throw new HttpsError('failed-precondition', 'This field changed on another device. Copy your edits and reopen the latest draft.')
        }
        payload[`payload.${fieldKey}`] = text(fieldValue)

        if (fieldKey === 'qcAreasInspected') {
          payload['payload.qcInspection'] = text(fieldValue)
        }
      }
    }

    if ('additionalRecipients' in request.data) {
      payload.additionalRecipients = normalizeRecipientList(request.data?.additionalRecipients)
    }

    if ('status' in request.data && request.data?.status) {
      const status = toStatus(request.data.status)
      payload.status = status

      if (status === 'submitted') {
        payload.submittedAt = FieldValue.serverTimestamp()
        payload.submittedByUserId = user.uid
        payload.submittedByName = user.displayName
        payload.submissionRequestId = submissionRequestId || null
        if (log.status !== 'submitted') await queueFieldSubmission(transaction, 'dailyLog', dailyLogId, jobId, user.uid)
      }
    }

    transaction.update(logRef, payload)
    return { success: true }
  })
})

export const deleteDailyLogRecordCallable = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in.')
  }

  const dailyLogId = text(request.data?.dailyLogId)
  if (!dailyLogId) throw new HttpsError('invalid-argument', 'dailyLogId is required')

  const { logRef, log, jobId } = await getDailyLogDoc(dailyLogId)
  const user = await getAuthorizedUser(request.auth.uid)
  const jobDetails = await getJobDetails(jobId)
  assertCanWriteExistingDailyLog(user, jobId, jobDetails, 'edit-draft', log)

  if (toStatus(log.status) === 'submitted' && user.role !== 'admin') {
    throw new HttpsError(
      'failed-precondition',
      'Submitted daily logs cannot be deleted by field users.',
    )
  }

  await logRef.delete()
  return { success: true }
})
