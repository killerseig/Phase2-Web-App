import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  callable: vi.fn<(...args: unknown[]) => unknown>(),
  httpsCallable: vi.fn<(...args: unknown[]) => unknown>(),
  functions: { name: 'functions' },
}))

vi.mock('firebase/functions', () => ({
  httpsCallable: mocks.httpsCallable,
}))

vi.mock('@/firebase', () => ({
  requireFirebaseServices: () => ({ functions: mocks.functions }),
}))

vi.mock('@/testing/e2eRuntime', () => ({
  createE2EUser: vi.fn<typeof import("@/testing/e2eRuntime")["createE2EUser"]>(),
  deleteE2EUser: vi.fn<typeof import("@/testing/e2eRuntime")["deleteE2EUser"]>(),
  isE2EActive: vi.fn<typeof import("@/testing/e2eRuntime")["isE2EActive"]>(() => false),
  resendE2EUserInvite: vi.fn<typeof import("@/testing/e2eRuntime")["resendE2EUserInvite"]>(),
  sendE2EPendingUserInvites: vi.fn<typeof import("@/testing/e2eRuntime")["sendE2EPendingUserInvites"]>(),
  sendE2EUserPasswordReset: vi.fn<typeof import("@/testing/e2eRuntime")["sendE2EUserPasswordReset"]>(),
  subscribeE2EUsers: vi.fn<typeof import("@/testing/e2eRuntime")["subscribeE2EUsers"]>(),
  updateE2EUser: vi.fn<typeof import("@/testing/e2eRuntime")["updateE2EUser"]>(),
}))

import { createUserByAdmin, resendUserInviteByAdmin, sendUserPasswordResetByAdmin } from '@/services/users'

describe('admin user email services', () => {
  beforeEach(() => {
    mocks.callable.mockReset()
    mocks.httpsCallable.mockReset()
    mocks.httpsCallable.mockReturnValue(mocks.callable)
  })

  it('creates an account without automatic payroll matching while personal entry is paused', async () => {
    const result = { success: true, uid: 'synthetic-new-account', message: 'Account created.' }
    mocks.callable.mockResolvedValueOnce({ data: result })
    await expect(createUserByAdmin({ email: 'synthetic@example.test', firstName: 'Synthetic', lastName: 'User', role: 'foreman', assignedJobIds: [], sendInvite: false })).resolves.toEqual(result)
    expect(mocks.httpsCallable).toHaveBeenCalledTimes(1)
    expect(mocks.httpsCallable).toHaveBeenCalledWith(mocks.functions, 'createUserByAdmin')
    expect(mocks.callable).toHaveBeenCalledTimes(1)
  })

  it('calls the individual resend-invite function with only the selected user ID', async () => {
    const result = {
      success: true,
      email: 'cj@example.com',
      message: 'Invite email sent to cj@example.com.',
    }
    mocks.callable.mockResolvedValueOnce({ data: result })

    await expect(resendUserInviteByAdmin('user-cj')).resolves.toEqual(result)

    expect(mocks.httpsCallable).toHaveBeenCalledWith(mocks.functions, 'resendUserInviteByAdmin')
    expect(mocks.callable).toHaveBeenCalledWith({ uid: 'user-cj' })
  })

  it('calls the admin password-reset function with only the selected user ID', async () => {
    const result = {
      success: true,
      email: 'cj@example.com',
      message: 'Password reset email sent to cj@example.com.',
    }
    mocks.callable.mockResolvedValueOnce({ data: result })

    await expect(sendUserPasswordResetByAdmin('user-cj')).resolves.toEqual(result)

    expect(mocks.httpsCallable).toHaveBeenCalledWith(
      mocks.functions,
      'sendUserPasswordResetByAdmin',
    )
    expect(mocks.callable).toHaveBeenCalledWith({ uid: 'user-cj' })
  })

  it('keeps invite and password-reset service errors distinct', async () => {
    mocks.callable.mockRejectedValueOnce(null)
    await expect(resendUserInviteByAdmin('user-cj')).rejects.toThrow(
      'Failed to resend invite email.',
    )

    mocks.callable.mockRejectedValueOnce(null)
    await expect(sendUserPasswordResetByAdmin('user-cj')).rejects.toThrow(
      'Failed to send password reset email.',
    )
  })
})
