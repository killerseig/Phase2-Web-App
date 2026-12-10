import { collection, query, where } from 'firebase/firestore'
import { subscribeWorkflowQuery, notifyWorkflowWrite } from './workflowSubscriptions'
import type { DocumentData, Unsubscribe } from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytesResumable,
} from 'firebase/storage'
import {
  prepareDailyLogEmailThumbnail,
  prepareDailyLogPhotoForUpload,
} from '@/features/dailyLogs/photoUpload'
import { requireFirebaseServices } from '@/firebase'
import {
  createEmptyDailyLogPayload,
  createEmptyIndoorClimateReading,
  createEmptyManpowerLine,
  getSubmittableDailyLogIndoorClimateReadings,
  getSubmittableDailyLogManpowerLines,
  type DailyLogTextFieldKey,
} from '@/features/dailyLogs/schema'
import type {
  DailyLogAttachmentRecord,
  DailyLogAttachmentType,
  DailyLogIndoorClimateReadingRecord,
  DailyLogManpowerLineRecord,
  DailyLogPayload,
  DailyLogRecord,
  DailyLogStatus,
} from '@/types/domain'
import {
  createE2EDailyLog,
  deleteE2EDailyLog,
  deleteE2EDailyLogAttachment,
  isE2EActive,
  sendE2EDailyLogEmail,
  subscribeE2EDailyLogsForDate,
  updateE2EDailyLog,
  uploadE2EDailyLogAttachment,
} from '@/testing/e2eRuntime'
import { toAppMillis } from '@/utils/dateTime'
import { normalizeError } from '@/utils/normalizeError'
import { dailyLogRequestError, retryDailyLogSubmission } from './dailyLogRequests'

const pendingLogWrites = new Map<string, Promise<void>>()
const submissionRequests = new Map<string, { signature: string; id: string }>()

export interface CreateDailyLogInput {
  creationRequestId?: string
  jobId: string
  jobCode: string | null
  jobName: string | null
  logDate: string
  foremanUserId: string | null
  foremanName: string | null
  additionalRecipients?: string[]
  payload: DailyLogPayload
}

export interface UpdateDailyLogInput {
  basePayload?: DailyLogPayload
  baseFields?: Partial<Record<DailyLogTextFieldKey, string>>
  payload?: DailyLogPayload
  payloadFields?: Partial<Record<DailyLogTextFieldKey, string>>
  status?: DailyLogStatus
  additionalRecipients?: string[]
}

export interface DailyLogActor {
  userId: string | null
  displayName: string | null
}

interface ListDailyLogsResponse {
  logs: Array<Record<string, unknown> & { id: string }>
}

function toNullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length ? value.trim() : null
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

function sanitizeLineCount(value: unknown) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  return Math.max(0, Math.round(parsed))
}

function sanitizeAttachmentType(value: unknown): DailyLogAttachmentType {
  return value === 'ptp' || value === 'qc' || value === 'other' ? value : 'photo'
}

function sanitizeManpowerLine(line: DailyLogManpowerLineRecord): DailyLogManpowerLineRecord {
  return {
    trade: line.trade.trim(),
    count: sanitizeLineCount(line.count),
    areas: line.areas.trim(),
    addedByUserId: toNullableText(line.addedByUserId),
  }
}

function sanitizeIndoorClimateReading(
  reading: DailyLogIndoorClimateReadingRecord,
): DailyLogIndoorClimateReadingRecord {
  return {
    area: reading.area.trim(),
    high: reading.high.trim(),
    low: reading.low.trim(),
    humidity: reading.humidity.trim(),
  }
}

function sanitizeAttachment(attachment: DailyLogAttachmentRecord): DailyLogAttachmentRecord {
  const thumbnailUrl = attachment.thumbnailUrl?.trim()
  const thumbnailPath = attachment.thumbnailPath?.trim()
  return {
    name: attachment.name.trim(),
    url: attachment.url.trim(),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    path: attachment.path.trim(),
    ...(thumbnailPath ? { thumbnailPath } : {}),
    type: sanitizeAttachmentType(attachment.type),
    description: attachment.description.trim(),
    createdAt: attachment.createdAt,
  }
}

function summarizeManpowerLines(lines: DailyLogManpowerLineRecord[]) {
  const summary = lines
    .filter((line) => line.trade.trim().length > 0 && sanitizeLineCount(line.count) > 0)
    .map((line) => {
      const trade = line.trade.trim()
      const count = sanitizeLineCount(line.count)
      const areas = line.areas.trim()
      return areas ? `${trade}: ${count} (${areas})` : `${trade}: ${count}`
    })

  return summary.join('; ')
}

function sanitizePayload(payload: DailyLogPayload): DailyLogPayload {
  const nextPayload = createEmptyDailyLogPayload(payload)
  nextPayload.jobSiteNumbers = nextPayload.jobSiteNumbers.trim()
  nextPayload.foremanOnSite = nextPayload.foremanOnSite.trim()
  nextPayload.siteForemanAssistant = nextPayload.siteForemanAssistant.trim()
  nextPayload.projectName = nextPayload.projectName.trim()
  nextPayload.weeklySchedule = nextPayload.weeklySchedule.trim()
  nextPayload.manpowerAssessment = nextPayload.manpowerAssessment.trim()
  nextPayload.manpowerLines = getSubmittableDailyLogManpowerLines(nextPayload.manpowerLines).map(
    (line) => sanitizeManpowerLine(line),
  )
  nextPayload.indoorClimateReadings = getSubmittableDailyLogIndoorClimateReadings(
    nextPayload.indoorClimateReadings,
  ).map((reading) => sanitizeIndoorClimateReading(reading))
  nextPayload.safetyConcerns = nextPayload.safetyConcerns.trim()
  nextPayload.ahaReviewed = nextPayload.ahaReviewed.trim()
  nextPayload.scheduleConcerns = nextPayload.scheduleConcerns.trim()
  nextPayload.budgetConcerns = nextPayload.budgetConcerns.trim()
  nextPayload.deliveriesReceived = nextPayload.deliveriesReceived.trim()
  nextPayload.deliveriesNeeded = nextPayload.deliveriesNeeded.trim()
  nextPayload.newWorkAuthorizations = nextPayload.newWorkAuthorizations.trim()
  nextPayload.qcAssignedTo = nextPayload.qcAssignedTo.trim()
  nextPayload.qcAreasInspected = nextPayload.qcAreasInspected.trim()
  nextPayload.qcIssuesIdentified = nextPayload.qcIssuesIdentified.trim()
  nextPayload.qcIssuesResolved = nextPayload.qcIssuesResolved.trim()
  nextPayload.notesCorrespondence = nextPayload.notesCorrespondence.trim()
  nextPayload.actionItems = nextPayload.actionItems.trim()
  nextPayload.attachments = nextPayload.attachments
    .map((attachment) => sanitizeAttachment(attachment))
    .filter(
      (attachment) =>
        attachment.name.length > 0 && attachment.path.length > 0 && attachment.url.length > 0,
    )
  nextPayload.manpower = summarizeManpowerLines(nextPayload.manpowerLines)
  nextPayload.qcInspection = nextPayload.qcAreasInspected
  return nextPayload
}

function serializeAttachmentCreatedAt(value: unknown): string | null {
  if (typeof (value as { toDate?: () => Date })?.toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString()
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (typeof value === 'string') {
    return value
  }

  return null
}

function serializePayloadForCallable(payload: DailyLogPayload) {
  const sanitized = sanitizePayload(payload)
  return {
    ...sanitized,
    attachments: sanitized.attachments.map((attachment) => ({
      ...attachment,
      createdAt: serializeAttachmentCreatedAt(attachment.createdAt),
    })),
  }
}

function normalizeManpowerLine(value: unknown): DailyLogManpowerLineRecord {
  if (!value || typeof value !== 'object') {
    return createEmptyManpowerLine()
  }

  const record = value as Record<string, unknown>
  return {
    trade: typeof record.trade === 'string' ? record.trade.trim() : '',
    count: sanitizeLineCount(record.count),
    areas: typeof record.areas === 'string' ? record.areas.trim() : '',
    addedByUserId: toNullableText(record.addedByUserId),
  }
}

function normalizeIndoorClimateReading(value: unknown): DailyLogIndoorClimateReadingRecord {
  if (!value || typeof value !== 'object') {
    return createEmptyIndoorClimateReading()
  }

  const record = value as Record<string, unknown>
  return {
    area: typeof record.area === 'string' ? record.area.trim() : '',
    high: typeof record.high === 'string' ? record.high.trim() : '',
    low: typeof record.low === 'string' ? record.low.trim() : '',
    humidity: typeof record.humidity === 'string' ? record.humidity.trim() : '',
  }
}

function normalizeAttachment(value: unknown): DailyLogAttachmentRecord | null {
  if (!value || typeof value !== 'object') return null

  const record = value as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  const url = typeof record.url === 'string' ? record.url.trim() : ''
  const path = typeof record.path === 'string' ? record.path.trim() : ''

  if (!name || !url || !path) return null

  const thumbnailUrl = typeof record.thumbnailUrl === 'string' ? record.thumbnailUrl.trim() : ''
  const thumbnailPath = typeof record.thumbnailPath === 'string' ? record.thumbnailPath.trim() : ''
  return {
    name,
    url,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    path,
    ...(thumbnailPath ? { thumbnailPath } : {}),
    type: sanitizeAttachmentType(record.type),
    description: typeof record.description === 'string' ? record.description.trim() : '',
    createdAt: record.createdAt,
  }
}

function normalizePayload(data: DocumentData): DailyLogPayload {
  const payloadSource =
    data.payload && typeof data.payload === 'object'
      ? (data.payload as Record<string, unknown>)
      : (data as Record<string, unknown>)

  return sanitizePayload(
    createEmptyDailyLogPayload({
      jobSiteNumbers:
        typeof payloadSource.jobSiteNumbers === 'string' ? payloadSource.jobSiteNumbers : '',
      foremanOnSite:
        typeof payloadSource.foremanOnSite === 'string' ? payloadSource.foremanOnSite : '',
      siteForemanAssistant:
        typeof payloadSource.siteForemanAssistant === 'string'
          ? payloadSource.siteForemanAssistant
          : '',
      projectName: typeof payloadSource.projectName === 'string' ? payloadSource.projectName : '',
      manpower: typeof payloadSource.manpower === 'string' ? payloadSource.manpower : '',
      weeklySchedule:
        typeof payloadSource.weeklySchedule === 'string' ? payloadSource.weeklySchedule : '',
      manpowerAssessment:
        typeof payloadSource.manpowerAssessment === 'string'
          ? payloadSource.manpowerAssessment
          : '',
      indoorClimateReadings: Array.isArray(payloadSource.indoorClimateReadings)
        ? payloadSource.indoorClimateReadings.map((entry) => normalizeIndoorClimateReading(entry))
        : undefined,
      manpowerLines: Array.isArray(payloadSource.manpowerLines)
        ? payloadSource.manpowerLines.map((entry) => normalizeManpowerLine(entry))
        : undefined,
      safetyConcerns:
        typeof payloadSource.safetyConcerns === 'string' ? payloadSource.safetyConcerns : '',
      ahaReviewed: typeof payloadSource.ahaReviewed === 'string' ? payloadSource.ahaReviewed : '',
      scheduleConcerns:
        typeof payloadSource.scheduleConcerns === 'string' ? payloadSource.scheduleConcerns : '',
      budgetConcerns:
        typeof payloadSource.budgetConcerns === 'string' ? payloadSource.budgetConcerns : '',
      deliveriesReceived:
        typeof payloadSource.deliveriesReceived === 'string'
          ? payloadSource.deliveriesReceived
          : '',
      deliveriesNeeded:
        typeof payloadSource.deliveriesNeeded === 'string' ? payloadSource.deliveriesNeeded : '',
      newWorkAuthorizations:
        typeof payloadSource.newWorkAuthorizations === 'string'
          ? payloadSource.newWorkAuthorizations
          : '',
      qcInspection:
        typeof payloadSource.qcInspection === 'string' ? payloadSource.qcInspection : '',
      qcAssignedTo:
        typeof payloadSource.qcAssignedTo === 'string' ? payloadSource.qcAssignedTo : '',
      qcAreasInspected:
        typeof payloadSource.qcAreasInspected === 'string' ? payloadSource.qcAreasInspected : '',
      qcIssuesIdentified:
        typeof payloadSource.qcIssuesIdentified === 'string'
          ? payloadSource.qcIssuesIdentified
          : '',
      qcIssuesResolved:
        typeof payloadSource.qcIssuesResolved === 'string' ? payloadSource.qcIssuesResolved : '',
      notesCorrespondence:
        typeof payloadSource.notesCorrespondence === 'string'
          ? payloadSource.notesCorrespondence
          : '',
      actionItems: typeof payloadSource.actionItems === 'string' ? payloadSource.actionItems : '',
      attachments: Array.isArray(payloadSource.attachments)
        ? payloadSource.attachments
            .map((entry) => normalizeAttachment(entry))
            .filter((entry): entry is DailyLogAttachmentRecord => entry !== null)
        : undefined,
    }),
  )
}

function normalizeSequenceNumber(value: unknown) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) return 1
  return Math.round(parsed)
}

function normalizeDailyLog(id: string, data: DocumentData): DailyLogRecord {
  return {
    id,
    jobId: typeof data.jobId === 'string' ? data.jobId : '',
    jobCode: toNullableText(data.jobCode),
    jobName: toNullableText(data.jobName),
    logDate: typeof data.logDate === 'string' ? data.logDate : '',
    sequenceNumber: normalizeSequenceNumber(data.sequenceNumber),
    status: data.status === 'submitted' ? 'submitted' : 'draft',
    foremanUserId: toNullableText(data.foremanUserId ?? data.uid),
    foremanName: toNullableText(data.foremanName ?? data.foremanOnSite),
    additionalRecipients: normalizeRecipientList(data.additionalRecipients),
    payload: normalizePayload(data),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    submittedAt: data.submittedAt,
  }
}

function sortDailyLogs(logs: DailyLogRecord[]) {
  return logs.slice().sort((left, right) => {
    const rank = (status: string) => (status === 'submitted' ? 0 : 1)
    if (rank(left.status) !== rank(right.status)) return rank(left.status) - rank(right.status)

    const rightTimestamp =
      toAppMillis(right.submittedAt) || toAppMillis(right.updatedAt) || toAppMillis(right.createdAt)
    const leftTimestamp =
      toAppMillis(left.submittedAt) || toAppMillis(left.updatedAt) || toAppMillis(left.createdAt)
    if (rightTimestamp !== leftTimestamp) return rightTimestamp - leftTimestamp

    if (right.sequenceNumber !== left.sequenceNumber)
      return right.sequenceNumber - left.sequenceNumber
    return right.id.localeCompare(left.id)
  })
}

async function fetchDailyLogsForDateViaCallable(jobId: string, logDate: string) {
  const { functions } = requireFirebaseServices()
  const callable = httpsCallable<{ jobId: string; logDate: string }, ListDailyLogsResponse>(
    functions,
    'listDailyLogsForCurrentUser',
  )
  const result = await callable({ jobId, logDate })
  return sortDailyLogs((result.data?.logs ?? []).map((log) => normalizeDailyLog(log.id, log)))
}

export function subscribeDailyLogsForDate(
  jobId: string,
  logDate: string,
  onUpdate: (logs: DailyLogRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  if (isE2EActive()) {
    return subscribeE2EDailyLogsForDate(jobId, logDate, onUpdate)
  }

  const { db } = requireFirebaseServices()
  return subscribeWorkflowQuery(
    'dailyLogs',
    query(collection(db, 'dailyLogs'), where('jobId', '==', jobId), where('logDate', '==', logDate)),
    (docs) => sortDailyLogs(docs.map((doc) => normalizeDailyLog(doc.id, doc.data()))),
    () => fetchDailyLogsForDateViaCallable(jobId, logDate),
    onUpdate,
    onError,
  )
}

export async function createDailyLogRecord(input: CreateDailyLogInput): Promise<string> {
  if (isE2EActive()) {
    return createE2EDailyLog(input)
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<CreateDailyLogInput, { id: string }>(
      functions,
      'createDailyLogRecordCallable',
    )

    const result = await callable({
      ...input,
      additionalRecipients: normalizeRecipientList(input.additionalRecipients),
      payload: serializePayloadForCallable(input.payload),
    })

    const id = String(result.data?.id || '').trim()
    if (!id) {
      throw new Error('Daily log did not return an id.')
    }

    notifyWorkflowWrite('dailyLogs')
    return id
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to create daily log.'))
  }
}

export async function updateDailyLogRecord(
  dailyLogId: string,
  input: UpdateDailyLogInput,
  actor?: DailyLogActor,
): Promise<void> {
  if (isE2EActive()) {
    await updateE2EDailyLog(dailyLogId, input, actor)
    return
  }

  // Snapshot before waiting so a subsequent form edit cannot change this save.
  const request = {
    dailyLogId,
    ...(input.payload ? { payload: serializePayloadForCallable(input.payload) } : {}),
    ...(input.basePayload ? { basePayload: serializePayloadForCallable(input.basePayload) } : {}),
    ...(input.baseFields ? { baseFields: { ...input.baseFields } } : {}),
    ...(input.payloadFields ? { payloadFields: { ...input.payloadFields } } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...('additionalRecipients' in input
      ? { additionalRecipients: normalizeRecipientList(input.additionalRecipients) }
      : {}),
    ...(actor ? { actor: { ...actor } } : {}),
    submissionRequestId: undefined as string | undefined,
  }
  if (input.status === 'submitted') {
    const signature = JSON.stringify(request)
    let pending = submissionRequests.get(dailyLogId)
    if (pending?.signature !== signature) {
      pending = { signature, id: crypto.randomUUID() }
      submissionRequests.set(dailyLogId, pending)
    }
    request.submissionRequestId = pending.id
  }

  const previous = pendingLogWrites.get(dailyLogId)
  const write = (async () => {
    // A blur-save already in flight must finish before submitting this log.
    await previous?.catch(() => undefined)
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      {
        dailyLogId: string
        payload?: DailyLogPayload
        payloadFields?: Partial<Record<DailyLogTextFieldKey, string>>
        status?: DailyLogStatus
        additionalRecipients?: string[]
        actor?: DailyLogActor
        submissionRequestId?: string
      },
      { success: boolean }
    >(functions, 'updateDailyLogRecordCallable')

    if (request.submissionRequestId) {
      await retryDailyLogSubmission(() => callable(request))
      if (submissionRequests.get(dailyLogId)?.id === request.submissionRequestId) {
        submissionRequests.delete(dailyLogId)
      }
    } else {
      await callable(request)
    }
  })()
  pendingLogWrites.set(dailyLogId, write)
  try {
    await write
    notifyWorkflowWrite('dailyLogs')
  } catch (error) {
    throw dailyLogRequestError(error, normalizeError(error, 'Failed to update daily log.'))
  } finally {
    if (pendingLogWrites.get(dailyLogId) === write) pendingLogWrites.delete(dailyLogId)
  }
}

export async function sendDailyLogEmail(jobId: string, dailyLogId: string): Promise<string> {
  if (isE2EActive()) {
    return sendE2EDailyLogEmail()
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<
      { jobId: string; dailyLogId: string },
      { success: boolean; message?: string }
    >(functions, 'sendDailyLogEmail', { timeout: 135000 })

    const result = await callable({ jobId, dailyLogId })
    return String(result.data?.message || '').trim() || 'Email sent successfully'
  } catch (error) {
    throw dailyLogRequestError(error, normalizeError(error, 'Failed to send the daily log email.'))
  }
}

export async function deleteDailyLogRecord(dailyLogId: string): Promise<void> {
  if (isE2EActive()) {
    await deleteE2EDailyLog(dailyLogId)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const callable = httpsCallable<{ dailyLogId: string }, { success: boolean }>(
      functions,
      'deleteDailyLogRecordCallable',
    )
    await callable({ dailyLogId })
    notifyWorkflowWrite('dailyLogs')
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to delete daily log.'))
  }
}

export async function uploadDailyLogAttachment(
  file: File,
  jobId: string,
  dailyLogId: string,
  type: DailyLogAttachmentType,
  description: string,
): Promise<DailyLogAttachmentRecord> {
  if (isE2EActive()) {
    return uploadE2EDailyLogAttachment(file, dailyLogId, type, description)
  }

  try {
    const { auth, storage } = requireFirebaseServices()
    const currentUserId = auth.currentUser?.uid
    if (!currentUserId) {
      throw new Error('You must be signed in to upload attachments.')
    }

    const preparedFile = await prepareDailyLogPhotoForUpload(file)
    let thumbnailFile: File | null = null
    try {
      thumbnailFile = await prepareDailyLogEmailThumbnail(preparedFile)
    } catch {
      // Some otherwise-valid formats cannot be rasterized consistently by every mobile browser.
      // Keep their gallery upload usable; the email will show a safe gallery link fallback.
    }
    const safeName = preparedFile.name.replace(/[^A-Za-z0-9._-]/g, '_')
    const timestampedName = `${Date.now()}-${safeName}`
    const storagePath = `daily-logs/${dailyLogId}/${timestampedName}`
    const reference = storageRef(storage, storagePath)
    const thumbnailPath = `daily-logs/${dailyLogId}/thumbnails/${timestampedName}`
    const thumbnailReference = storageRef(storage, thumbnailPath)

    let thumbnailUrl = ''
    let thumbnailUploaded = false
    let galleryUploaded = false
    let galleryUrl = ''
    try {
      if (thumbnailFile) {
        await uploadBytesResumable(thumbnailReference, thumbnailFile, {
          contentType: 'image/jpeg',
          customMetadata: {
            jobId,
            dailyLogId,
            type,
            variant: 'email-thumbnail',
            description: description.trim(),
            uploadedBy: currentUserId,
            uploadedAt: new Date().toISOString(),
          },
        })
        thumbnailUploaded = true
        thumbnailUrl = await getDownloadURL(thumbnailReference)
      }

      // Resumable uploads let the Firebase SDK recover from brief mobile-network interruptions.
      await uploadBytesResumable(reference, preparedFile, {
        contentType: preparedFile.type || undefined,
        customMetadata: {
          jobId,
          dailyLogId,
          type,
          variant: 'gallery-photo',
          description: description.trim(),
          uploadedBy: currentUserId,
          uploadedAt: new Date().toISOString(),
        },
      })
      galleryUploaded = true
      galleryUrl = await getDownloadURL(reference)
    } catch (error) {
      await Promise.allSettled([
        ...(galleryUploaded ? [deleteObject(reference)] : []),
        ...(thumbnailUploaded ? [deleteObject(thumbnailReference)] : []),
      ])
      throw error
    }

    return {
      name: file.name,
      url: galleryUrl,
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      path: storagePath,
      ...(thumbnailFile ? { thumbnailPath } : {}),
      type,
      description: description.trim(),
      createdAt: new Date(),
    }
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to upload daily log attachment.'))
  }
}

function isMissingStorageObject(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error ? String(error.code) : ''
  return code === 'storage/object-not-found' || code === 'object-not-found'
}

async function deleteStorageObjectIfPresent(reference: ReturnType<typeof storageRef>) {
  try {
    await deleteObject(reference)
  } catch (error) {
    if (!isMissingStorageObject(error)) throw error
  }
}

export async function deleteDailyLogAttachment(
  path: string,
  storedThumbnailPath?: string,
): Promise<void> {
  if (isE2EActive()) {
    await deleteE2EDailyLogAttachment(path)
    return
  }

  try {
    const { storage } = requireFirebaseServices()
    const pathParts = path.split('/')
    if (pathParts.length >= 3 && pathParts[pathParts.length - 2] !== 'thumbnails') {
      const fileName = pathParts.pop()
      const derivedThumbnailPath = [...pathParts, 'thumbnails', fileName].join('/')
      const normalizedStoredThumbnailPath = storedThumbnailPath?.trim()
      const thumbnailPath =
        normalizedStoredThumbnailPath === derivedThumbnailPath
          ? normalizedStoredThumbnailPath
          : derivedThumbnailPath
      // Delete the public email derivative first. Only a genuinely missing object is safe to
      // ignore; auth and network failures must keep the database reference available for retry.
      await deleteStorageObjectIfPresent(storageRef(storage, thumbnailPath))
    }

    await deleteStorageObjectIfPresent(storageRef(storage, path))
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to delete daily log attachment.'))
  }
}
