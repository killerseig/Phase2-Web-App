import { ref } from 'vue'
import { createEmptyDailyLogPayload } from '@/features/dailyLogs/schema'
import { validateDailyLogForSubmit } from '@/features/dailyLogs/validation'
import {
  createDailyLogRecord,
  deleteDailyLogAttachment,
  deleteDailyLogRecord,
  sendDailyLogEmail,
  updateDailyLogRecord,
  type DailyLogActor,
} from '@/services/dailyLogs'
import type { DailyLogPayload, DailyLogRecord, JobRecord } from '@/types/domain'
import type { ReadonlyRef, WritableRef } from '@/types/reactivity'
import { normalizeError } from '@/utils/normalizeError'

interface UseDailyLogActionsOptions {
  canDeleteSelectedLog: ReadonlyRef<boolean>
  canEditSelectedLog: ReadonlyRef<boolean>
  clonePreparedPayload: (payload?: DailyLogPayload) => DailyLogPayload
  currentUserId: ReadonlyRef<string | null>
  form: WritableRef<DailyLogPayload>
  getActor: () => DailyLogActor
  hasUnsavedDraftChanges: ReadonlyRef<boolean>
  job: ReadonlyRef<JobRecord | null>
  jobId: ReadonlyRef<string | null>
  resetForm: (log?: DailyLogRecord | null) => void
  saveDraftImmediately: () => Promise<boolean>
  selectedDate: ReadonlyRef<string>
  selectedDateIsFuture: ReadonlyRef<boolean>
  selectedLog: ReadonlyRef<DailyLogRecord | null>
  selectedLogId: WritableRef<string | null>
  setActionError: (message: string) => void
  setActionInfo: (message: string) => void
  setSavedPayloadSnapshot: (payload?: DailyLogPayload) => void
  visibleLogs: ReadonlyRef<DailyLogRecord[]>
}

export function useDailyLogActions({
  canDeleteSelectedLog,
  canEditSelectedLog,
  clonePreparedPayload,
  currentUserId,
  form,
  getActor,
  hasUnsavedDraftChanges,
  job,
  jobId,
  resetForm,
  saveDraftImmediately,
  selectedDate,
  selectedDateIsFuture,
  selectedLog,
  selectedLogId,
  setActionError,
  setActionInfo,
  setSavedPayloadSnapshot,
  visibleLogs,
}: UseDailyLogActionsOptions) {
  const creatingDraft = ref(false)
  const deletingDraft = ref(false)
  const deleteDraftConfirmOpen = ref(false)
  const submittingLog = ref(false)

  const createRequests = new Map<string, string>()
  async function handleCreateDraft(silent = false) {
    if (creatingDraft.value) return
    if (!jobId.value || !job.value || !currentUserId.value) {
      setActionError('Load the job before creating a daily log.')
      return
    }

    if (selectedDateIsFuture.value) {
      setActionError('Daily log drafts cannot be created for future dates.')
      return
    }

    const existingDraft = visibleLogs.value.find(
      (log) =>
        log.status === 'draft' &&
        log.logDate === selectedDate.value &&
        log.foremanUserId === currentUserId.value,
    )
    if (existingDraft) {
      selectedLogId.value = existingDraft.id
      if (!silent) setActionInfo('Your current daily log draft is already open.')
      return
    }

    creatingDraft.value = true
    setActionError('')

    try {
      const actor = getActor()
      const draftPayload = clonePreparedPayload(createEmptyDailyLogPayload())
      const scope = JSON.stringify([currentUserId.value, jobId.value, selectedDate.value])
      const creationRequestId = createRequests.get(scope) ?? crypto.randomUUID()
      createRequests.set(scope, creationRequestId)
      const createdId = await createDailyLogRecord({
        creationRequestId,
        jobId: jobId.value,
        jobCode: job.value.code ?? null,
        jobName: job.value.name,
        logDate: selectedDate.value,
        foremanUserId: currentUserId.value,
        foremanName: actor.displayName,
        payload: draftPayload,
      })

      createRequests.delete(scope)
      selectedLogId.value = createdId
      resetForm()
      form.value = draftPayload
      setSavedPayloadSnapshot(draftPayload)

      if (!silent) {
        setActionInfo('Daily log draft created.')
      }
    } catch (error) {
      setActionError(normalizeError(error, 'Failed to create a daily log draft.'))
    } finally {
      creatingDraft.value = false
    }
  }

  async function handleSaveDraft() {
    const hadUnsavedChanges = hasUnsavedDraftChanges.value
    const saved = await saveDraftImmediately()
    if (!saved) return

    setActionInfo(
      hadUnsavedChanges ? 'Daily log draft saved.' : 'Daily log draft is already saved.',
    )
  }

  async function handleSubmit() {
    if (submittingLog.value) return
    if (!selectedLog.value || !canEditSelectedLog.value) {
      setActionError('Only an editable daily log draft can be submitted.')
      return
    }

    const preparedPayload = clonePreparedPayload(form.value)
    const validationMessage = validateDailyLogForSubmit(preparedPayload)
    if (validationMessage) {
      setActionError(validationMessage)
      return
    }

    submittingLog.value = true
    setActionError('')

    try {
      const submittedLogId = selectedLog.value.id
      const submittedJobId = jobId.value
      await updateDailyLogRecord(
        submittedLogId,
        {
          payload: preparedPayload,
          status: 'submitted',
        },
        getActor(),
      )
      setSavedPayloadSnapshot(preparedPayload)

      if (!submittedJobId) {
        setActionInfo('Daily log submitted.')
        return
      }

      try {
        const emailMessage = await sendDailyLogEmail(submittedJobId, submittedLogId)
        if (emailMessage.toLowerCase().includes('in progress')) {
          setActionInfo('Daily log submitted. Email delivery is still in progress.')
          return
        }
        if (emailMessage.toLowerCase().includes('skipped')) {
          setActionInfo('Daily log submitted.')
          return
        }

        setActionInfo('Daily log submitted and emailed.')
      } catch (emailError) {
        setActionError(
          `Daily log submitted, but email failed. ${normalizeError(emailError, 'Failed to send the daily log email.')}`,
        )
      }
    } catch (error) {
      setActionError(normalizeError(error, 'Failed to submit the daily log.'))
    } finally {
      submittingLog.value = false
    }
  }

  function handleDeleteSelectedLog() {
    if (!selectedLog.value || !canDeleteSelectedLog.value) return

    deleteDraftConfirmOpen.value = true
  }

  async function confirmDeleteSelectedLog() {
    if (!selectedLog.value || !canDeleteSelectedLog.value) return

    deletingDraft.value = true
    setActionError('')

    try {
      const attachments = selectedLog.value.payload.attachments
      await Promise.all(
        attachments.map((attachment) =>
          deleteDailyLogAttachment(attachment.path, attachment.thumbnailPath),
        ),
      )
      await deleteDailyLogRecord(selectedLog.value.id)
      selectedLogId.value = null
      setActionInfo('Daily log draft deleted.')
    } catch (error) {
      setActionError(normalizeError(error, 'Failed to delete the daily log draft.'))
    } finally {
      deletingDraft.value = false
      deleteDraftConfirmOpen.value = false
    }
  }

  return {
    confirmDeleteSelectedLog,
    creatingDraft,
    deletingDraft,
    deleteDraftConfirmOpen,
    handleCreateDraft,
    handleDeleteSelectedLog,
    handleSaveDraft,
    handleSubmit,
    submittingLog,
  }
}
