import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

assert.equal(process.env.GCLOUD_PROJECT, 'demo-phase2-security')
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/)
process.env.EMAIL_ENABLED = 'false'
const require = createRequire(import.meta.url)
const { db } = require('../functions/lib/runtime.js')
const { ensureTimecardWeekRecord, createTimecardCardRecord, updateTimecardCardRecord } =
  require('../functions/lib/timecardWeekFunctions.js')
const { createDailyLogRecordCallable } = require('../functions/lib/dailyLogRecordFunctions.js')
const jobId = randomUUID()
const ids = [randomUUID(), randomUUID()]
const weekEndDate = '2026-12-12'
const weekStartDate = '2026-12-06'
const logDate = '2026-12-10'
const as = (index, fn, data) => fn.run({ auth: { uid: ids[index] }, data })
const ensure = (index, date = weekEndDate) => as(index, ensureTimecardWeekRecord, { jobId, weekEndDate: date })

try {
  await db.doc('jobs/' + jobId).set({ name: 'Fixture', number: '123', active: true, assignedForemanIds: ids })
  await Promise.all(ids.map(id => db.doc('users/' + id).set({ role: 'foreman', active: true, assignedJobIds: [jobId] })))
  const weeks = await Promise.all([ensure(0), ensure(1)])
  assert.equal(weeks[0].id, weeks[1].id)
  const weekId = weeks[0].id
  const week = db.doc('timecardWeeks/' + weekId)
  assert.equal((await week.get()).get('employeeCardCount'), 0)

  const prior = db.collection('timecardWeeks').doc()
  await prior.set({ jobId, weekEndDate: '2026-12-05', status: 'submitted', employeeCardCount: 1 })
  const seed = { firstName: 'Synthetic', lastName: 'Fixture', sourceType: 'custom',
    lines: [{ jobNumber: '123', days: Array.from({ length: 7 }, () => ({ hours: 0 })) }] }
  await prior.collection('cards').add(seed)
  assert.equal((await ensure(0, '2026-12-05')).id, prior.id)
  await Promise.all([ensure(0), ensure(1)])
  assert.equal((await week.collection('cards').get()).size, 1)
  assert.equal((await week.get()).get('employeeCardCount'), 1)
  console.log('PASS: simultaneous foremen share one week and one rollover, including legacy backfill.')

  const creation = { weekId, weekStartDate, creationRequestId: 'test-create', card: seed }
  const [original, retry] = await Promise.all([as(0, createTimecardCardRecord, creation), as(0, createTimecardCardRecord, creation)])
  const cardId = original.id
  assert.equal(retry.id, cardId)
  assert.equal((await week.get()).get('employeeCardCount'), 2)
  assert.equal((await week.collection('cards').get()).size, 2)
  const ref = week.collection('cards').doc(cardId)
  const initial = (await ref.get()).data()
  const v0 = 'legacy-' + Math.floor(initial.updatedAt.toMillis())
  const monday = structuredClone(seed)
  const tuesday = structuredClone(seed)
  monday.lines[0].days[1].hours = 8
  tuesday.lines[0].days[2].hours = 6
  const save = (index, card, expectedVersion) => as(index, updateTimecardCardRecord, { weekId, cardId, weekStartDate, expectedVersion, card })
  const first = await save(0, monday, v0)
  assert.equal((await save(0, monday, v0)).editVersion, first.editVersion)
  await assert.rejects(save(1, tuesday, v0), /Someone else saved/)
  await assert.rejects(save(1, tuesday), /tab needs an update/)
  const saved = (await ref.get()).data()
  assert.deepEqual(saved.lines[0].days.slice(1, 3).map(d => d.hours), [8, 0])
  saved.lines[0].days[2].hours = 6
  const next = await save(1, saved, saved.editVersion)
  assert.deepEqual((await ref.get()).get('lines')[0].days.slice(1, 3).map(d => d.hours), [8, 6])
  const edits = await Promise.allSettled([save(0, { ...saved, notes: 'A' }, next.editVersion), save(1, { ...saved, notes: 'B' }, next.editVersion)])
  assert.equal(edits.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(edits.find(r => r.status === 'rejected').reason.message, /Someone else saved/)
  const { deleteTimecardCardRecord, submitTimecardWeekRecord } = require('../functions/lib/timecardWeekFunctions')
  const remove = await as(0, createTimecardCardRecord, { ...creation, creationRequestId: 'remove' })
  await Promise.all(ids.map((_, index) => as(index, deleteTimecardCardRecord, { weekId, cardId: remove.id })))
  assert.equal((await week.get()).get('employeeCardCount'), (await week.collection('cards').get()).size)
  await assert.rejects(as(0, submitTimecardWeekRecord, { weekId }), /missing Area and Acct/)
  assert.equal((await week.get()).get('status'), 'draft')
  const valid = (await ref.get()).data()
  valid.lines[0].subsectionArea = 'A'
  valid.lines[0].account = '10'
  const version = await save(0, valid, valid.editVersion)
  const missing = structuredClone(valid)
  missing.lines[0].account = ''
  // The competing edit either wins before validation, or sees the locked week.
  assert.equal(process.env.EMAIL_ENABLED, 'false', 'Disable outgoing email for this fixture.')
  const [submission, edit] = await Promise.allSettled([
    as(0, submitTimecardWeekRecord, { weekId }), save(1, missing, version.editVersion),
  ])
  assert.equal([submission, edit].filter(x => x.status === 'fulfilled').length, 1)
  assert.equal((await week.get()).get('status') === 'submitted', (await ref.get()).get('lines')[0].account === '10')
  await week.update({ status: 'submitted' })
  await assert.rejects(save(0, monday, (await ref.get()).get('editVersion')), /submitted/i)
  console.log('PASS: stale, versionless, and locked writes blocked. Reapplying Tuesday preserved Monday. Exact retry is safe.')

  await db.collection('dailyLogs').add({ jobId, logDate, sequenceNumber: '7' })
  const create = (index, requestId) => as(index, createDailyLogRecordCallable, { jobId, logDate, creationRequestId: requestId, payload: {} })
  const [a, b] = await Promise.all([create(0, 'one'), create(1, 'two')])
  const numbers = await Promise.all([a, b].map(async x => (await db.doc('dailyLogs/' + x.id).get()).get('sequenceNumber')))
  assert.deepEqual(numbers.sort((x, y) => x - y), [8, 9])
  assert.equal((await create(0, 'one')).id, a.id)
  const plain = await create(0)
  assert.equal((await db.doc('dailyLogs/' + plain.id).get()).get('sequenceNumber'), 10)
  console.log('PASS: distinct concurrent log numbers, legacy numbering continued, and retry returned the original log.')

  const { createShopOrderRecordCallable, updateShopOrderRecordCallable } = require('../functions/lib/shopOrderRecordFunctions.js')
  const { id: orderId } = await as(0, createShopOrderRecordCallable, { jobId })
  const drywall = { id: 'drywall', description: 'Drywall', quantity: 1 }
  const screws = { id: 'screws', description: 'Screws', quantity: 2 }
  const putItems = (index, baseItems, items) => as(index, updateShopOrderRecordCallable, { orderId, baseItems, items })
  await Promise.all([putItems(0, [], [drywall]), putItems(1, [], [screws])])
  const order = db.doc('shopOrders/' + orderId)
  const putMeta = (index, changes) => as(index, updateShopOrderRecordCallable, { orderId, ...changes })
  const date = { deliveryDate: '2026-12-17', baseMeta: { deliveryDate: null } }
  const comment = { comments: 'South gate', baseMeta: { comments: '' } }
  await Promise.all([putMeta(0, date), putMeta(1, comment)])
  const merged = await order.get()
  assert.equal(merged.get('deliveryDate'), date.deliveryDate)
  assert.equal(merged.get('comments'), comment.comments)
  await putMeta(1, comment)
  const retriedOrder = await order.get()
  assert.ok(retriedOrder.updateTime.isEqual(merged.updateTime))
  await assert.rejects(putMeta(1, { comments: 'West gate', baseMeta: { comments: '' } }), /Another person/)
  await assert.rejects(putMeta(1, { comments: 'Old tab', deliveryDate: null }), /Refresh/)
  console.log('PASS: concurrent order details merged, stale writes blocked, duplicate save made zero writes.')
  const rows = (await order.get()).get('items')
  assert.deepEqual(rows.map(item => item.id), ['drywall', 'screws'])
  await putItems(0, rows, [{ ...rows[0], quantity: 3 }, rows[1]])
  await assert.rejects(putItems(1, rows, [{ ...rows[0], quantity: 4 }, rows[1]]), /Someone else/)
  await putItems(1, rows, [rows[0]])
  assert.deepEqual((await order.get()).get('items').map(item => item.quantity), [3])
  console.log('PASS: independent shop order edits merge and conflicting edits preserve the saved item.')

  const { updateDailyLogRecordCallable } = require('../functions/lib/dailyLogRecordFunctions')
  const log = db.doc('dailyLogs/' + a.id)
  const basePayload = (await log.get()).get('payload')
  const updateLog = data => as(0, updateDailyLogRecordCallable, { dailyLogId: a.id, ...data })
  await updateLog({ baseFields: { safetyConcerns: '' }, payloadFields: { safetyConcerns: 'Lift inspection pending' } })
  const payload = { ...basePayload, manpowerLines: [{ trade: 'Carpenter', count: 3, areas: 'First floor' }] }
  await updateLog({ basePayload, payload })
  assert.equal((await log.get()).get('payload.safetyConcerns'), 'Lift inspection pending')
  assert.equal((await log.get()).get('payload.manpowerLines')[0].count, 3)
  await assert.rejects(updateLog({ basePayload, payload: { ...payload, safetyConcerns: 'Stale edit' } }), /changed on another device/)
  await assert.rejects(updateLog({ basePayload, payload, status: 'submitted' }), /changed on another device/)
  await assert.rejects(updateLog({ payload }), /refresh this tab/)
  const latest = (await log.get()).get('payload')
  await updateLog({ basePayload: latest, payload: latest, status: 'submitted', submissionRequestId: 'queued' })
  await updateLog({ basePayload: latest, payload: latest, status: 'submitted', submissionRequestId: 'queued' })
  await as(0, updateShopOrderRecordCallable, { orderId, status: 'submitted' })
  const { deliverFieldSubmission } = require('../functions/lib/fieldSubmissionDelivery')
  const { queuedFieldEmailStatus } = require('../functions/lib/fieldSubmissionQueue')
  for (const [kind, id] of [['shopOrder', orderId], ['dailyLog', a.id]]) {
    assert.match(await queuedFieldEmailStatus(kind, id), /in progress/)
    const key = kind + '-' + id
    let sent = 0
    const send = async (sentKind, sentId, sentJob, sentUser, beforeSend) => {
      assert.deepEqual([sentKind, sentId, sentJob, sentUser], [kind, id, jobId, ids[0]])
      await beforeSend()
      sent += 1
      return { message: 'Synthetic delivery accepted' }
    }
    const attempts = await Promise.allSettled([deliverFieldSubmission(key, send), deliverFieldSubmission(key, send)])
    assert.ok(attempts.some(attempt => attempt.status === 'fulfilled'))
    for (const attempt of attempts) {
      if (attempt.status === 'rejected') assert.match(attempt.reason.message, /already running/)
    }
    await deliverFieldSubmission(key, send)
    assert.equal(sent, 1)
    assert.equal(await queuedFieldEmailStatus(kind, id), 'Synthetic delivery accepted')
  }
  console.log('PASS: simultaneous deletion, atomic submission, cross-device draft saves and server-side delivery.')
  const { personalCurrentWeekEnd } = require('../functions/lib/personalTimecardWorkspace.js')
  const { updateEmployeeRosterRecord } = require('../functions/lib/employeeRoster.js')
  const employee = db.collection('employees').doc()
  const fields = { employeeId: employee.id, firstName: 'Sample', lastName: 'Worker', employeeNumber: randomUUID(), occupation: 'New trade', active: true, isContractor: false }
  await employee.set({ ...fields, occupation: 'Old trade' })
  const draftWeek = db.collection('timecardWeeks').doc()
  await draftWeek.set({ jobId, weekEndDate: personalCurrentWeekEnd(), status: 'draft' })
  const card = { employeeId: employee.id, sourceType: 'employee', occupation: 'Old trade', notes: 'Existing hours', editVersion: 'v1' }
  const open = await draftWeek.collection('cards').add(card)
  const closed = await week.collection('cards').add(card)
  await assert.rejects(as(0, updateEmployeeRosterRecord, fields), /Only payroll/)
  await db.doc('users/' + ids[1]).update({ role: 'payroll' })
  const padded = await db.collection('employees').add({ ...fields, employeeNumber: '  legacy  ' })
  await assert.rejects(as(1, updateEmployeeRosterRecord, { ...fields, employeeNumber: 'legacy', action: 'create' }), /already exists/)
  assert.equal((await padded.get()).get('employeeNumber'), '  legacy  ')
  const fresh = { ...fields, employeeNumber: randomUUID() }
  const creates = await Promise.allSettled([as(1, updateEmployeeRosterRecord, { ...fresh, action: 'create' }), as(1, updateEmployeeRosterRecord, { ...fresh, action: 'create' })])
  assert.equal(creates.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(creates.find(r => r.status === 'rejected').reason.message, /already exists/)
  await assert.rejects(as(1, updateEmployeeRosterRecord, fresh), /already exists/)
  await as(1, updateEmployeeRosterRecord, fields)
  assert.equal((await employee.get()).get('occupation'), 'New trade')
  const updated = await open.get()
  assert.equal(updated.get('occupation'), 'New trade')
  assert.equal(updated.get('notes'), 'Existing hours')
  assert.notEqual(updated.get('editVersion'), 'v1')
  assert.equal((await closed.get()).get('occupation'), 'Old trade')
  console.log('PASS: payroll roster and open linked timecard update together, preserving hours and submitted records.')
} finally {
  await db.terminate()
}
