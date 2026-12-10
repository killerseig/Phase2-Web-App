/**
 * Cloud Functions Shared Utilities
 * Common helpers for all Cloud Functions
 */

/**
 * Standard API Response for Cloud Functions
 */
export interface CloudFunctionResponse<T = unknown> {
  success: boolean
  data?: T
  error?: {
    code: string
    message: string
  }
}

/**
 * Create a success response
 */
export function successResponse<T>(data?: T): CloudFunctionResponse<T> {
  return {
    success: true,
    data,
  }
}

/**
 * Create an error response
 */
export function errorResponse(code: string, message: string): CloudFunctionResponse {
  return {
    success: false,
    error: { code, message },
  }
}

/**
 * Cloud Function error codes
 */
export const CloudFunctionErrors = {
  NOT_SIGNED_IN: 'NOT_SIGNED_IN',
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  EMAIL_DISABLED: 'EMAIL_DISABLED',
  EMAIL_SEND_FAILED: 'EMAIL_SEND_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const

export function serializeFirestoreRecord(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, serializeValue(value)]))
}

function serializeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if ('toDate' in value && typeof value.toDate === 'function') return value.toDate().toISOString()
  if (Array.isArray(value)) return value.map(serializeValue)
  return serializeFirestoreRecord(value as Record<string, unknown>)
}
