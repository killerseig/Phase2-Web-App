import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  type DocumentData,
  type Unsubscribe,
} from 'firebase/firestore'
import { requireFirebaseServices } from '@/firebase'
import { httpsCallable } from 'firebase/functions'
import {
  createE2EEmployee,
  deleteE2EEmployee,
  isE2EActive,
  subscribeE2EEmployees,
  updateE2EEmployee,
} from '@/testing/e2eRuntime'
import type { EmployeeRecord } from '@/types/domain'
import { normalizeError } from '@/utils/normalizeError'

export interface EmployeeInput {
  employeeNumber: string
  firstName: string
  lastName: string
  occupation: string
  active: boolean
  isContractor: boolean
}

function normalizeEmployee(id: string, data: DocumentData): EmployeeRecord {
  return {
    id,
    employeeNumber: typeof data.employeeNumber === 'string' ? data.employeeNumber : '',
    firstName: typeof data.firstName === 'string' ? data.firstName : '',
    lastName: typeof data.lastName === 'string' ? data.lastName : '',
    occupation: typeof data.occupation === 'string' ? data.occupation : '',
    active: data.active !== false,
    isContractor: data.isContractor === true,
    jobId: typeof data.jobId === 'string' && data.jobId.trim().length ? data.jobId : null,
  }
}

function sortEmployees(employees: EmployeeRecord[]): EmployeeRecord[] {
  return employees.slice().sort((left, right) => {
    const leftLast = left.lastName.toLowerCase()
    const rightLast = right.lastName.toLowerCase()
    if (leftLast !== rightLast) return leftLast.localeCompare(rightLast)

    const leftFirst = left.firstName.toLowerCase()
    const rightFirst = right.firstName.toLowerCase()
    if (leftFirst !== rightFirst) return leftFirst.localeCompare(rightFirst)

    return left.employeeNumber.localeCompare(right.employeeNumber)
  })
}

async function listEmployees(): Promise<EmployeeRecord[]> {
  const { db } = requireFirebaseServices()
  const snapshot = await getDocs(query(collection(db, 'employees')))
  return sortEmployees(snapshot.docs.map((item) => normalizeEmployee(item.id, item.data())))
}

async function assertUniqueEmployeeNumber(employeeNumber: string, excludeId?: string) {
  const normalizedNumber = employeeNumber.trim()
  const existingEmployees = await listEmployees()
  const duplicate = existingEmployees.find(
    (employee) => employee.employeeNumber.trim() === normalizedNumber && employee.id !== excludeId,
  )

  if (duplicate) {
    throw new Error(`Employee number ${normalizedNumber} already exists.`)
  }
}

export function subscribeEmployees(
  onUpdate: (employees: EmployeeRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  if (isE2EActive()) {
    return subscribeE2EEmployees(onUpdate)
  }

  const { db } = requireFirebaseServices()

  return onSnapshot(
    query(collection(db, 'employees')),
    (snapshot) => {
      onUpdate(sortEmployees(snapshot.docs.map((item) => normalizeEmployee(item.id, item.data()))))
    },
    (error) => {
      onError?.(error)
    },
  )
}

export async function createEmployeeRecord(input: EmployeeInput): Promise<string> {
  if (isE2EActive()) {
    return createE2EEmployee(input)
  }

  try {
    const { db } = requireFirebaseServices()
    await assertUniqueEmployeeNumber(input.employeeNumber)

    const reference = await addDoc(collection(db, 'employees'), {
      employeeNumber: input.employeeNumber.trim(),
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      occupation: input.occupation.trim(),
      active: input.active,
      isContractor: input.isContractor,
      updatedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
    })

    return reference.id
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to create employee.'))
  }
}

export async function updateEmployeeRecord(employeeId: string, input: EmployeeInput): Promise<void> {
  if (isE2EActive()) {
    await updateE2EEmployee(employeeId, input)
    return
  }

  try {
    const { functions } = requireFirebaseServices()
    const save = httpsCallable(functions, 'updateEmployeeRosterRecord')
    await save({ employeeId, ...input })
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to update employee.'))
  }
}

export async function deleteEmployeeRecord(employeeId: string): Promise<void> {
  if (isE2EActive()) {
    await deleteE2EEmployee(employeeId)
    return
  }

  try {
    const { db } = requireFirebaseServices()
    await deleteDoc(doc(db, 'employees', employeeId))
  } catch (error) {
    throw new Error(normalizeError(error, 'Failed to delete employee.'))
  }
}
