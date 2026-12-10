import { createHash, randomUUID } from 'node:crypto'
import { FieldPath, FieldValue } from 'firebase-admin/firestore'
import { HttpsError, onCall } from 'firebase-functions/v2/https'
import { personalCurrentWeekEnd } from './personalTimecardWorkspace'
import { buildCurrentFunctionUser } from './roleAccess'
import { db } from './runtime'

// Older imports sometimes padded numbers. Index those rows once, in bounded,
// resumable pages, so ordinary creates and renames only query one number.
async function indexLegacyEmployeeNumbers() {
  const progress = db.doc('rosterMaintenance/normalizedNumbers')
  let state = await progress.get()
  while (!state.get('complete')) {
    await db.runTransaction(async tx => {
      const cursor = await tx.get(progress)
      if (cursor.get('complete')) return
      let query = db.collection('employees').orderBy(FieldPath.documentId()).limit(200).select('employeeNumber')
      if (cursor.get('lastId')) query = query.startAfter(cursor.get('lastId'))
      const page = await tx.get(query)
      for (const row of page.docs) {
        const number = row.get('employeeNumber')
        if (typeof number === 'string' && number !== number.trim()) {
          tx.update(row.ref, { normalizedEmployeeNumber: number.trim() })
        }
      }
      tx.set(progress, { complete: page.size < 200, lastId: page.docs[page.size - 1]?.id ?? null })
    })
    state = await progress.get()
  }
}

async function saveRoster(uid: string, input: Record<string, unknown>, creating: boolean) {
  function required(key: string): string {
    const value = input[key]
    if (typeof value !== 'string' || !value.trim()) {
      throw new HttpsError('invalid-argument', `Missing ${key}.`)
    }
    return value.trim()
  }
  const roster = db.collection('employees')
  const id = creating ? roster.doc().id : required('employeeId')
  if (id.includes('/') || typeof input.active !== 'boolean' || typeof input.isContractor !== 'boolean') {
    throw new HttpsError('invalid-argument', 'Invalid employee details.')
  }
  const fields = {
    employeeNumber: required('employeeNumber'), firstName: required('firstName'),
    lastName: required('lastName'), occupation: required('occupation'), isContractor: input.isContractor,
  }
  const employee = roster.doc(id)
  const weeks = db.collection('timecardWeeks').where('weekEndDate', '==', personalCurrentWeekEnd())
  const profile = db.collection('users').doc(uid)
  function checkRole(data: FirebaseFirestore.DocumentData | undefined) {
    const user = buildCurrentFunctionUser(uid, data || {})
    if (!data || !user.active || (user.role !== 'admin' && user.role !== 'payroll')) {
      throw new HttpsError('permission-denied', 'Only payroll and administrators can edit employees.')
    }
  }
  checkRole((await profile.get()).data())
  await indexLegacyEmployeeNumbers()
  const numberLock = db.collection('employeeNumberLocks').doc(createHash('sha256').update(fields.employeeNumber).digest('hex'))
  await db.runTransaction(async tx => {
    // The shared number document serializes creates and renames even when no matching employee exists yet.
    const [role, row] = await Promise.all([tx.get(profile), tx.get(employee), tx.get(numberLock)])
    checkRole(role.data())
    if (!creating && !row.exists) throw new HttpsError('not-found', 'Employee no longer exists.')
    const matches = await Promise.all(['employeeNumber', 'normalizedEmployeeNumber'].map(
      key => tx.get(roster.where(key, '==', fields.employeeNumber).limit(2)),
    ))
    if (matches.some(result => result.docs.some(match => match.id !== id))) {
      throw new HttpsError('already-exists', `Employee number ${fields.employeeNumber} already exists.`)
    }
    const updatedAt = FieldValue.serverTimestamp()
    const employeeFields = { ...fields, normalizedEmployeeNumber: fields.employeeNumber, active: input.active, updatedAt }
    if (creating) {
      tx.set(numberLock, { employeeId: id })
      tx.create(employee, { ...employeeFields, createdAt: updatedAt })
      return
    }
    const currentWeeks = await tx.get(weeks)
    const drafts = currentWeeks.docs.filter(week => week.get('status') !== 'submitted')
    const targets = await Promise.all(drafts.map(async week => ({
      week, cards: await tx.get(week.ref.collection('cards').where('employeeId', '==', id)),
    })))
    tx.set(numberLock, { employeeId: id })
    tx.update(employee, employeeFields)
    const cardFields = { ...fields, fullName: `${fields.firstName} ${fields.lastName}` }
    for (const { week, cards } of targets) {
      const changed = cards.docs.filter(card => card.get('sourceType') !== 'custom' &&
        Object.entries(cardFields).some(([key, value]) => card.get(key) !== value))
      if (!changed.length) continue
      for (const card of changed) tx.update(card.ref, { ...cardFields, editVersion: randomUUID(), updatedAt })
      tx.update(week.ref, { updatedAt, updatedByUserId: uid })
    }
  })
  return { success: true, id }
}

export const updateEmployeeRosterRecord = onCall(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to edit an employee.')
  return saveRoster(request.auth.uid, request.data || {}, request.data?.action === 'create')
})
