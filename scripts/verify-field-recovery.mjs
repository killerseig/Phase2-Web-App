// Run inside firebase emulators:exec --project demo-phase2-security --only firestore.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

assert.equal(process.env.GCLOUD_PROJECT, 'demo-phase2-security')
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(localhost|127\.0\.0\.1):\d+$/)
process.env.EMAIL_ENABLED = 'false'
const require = createRequire(import.meta.url)
const { db } = require('../functions/lib/runtime')
const { deliverFieldSubmission } = require('../functions/lib/fieldSubmissionDelivery')
const { deleteTimecardWeekRecord } = require('../functions/lib/timecardWeekFunctions')
const { listShopOrdersForCurrentUser } = require('../functions/lib/shopOrderRecordFunctions')
const jobId = randomUUID()
const uid = randomUUID()
const request = data => ({ auth: { uid }, data })
await db.doc('users/' + uid).set({ role: 'admin', active: true })
await db.doc('jobs/' + jobId).set({ name: 'Synthetic field recovery test', active: true })

async function verifyWeekLock() {
  const ref = db.collection('timecardWeeks').doc()
  await ref.set({ jobId, status: 'draft' })
  const card = await ref.collection('cards').add({ hours: 8 })
  // Interleave a submission after the delete request starts but before it obtains its lock.
  const runTransaction = db.runTransaction.bind(db)
  db.runTransaction = async (...args) => {
    db.runTransaction = runTransaction
    await ref.update({ status: 'submitted' })
    return runTransaction(...args)
  }
  try {
    await assert.rejects(deleteTimecardWeekRecord.run(request({ weekId: ref.id })), /Submitted weeks cannot be deleted/)
    assert.equal((await ref.get()).get('status'), 'submitted')
    assert.equal((await card.get()).get('hours'), 8)
  } finally {
    db.runTransaction = runTransaction
  }
}
async function verifyDelivery(kind) {
  const id = randomUUID()
  const ref = db.doc('fieldSubmissionEmails/' + kind + '-' + id)
  const task = { kind, id, jobId, uid, status: 'queued' }
  await ref.set(task)
  let sends = 0
  const sender = async (_kind, _id, _job, _uid, beforeSend) => {
    await beforeSend()
    sends++
    return { message: 'Synthetic delivery' }
  }
  await assert.rejects(deliverFieldSubmission(ref.id, async () => { throw new Error('Temporary lookup failure') }))
  assert.equal((await ref.get()).get('status'), 'queued')
  await deliverFieldSubmission(ref.id, sender)
  await deliverFieldSubmission(ref.id, sender)
  assert.equal((await ref.get()).get('status'), 'finished')
  assert.equal(sends, 1)
  await ref.set(task)
  await deliverFieldSubmission(ref.id, async (...args) => {
    await sender(...args)
    throw new Error('Provider acknowledgement lost')
  })
  await deliverFieldSubmission(ref.id, sender)
  assert.equal((await ref.get()).get('status'), 'failed')
  assert.equal(sends, 2)
}
async function verifyOrderPages() {
  const batch = db.batch()
  for (let i = 0; i < 55; i++) {
    const ref = db.collection('shopOrders').doc()
    batch.set(ref, { jobId, status: i === 0 ? 'draft' : 'submitted', ...(i > 1 ? { submittedAt: new Date(0) } : {}) })
  }
  await batch.commit()
  const read = (scope, cursor = null) => listShopOrdersForCurrentUser.run(request({ jobId, scope, cursor }))
  assert.equal((await read('drafts')).orders.length, 1)
  for (const [scope, count] of [['history', 53], ['legacy', 1]]) {
    const seen = new Set()
    let cursor = null
    do {
      const page = await read(scope, cursor)
      assert.ok(page.orders.length <= 25)
      for (const order of page.orders) {
        assert.ok(!seen.has(order.id))
        seen.add(order.id)
      }
      cursor = page.nextCursor
    } while (cursor)
    assert.equal(seen.size, count)
  }
}
await verifyWeekLock()
await verifyDelivery('dailyLog')
await verifyDelivery('shopOrder')
await verifyOrderPages()
console.log('Payroll lock, submission delivery and order history checks passed.')
