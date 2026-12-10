import { FieldValue } from 'firebase-admin/firestore'
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import type { SubmissionKind } from './fieldSubmissionQueue'
import { getGraphEmailSecrets } from './functionConfig'
import { handleSendDailyLogEmail, handleSendShopOrderEmail } from './operationsFunctions'
import { db } from './runtime'

type FieldSender = (kind: SubmissionKind, id: string, jobId: string, uid: string) => Promise<{ message: string }>
const send: FieldSender = (kind, id, jobId, uid) => kind === 'dailyLog'
  ? handleSendDailyLogEmail({ auth: { uid }, data: { jobId, dailyLogId: id } })
  : handleSendShopOrderEmail({ auth: { uid }, data: { jobId, shopOrderId: id } })

export async function deliverFieldSubmission(key: string, sender: FieldSender = send) {
  const ref = db.collection('fieldSubmissionEmails').doc(key)
  const task = await db.runTransaction(async tx => {
    const snapshot = await tx.get(ref)
    const status = snapshot.get('status')
    if (status === 'sending') {
      const startedAt = snapshot.get('startedAt')?.toMillis() ?? 0
      if (Date.now() - startedAt < 180_000) throw new Error('Delivery is already running.')
      const collection = snapshot.get('kind') === 'dailyLog' ? 'dailyLogs' : 'shopOrders'
      const source = await tx.get(db.collection(collection).doc(snapshot.get('id')))
      if (source.get('submittedEmailSentAt')) {
        tx.update(ref, { status: 'finished', message: 'Email sent successfully', finishedAt: FieldValue.serverTimestamp() })
        return
      }
      // After a provider attempt, an interrupted response cannot safely be replayed.
      if (source.get('submittedEmailAttemptedAt')) {
        tx.update(ref, { status: 'failed', message: 'Delivery was interrupted. Verify delivery before resending.', finishedAt: FieldValue.serverTimestamp() })
        return
      }
    } else if (status !== 'queued') {
      return
    }
    tx.update(ref, { status: 'sending', startedAt: FieldValue.serverTimestamp() })
    return snapshot.data()!
  })
  if (!task) return
  let result
  try {
    const { message } = await sender(task.kind, task.id, task.jobId, task.uid)
    result = { status: 'finished', message }
  } catch (error) {
    result = { status: 'failed', message: error instanceof Error ? error.message : 'Email delivery failed.' }
    console.error('Submission email failed', { key, message: result.message })
  }
  await ref.update({ ...result, finishedAt: FieldValue.serverTimestamp() })
}

export const deliverFieldSubmissionEmail = onDocumentCreated({
  document: 'fieldSubmissionEmails/{key}', region: 'us-west3', memory: '512MiB', timeoutSeconds: 120,
  secrets: getGraphEmailSecrets(), retry: true,
}, event => deliverFieldSubmission(event.params.key))
