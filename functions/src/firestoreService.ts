import type { DocumentData } from 'firebase-admin/firestore'
/**
 * Firestore Service
 * Reusable queries and data fetching functions
 */

import { getFirestore, type Firestore } from 'firebase-admin/firestore'
import { COLLECTIONS, DEFAULTS } from './constants'

// Lazy initialize db on first use
let db: Firestore | null = null

function getDb(): Firestore {
  if (!db) {
    db = getFirestore()
  }
  return db
}

function normalizeRecipientList(value: unknown): string[] {
  if (!Array.isArray(value)) return []

  return Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
  )
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []

  return Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  )
}

function normalizeNotificationRecipients(
  value: unknown,
  legacyFallbacks?: Partial<NotificationRecipients>,
): NotificationRecipients {
  const data = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

  return {
    dailyLogs: normalizeRecipientList(data.dailyLogs ?? legacyFallbacks?.dailyLogs),
    timecards: normalizeRecipientList(data.timecards ?? legacyFallbacks?.timecards),
    shopOrders: normalizeRecipientList(data.shopOrders ?? legacyFallbacks?.shopOrders),
  }
}

function normalizeGlobalNotificationRecipients(
  value: unknown,
  legacyFallbacks?: Partial<NotificationRecipients>,
): GlobalNotificationRecipients {
  const data = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

  return {
    ...normalizeNotificationRecipients(data, legacyFallbacks),
    newJobs: normalizeRecipientList(data.newJobs),
    fieldUserAssignments: normalizeRecipientList(data.fieldUserAssignments),
  }
}

export interface JobDetails {
  id: string
  name: string
  number: string | number
  projectManager?: string | null
  foreman?: string | null
  gc?: string | null
  jobAddress?: string | null
  assignedForemanIds?: string[]
  productionBurden?: number | null
}

export type NotificationModuleKey = 'dailyLogs' | 'timecards' | 'shopOrders'

export interface NotificationRecipients {
  dailyLogs: string[]
  timecards: string[]
  shopOrders: string[]
}

export interface GlobalNotificationRecipients extends NotificationRecipients {
  newJobs: string[]
  fieldUserAssignments: string[]
}

export interface EmailSettings {
  timecardSubmitRecipients?: string[]
  shopOrderSubmitRecipients?: string[]
  dailyLogSubmitRecipients?: string[]
  globalNotificationRecipients: GlobalNotificationRecipients
}

export interface UserProfile {
  uid: string
  email: string
  firstName: string
  lastName: string
  displayName?: string
  role: string
  active: boolean
  assignedJobIds?: string[]
}

/**
 * Get job details by ID
 */
export async function getJobDetails(jobId: string): Promise<JobDetails | null> {
  const jobSnap = await getDb().collection(COLLECTIONS.JOBS).doc(jobId).get()
  if (!jobSnap.exists) return null

  const data = jobSnap.data()
  return {
    id: jobSnap.id,
    name: data?.name || DEFAULTS.JOB_NAME,
    number: data?.number || data?.code || '',
    projectManager:
      typeof data?.projectManager === 'string' ? data.projectManager.trim() || null : null,
    foreman: typeof data?.foreman === 'string' ? data.foreman.trim() || null : null,
    gc: typeof data?.gc === 'string' ? data.gc.trim() || null : null,
    jobAddress: typeof data?.jobAddress === 'string' ? data.jobAddress.trim() || null : null,
    assignedForemanIds: normalizeIdList(data?.assignedForemanIds),
    productionBurden: typeof data?.productionBurden === 'number' ? data.productionBurden : null,
  }
}

/**
 * Get user profile from Firestore
 */
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const userSnap = await getDb().collection(COLLECTIONS.USERS).doc(uid).get()
  if (!userSnap.exists) return null

  const data = userSnap.data()
  return {
    uid: userSnap.id,
    email: data?.email || '',
    firstName: data?.firstName || '',
    lastName: data?.lastName || '',
    displayName: data?.displayName,
    role: data?.role || 'none',
    active: data?.active ?? true,
    assignedJobIds: Array.isArray(data?.assignedJobIds) ? data.assignedJobIds : [],
  }
}

/**
 * Get formatted user display name (firstName lastName or displayName)
 */
export async function getUserDisplayName(uid: string, fallback?: string): Promise<string> {
  const user = await getUserProfile(uid)
  if (!user) return fallback || DEFAULTS.USER_NAME

  if (user.firstName && user.lastName) {
    return `${user.firstName} ${user.lastName}`
  }
  return user.displayName || user.email || fallback || DEFAULTS.USER_NAME
}

/**
 * Verify that a user is an admin
 * Throws error if not an admin
 */
export async function verifyAdminRole(uid: string): Promise<void> {
  const user = await getUserProfile(uid)
  if (!user) {
    throw new Error('Your user profile not found')
  }
  if (user.active !== true) {
    throw new Error('Only active admins can perform this action')
  }
  if (user.role !== 'admin') {
    throw new Error('Only admins can perform this action')
  }
}

/**
 * Get daily log by ID
 */
export async function getDailyLog(jobId: string, dailyLogId: string): Promise<DocumentData | null> {
  const directLogSnap = await getDb().collection('dailyLogs').doc(dailyLogId).get()
  if (directLogSnap.exists) {
    const data = directLogSnap.data() || {}
    if (String(data.jobId || '').trim() === String(jobId || '').trim()) {
      return {
        id: directLogSnap.id,
        ...data,
        additionalRecipients: normalizeRecipientList(data.additionalRecipients),
      }
    }
  }

  const logSnap = await getDb()
    .collection('jobs')
    .doc(jobId)
    .collection('dailyLogs')
    .doc(dailyLogId)
    .get()
  if (!logSnap.exists) return null
  return {
    id: logSnap.id,
    ...logSnap.data(),
    additionalRecipients: normalizeRecipientList(logSnap.data()?.additionalRecipients),
  }
}

/**
 * Get shop order by ID
 */
export async function getShopOrder(shopOrderId: string): Promise<DocumentData | null> {
  const orderSnap = await getDb().collection(COLLECTIONS.SHOP_ORDERS).doc(shopOrderId).get()
  if (!orderSnap.exists) return null
  return {
    id: orderSnap.id,
    ...orderSnap.data(),
  }
}

/**
 * Get global email settings
 */
export async function getEmailSettings(): Promise<EmailSettings> {
  const settingsSnap = await getDb().collection('settings').doc('email').get()
  if (!settingsSnap.exists) {
    return {
      timecardSubmitRecipients: [],
      shopOrderSubmitRecipients: [],
      dailyLogSubmitRecipients: [],
      globalNotificationRecipients: {
        dailyLogs: [],
        timecards: [],
        shopOrders: [],
        newJobs: [],
        fieldUserAssignments: [],
      },
    }
  }
  const data = settingsSnap.data() || {}
  const timecardSubmitRecipients = normalizeRecipientList(data.timecardSubmitRecipients)
  const shopOrderSubmitRecipients = normalizeRecipientList(data.shopOrderSubmitRecipients)
  const dailyLogSubmitRecipients = normalizeRecipientList(data.dailyLogSubmitRecipients)

  return {
    timecardSubmitRecipients,
    shopOrderSubmitRecipients,
    dailyLogSubmitRecipients,
    globalNotificationRecipients: normalizeGlobalNotificationRecipients(
      data.globalNotificationRecipients,
      {
        dailyLogs: dailyLogSubmitRecipients,
        timecards: timecardSubmitRecipients,
        shopOrders: shopOrderSubmitRecipients,
      },
    ),
  }
}

export async function getJobNotificationRecipients(
  jobId: string,
  moduleKey: NotificationModuleKey,
): Promise<string[]> {
  const jobSnap = await getDb().collection(COLLECTIONS.JOBS).doc(jobId).get()
  if (!jobSnap.exists) return []

  const data = jobSnap.data() || {}
  const notificationRecipients = normalizeNotificationRecipients(data.notificationRecipients, {
    dailyLogs: data.dailyLogRecipients,
  })

  const legacyOfficeDailyLogRecipients =
    moduleKey === 'dailyLogs' ? normalizeRecipientList(data.adminDailyLogRecipients) : []

  return Array.from(
    new Set([...notificationRecipients[moduleKey], ...legacyOfficeDailyLogRecipients]),
  )
}
