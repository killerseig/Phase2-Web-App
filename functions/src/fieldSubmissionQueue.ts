import { FieldValue, type Transaction } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { db } from './runtime'

export type SubmissionKind = 'dailyLog' | 'shopOrder'

function deliveryRef(kind: SubmissionKind, id: string) {
  return db.collection('fieldSubmissionEmails').doc(kind + '-' + id)
}

export async function queueFieldSubmission(tx: Transaction, kind: SubmissionKind, id: string, jobId: string, uid: string) {
  const ref = deliveryRef(kind, id)
  if ((await tx.get(ref)).exists) return
  tx.create(ref, { kind, id, jobId, uid, status: 'queued', queuedAt: FieldValue.serverTimestamp() })
}

// Older tabs request delivery after submitting. A queued submission already has a server-side sender.
export async function queuedFieldEmailStatus(kind: SubmissionKind, id: string) {
  const delivery = await deliveryRef(kind, id).get()
  if (!delivery.exists) return undefined
  if (delivery.get('status') === 'failed') throw new HttpsError('failed-precondition', 'Submission email delivery failed.')
  if (delivery.get('status') === 'finished') return String(delivery.get('message'))
  return 'Email delivery is in progress.'
}
