import { randomUUID } from 'node:crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { HttpsError, onCall } from 'firebase-functions/v2/https'
import { personalCurrentWeekEnd } from './personalTimecardWorkspace'
import { buildCurrentFunctionUser } from './roleAccess'
import { db } from './runtime'

export const updateEmployeeRosterRecord = onCall(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to edit an employee.')
  const uid = request.auth.uid
  const input = request.data || {}
  function required(key: string): string {
    if (typeof input[key] !== 'string' || !input[key].trim()) {
      throw new HttpsError('invalid-argument', `Missing ${key}.`)
    }
    return input[key].trim()
  }
  const id = required('employeeId')
  if (id.includes('/') || typeof input.active !== 'boolean' || typeof input.isContractor !== 'boolean') {
    throw new HttpsError('invalid-argument', 'Invalid employee details.')
  }
  const fields = {
    employeeNumber: required('employeeNumber'), firstName: required('firstName'),
    lastName: required('lastName'), occupation: required('occupation'), isContractor: input.isContractor,
  }
  const roster = db.collection('employees')
  const employee = roster.doc(id)
  const weeks = db.collection('timecardWeeks').where('weekEndDate', '==', personalCurrentWeekEnd())
  await db.runTransaction(async tx => {
    const profile = await tx.get(db.collection('users').doc(uid))
    const user = buildCurrentFunctionUser(uid, profile.data() || {})
    if (!user.active || (user.role !== 'admin' && user.role !== 'payroll')) {
      throw new HttpsError('permission-denied', 'Only payroll and administrators can edit employees.')
    }
    const row = await tx.get(employee)
    if (!row.exists) throw new HttpsError('not-found', 'Employee no longer exists.')
    // Legacy numbers can contain padding. Check those as well when changing the number.
    const numbers = row.get('employeeNumber') === fields.employeeNumber
      ? roster.where('employeeNumber', '==', fields.employeeNumber).limit(2)
      : roster.select('employeeNumber')
    const [matches, currentWeeks] = await Promise.all([tx.get(numbers), tx.get(weeks)])
    if (matches.docs.some(match => match.id !== id && String(match.get('employeeNumber') ?? '').trim() === fields.employeeNumber)) {
      throw new HttpsError('already-exists', `Employee number ${fields.employeeNumber} already exists.`)
    }
    const drafts = currentWeeks.docs.filter(week => week.get('status') !== 'submitted')
    const targets = await Promise.all(drafts.map(async week => ({
      week, cards: await tx.get(week.ref.collection('cards').where('employeeId', '==', id)),
    })))
    const updatedAt = FieldValue.serverTimestamp()
    tx.update(employee, { ...fields, active: input.active, updatedAt })
    const cardFields = { ...fields, fullName: `${fields.firstName} ${fields.lastName}` }
    for (const { week, cards } of targets) {
      const changed = cards.docs.filter(card => card.get('sourceType') !== 'custom' &&
        Object.entries(cardFields).some(([key, value]) => card.get(key) !== value))
      if (!changed.length) continue
      for (const card of changed) tx.update(card.ref, { ...cardFields, editVersion: randomUUID(), updatedAt })
      tx.update(week.ref, { updatedAt, updatedByUserId: uid })
    }
  })
  return { success: true }
})
