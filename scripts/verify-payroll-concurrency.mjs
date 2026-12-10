import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

assert.equal(process.env.GCLOUD_PROJECT, 'demo-phase2-security')
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/)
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

  const { id: cardId } = await as(0, createTimecardCardRecord, { weekId, weekStartDate, card: seed })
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
} finally {
  await db.terminate()
}
