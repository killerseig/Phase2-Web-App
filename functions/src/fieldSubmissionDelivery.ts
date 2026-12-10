import { FieldValue } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import type { SubmissionKind } from './fieldSubmissionQueue'
import { getGraphEmailSecrets } from './functionConfig'
import { handleSendDailyLogEmail, handleSendShopOrderEmail } from './operationsFunctions'
import { db } from './runtime'

type FieldSender = (kind: SubmissionKind, id: string, jobId: string, uid: string, beforeSend: () => Promise<void>) => Promise<{ message: string }>
const send: FieldSender = (kind, id, jobId, uid, beforeSend) => kind === 'dailyLog'
  ? handleSendDailyLogEmail({ auth: { uid }, data: { jobId, dailyLogId: id } }, undefined, undefined, beforeSend)
  : handleSendShopOrderEmail({ auth: { uid }, data: { jobId, shopOrderId: id } }, undefined, undefined, beforeSend)

const maxAttempts = 5
const leaseMillis = 180_000

export async function deliverFieldSubmission(key: string, sender: FieldSender = send) {
  const ref = db.collection('fieldSubmissionEmails').doc(key)
  const task = await db.runTransaction(async tx => {
    const snapshot = await tx.get(ref)
    const status = snapshot.get('status')
    if (status !== 'queued' && status !== 'sending') return
    if (status === 'sending' && Date.now() - (snapshot.get('startedAt')?.toMillis() ?? 0) < leaseMillis) {
      throw new Error('Delivery is already running.')
    }
    const data = snapshot.data()!
    const collection = data.kind === 'dailyLog' ? 'dailyLogs' : 'shopOrders'
    const source = await tx.get(db.collection(collection).doc(data.id))
    if (source.get('submittedEmailSentAt')) {
      tx.update(ref, { status: 'finished', message: 'Email sent successfully', finishedAt: FieldValue.serverTimestamp() })
      return
    }
    // Workers from earlier releases recorded their attempt on the source document.
    const legacyAttempt = status === 'sending' && !data.attempt && source.get('submittedEmailAttemptedAt')
    if (data.providerStartedAt || legacyAttempt || (data.attempt ?? 0) >= maxAttempts) {
      tx.update(ref, { status: 'failed', message: data.providerStartedAt || legacyAttempt
        ? 'Delivery was interrupted. Verify delivery before resending.' : 'Email preparation retry limit reached.',
      finishedAt: FieldValue.serverTimestamp() })
      return
    }
    const attempt = (data.attempt ?? 0) + 1
    tx.update(ref, { status: 'sending', attempt, startedAt: FieldValue.serverTimestamp() })
    return { kind: data.kind as SubmissionKind, id: data.id, jobId: data.jobId, uid: data.uid, attempt }
  })
  if (!task) return

  async function updateClaim(fields: Record<string, unknown>) {
    await db.runTransaction(async tx => {
      const current = await tx.get(ref)
      if (current.get('status') !== 'sending' || current.get('attempt') !== task!.attempt) {
        throw new Error('Email delivery claim changed.')
      }
      tx.update(ref, fields)
    })
  }

  let providerStarted = false
  let message: string
  try {
    const result = await sender(task.kind, task.id, task.jobId, task.uid, async () => {
      await updateClaim({ providerStartedAt: FieldValue.serverTimestamp() })
      providerStarted = true
    })
    message = result.message
  } catch (error) {
    message = error instanceof Error ? error.message : 'Email delivery failed.'
    const permanent = error instanceof HttpsError && ['permission-denied', 'unauthenticated', 'not-found',
      'failed-precondition', 'invalid-argument'].includes(error.code)
    if (!providerStarted && !permanent && task.attempt < maxAttempts) {
      await updateClaim({ status: 'queued', message })
      throw error // Eventarc retries automatically with backoff.
    }
    await updateClaim({ status: 'failed', message, finishedAt: FieldValue.serverTimestamp() })
    console.error('Submission email failed', { key, message })
    return
  }
  await updateClaim({ status: 'finished', message, finishedAt: FieldValue.serverTimestamp() })
}

export const deliverFieldSubmissionEmail = onDocumentCreated({
  document: 'fieldSubmissionEmails/{key}', region: 'us-west3', memory: '512MiB', timeoutSeconds: 120,
  secrets: getGraphEmailSecrets(), retry: true,
}, event => deliverFieldSubmission(event.params.key))
