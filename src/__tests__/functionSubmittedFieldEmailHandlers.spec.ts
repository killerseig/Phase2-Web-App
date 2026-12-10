import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  SUBMITTED_EMAIL_ALREADY_SENT_MESSAGE,
  SUBMITTED_EMAIL_IN_PROGRESS_MESSAGE,
} from '../../functions/src/submittedEmailOperations'
import { ERROR_MESSAGES } from '../../functions/src/constants'

let handleSendDailyLogEmail: typeof import('../../functions/src/operationsFunctions').handleSendDailyLogEmail
let handleSendShopOrderEmail: typeof import('../../functions/src/operationsFunctions').handleSendShopOrderEmail

beforeAll(async () => {
  vi.doMock('../../functions/src/runtime', () => ({
    auth: {},
    db: {},
    storageBucket: {
      file: vi.fn<(...args: unknown[]) => unknown>(),
    },
  }))

  const operationsFunctions = await import('../../functions/src/operationsFunctions')
  handleSendDailyLogEmail = operationsFunctions.handleSendDailyLogEmail
  handleSendShopOrderEmail = operationsFunctions.handleSendShopOrderEmail
})

const job = {
  id: 'job-1',
  name: 'Lucky 3 Ranch',
  number: '5229',
}

const adminUser = {
  uid: 'admin-1',
  email: 'admin@phase2co.com',
  firstName: 'Admin',
  lastName: 'User',
  role: 'admin',
  active: true,
  assignedJobIds: [],
}

const assignedForeman = {
  uid: 'foreman-1',
  email: 'foreman@phase2co.com',
  firstName: 'Field',
  lastName: 'User',
  role: 'foreman',
  active: true,
  assignedJobIds: ['job-1'],
}

const assignedProjectManager = {
  ...assignedForeman,
  uid: 'project-manager-1',
  email: 'project.manager@phase2co.com',
  firstName: 'Project',
  lastName: 'Manager',
  role: 'project-manager',
}

function emailSettings(dailyLogs: string[] = [], shopOrders: string[] = []) {
  return {
    timecardSubmitRecipients: [],
    dailyLogSubmitRecipients: dailyLogs,
    shopOrderSubmitRecipients: shopOrders,
    globalNotificationRecipients: {
      dailyLogs,
      timecards: [],
      shopOrders,
    },
  }
}

function makeDailyLogDeps(overrides: Record<string, unknown> = {}) {
  const statusRefs = [{ id: 'daily-log-status' }]
  const inlinePhotos = {
    previews: [
      {
        section: 'photo',
        position: 1,
        contentId: 'daily-log-photo-1@phase2.local',
      },
    ],
    attachments: [
      {
        name: 'daily-log-photo-1.jpg',
        contentType: 'image/jpeg',
        contentBytes: 'inline-jpeg',
        contentId: 'daily-log-photo-1@phase2.local',
        isInline: true,
      },
    ],
  }
  return {
    getUserProfile: vi.fn<() => Promise<{ uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; assignedJobIds: string[]; }>>(async () => assignedForeman),
    getJobDetails: vi.fn<() => Promise<{ id: string; name: string; number: string; }>>(async () => job),
    dailyLogEmailStatusRefs: vi.fn<() => { id: string; }[]>(() => statusRefs),
    claimSubmittedEmailOperation: vi.fn<() => Promise<string>>(async () => 'claimed'),
    isEmailEnabled: vi.fn<() => boolean>(() => true),
    getDailyLog: vi.fn<() => Promise<{ id: string; jobId: string; status: string; logDate: string; foremanUserId: string; foremanName: string; jobCode: string; jobName: string; additionalRecipients: never[]; payload: { attachments: { name: string; path: string; type: string; }[]; }; }>>(async () => ({
      id: 'daily-log-1',
      jobId: 'job-1',
      status: 'submitted',
      logDate: '2026-06-17',
      foremanUserId: 'foreman-1',
      foremanName: 'Vince Hintz',
      jobCode: '5229',
      jobName: 'Lucky 3 Ranch',
      additionalRecipients: [],
      payload: {
        attachments: [
          {
            name: 'photo.jpg',
            path: 'daily-logs/daily-log-1/photo.jpg',
            type: 'photo',
          },
        ],
      },
    })),
    getEmailSettings: vi.fn<() => Promise<{ timecardSubmitRecipients: never[]; dailyLogSubmitRecipients: string[]; shopOrderSubmitRecipients: string[]; globalNotificationRecipients: { dailyLogs: string[]; timecards: never[]; shopOrders: string[]; }; }>>(async () => emailSettings(['global-daily@phase2co.com'])),
    getJobNotificationRecipients: vi.fn<() => Promise<string[]>>(async () => ['job-daily@phase2co.com']),
    getAppBaseUrl: vi.fn<() => string>(() => 'https://phase2-website.web.app'),
    ensureDailyLogGalleryShare: vi.fn<() => Promise<string>>(async () => 'gallery-share-id'),
    prepareDailyLogInlinePhotos: vi.fn<() => Promise<{ previews: { section: string; position: number; contentId: string; }[]; attachments: { name: string; contentType: string; contentBytes: string; contentId: string; isInline: boolean; }[]; }>>(async () => inlinePhotos),
    buildDailyLogEmail: vi.fn<() => string>(() => '<p>daily log</p>'),
    sendEmail: vi.fn<() => Promise<undefined>>(async () => undefined),
    recordSubmittedEmailStatus: vi.fn<() => Promise<undefined>>(async () => undefined),
    ...overrides,
  }
}

function makeShopOrderDeps(overrides: Record<string, unknown> = {}) {
  const statusRefs = [{ id: 'shop-order-status' }]
  return {
    getUserProfile: vi.fn<() => Promise<{ uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; assignedJobIds: string[]; }>>(async () => assignedForeman),
    getJobDetails: vi.fn<() => Promise<{ id: string; name: string; number: string; }>>(async () => job),
    shopOrderEmailStatusRefs: vi.fn<() => { id: string; }[]>(() => statusRefs),
    claimSubmittedEmailOperation: vi.fn<() => Promise<string>>(async () => 'claimed'),
    isEmailEnabled: vi.fn<() => boolean>(() => true),
    getEmailSettings: vi.fn<() => Promise<{ timecardSubmitRecipients: never[]; dailyLogSubmitRecipients: string[]; shopOrderSubmitRecipients: string[]; globalNotificationRecipients: { dailyLogs: string[]; timecards: never[]; shopOrders: string[]; }; }>>(async () => emailSettings([], ['global-shop@phase2co.com'])),
    getJobNotificationRecipients: vi.fn<() => Promise<string[]>>(async () => ['job-shop@phase2co.com']),
    recordSubmittedEmailStatus: vi.fn<() => Promise<undefined>>(async () => undefined),
    getShopOrder: vi.fn<() => Promise<{ id: string; jobId: string; foremanName: string; jobCode: string; jobName: string; orderDate: string; items: { catalogItemId: string; name: string; quantity: number; }[]; }>>(async () => ({
      id: 'order-1',
      jobId: 'job-1',
      foremanName: 'CJ Blanchard',
      jobCode: '5229',
      jobName: 'Lucky 3 Ranch',
      orderDate: '2026-06-17',
      items: [{ catalogItemId: 'item-1', name: 'AHA Book', quantity: 1 }],
    })),
    getJobScopedShopOrderSnapshot: vi.fn<() => Promise<{ exists: boolean; id: string; data: () => object; }>>(async () => ({
      exists: false,
      id: 'order-1',
      data: () => ({}),
    })),
    getShopOrderCostCodesByCatalogItemId: vi.fn<() => Promise<{ 'item-1': string; }>>(async () => ({ 'item-1': '133/513' })),
    buildShopOrderEmail: vi.fn<() => string>(() => '<p>shop order</p>'),
    buildShopOrderPdfBuffer: vi.fn<() => Promise<Buffer<ArrayBuffer>>>(async () => Buffer.from('pdf-body')),
    buildShopOrderPdfFilename: vi.fn<() => string>(() => 'Shop Order.pdf'),
    sendEmail: vi.fn<() => Promise<undefined>>(async () => undefined),
    ...overrides,
  }
}

describe('submitted field email callable handlers', () => {
  it('sends a submitted daily log email and records success status', async () => {
    const deps = makeDailyLogDeps()

    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        deps as never,
      ),
    ).resolves.toEqual({ success: true, message: 'Email sent successfully' })

    expect(deps.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['global-daily@phase2co.com', 'job-daily@phase2co.com', 'foreman@phase2co.com'],
        replyTo: 'foreman@phase2co.com',
        subject: 'Daily Log Report | Vince Hintz | #5229 Lucky 3 Ranch | 6/17/2026',
        html: '<p>daily log</p>',
        dailyLogPhotoFallbackHtml: '<p>daily log</p>',
      }),
    )
    expect(deps.buildDailyLogEmail).toHaveBeenCalledWith(
      job,
      '2026-06-17',
      expect.objectContaining({ id: 'daily-log-1' }),
      {
        dailyLogUrl: 'https://phase2-website.web.app/daily-log-gallery/gallery-share-id',
        inlinePhotoPreviews: [
          {
            section: 'photo',
            position: 1,
            contentId: 'daily-log-photo-1@phase2.local',
          },
        ],
      },
    )
    expect(deps.ensureDailyLogGalleryShare).toHaveBeenCalledWith({
      dailyLogId: 'daily-log-1',
      jobId: 'job-1',
      jobDetails: job,
      log: expect.objectContaining({ id: 'daily-log-1' }),
    })
    expect(deps.buildDailyLogEmail).toHaveBeenCalledWith(
      job,
      '2026-06-17',
      expect.objectContaining({ id: 'daily-log-1' }),
      {
        dailyLogUrl: 'https://phase2-website.web.app/daily-log-gallery/gallery-share-id',
        inlinePhotoPreviews: [],
      },
    )
    expect(deps.prepareDailyLogInlinePhotos).toHaveBeenCalledWith(
      'daily-log-1',
      expect.objectContaining({ id: 'daily-log-1' }),
    )
    expect(deps.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            contentId: 'daily-log-photo-1@phase2.local',
            isInline: true,
          }),
        ],
      }),
    )
    expect(deps.recordSubmittedEmailStatus).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({
        emailSent: true,
        emailMessage: 'Email sent successfully',
        operationId: 'dailyLogSubmittedEmail:daily-log-1',
      }),
      expect.objectContaining({
        operation: 'sendDailyLogEmail',
        operationId: 'dailyLogSubmittedEmail:daily-log-1',
      }),
    )
  })

  it('denies unassigned foremen before claiming or sending a daily log email', async () => {
    const deps = makeDailyLogDeps({
      getUserProfile: vi.fn<() => Promise<{ assignedJobIds: never[]; uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; }>>(async () => ({
        ...assignedForeman,
        assignedJobIds: [],
      })),
    })

    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        deps as never,
      ),
    ).rejects.toMatchObject({
      code: 'permission-denied',
    })

    expect(deps.claimSubmittedEmailOperation).not.toHaveBeenCalled()
    expect(deps.sendEmail).not.toHaveBeenCalled()
  })

  it('short-circuits duplicate and concurrent daily log sends before loading email data', async () => {
    const alreadySentDeps = makeDailyLogDeps({
      claimSubmittedEmailOperation: vi.fn<() => Promise<string>>(async () => 'already-sent'),
    })
    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        alreadySentDeps as never,
      ),
    ).resolves.toEqual({ success: true, message: SUBMITTED_EMAIL_ALREADY_SENT_MESSAGE })
    expect(alreadySentDeps.getDailyLog).not.toHaveBeenCalled()
    expect(alreadySentDeps.sendEmail).not.toHaveBeenCalled()

    const inProgressDeps = makeDailyLogDeps({
      claimSubmittedEmailOperation: vi.fn<() => Promise<string>>(async () => 'in-progress'),
    })
    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        inProgressDeps as never,
      ),
    ).resolves.toEqual({ success: true, message: SUBMITTED_EMAIL_IN_PROGRESS_MESSAGE })
    expect(inProgressDeps.getDailyLog).not.toHaveBeenCalled()
    expect(inProgressDeps.sendEmail).not.toHaveBeenCalled()
  })

  it('records skipped status when daily log email sending is disabled', async () => {
    const deps = makeDailyLogDeps({
      isEmailEnabled: vi.fn<() => boolean>(() => false),
    })

    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        deps as never,
      ),
    ).resolves.toEqual({ success: true, message: 'Email sending disabled. Skipped.' })

    expect(deps.getDailyLog).not.toHaveBeenCalled()
    expect(deps.sendEmail).not.toHaveBeenCalled()
    expect(deps.recordSubmittedEmailStatus).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        emailSent: false,
        emailMessage: 'Email sending disabled. Skipped.',
      }),
      expect.any(Object),
    )
  })

  it('records and rejects when a daily log has no recipients', async () => {
    const deps = makeDailyLogDeps({
      getUserProfile: vi.fn<() => Promise<{ email: string; uid: string; firstName: string; lastName: string; role: string; active: boolean; assignedJobIds: string[]; }>>(async () => ({ ...assignedForeman, email: '' })),
      getEmailSettings: vi.fn<() => Promise<{ timecardSubmitRecipients: never[]; dailyLogSubmitRecipients: string[]; shopOrderSubmitRecipients: string[]; globalNotificationRecipients: { dailyLogs: string[]; timecards: never[]; shopOrders: string[]; }; }>>(async () => emailSettings()),
      getJobNotificationRecipients: vi.fn<() => Promise<never[]>>(async () => []),
    })

    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        deps as never,
      ),
    ).rejects.toMatchObject({
      code: 'failed-precondition',
      message: ERROR_MESSAGES.RECIPIENTS_REQUIRED,
    })

    expect(deps.sendEmail).not.toHaveBeenCalled()
    expect(deps.recordSubmittedEmailStatus).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        emailSent: false,
        emailMessage: ERROR_MESSAGES.RECIPIENTS_REQUIRED,
      }),
      expect.any(Object),
    )
  })

  it('records send failures for submitted daily logs', async () => {
    const deps = makeDailyLogDeps({
      sendEmail: vi.fn<() => Promise<never>>(async () => {
        throw new Error('SMTP offline')
      }),
    })

    await expect(
      handleSendDailyLogEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', dailyLogId: 'daily-log-1' },
        },
        deps as never,
      ),
    ).rejects.toMatchObject({
      code: 'internal',
      message: 'SMTP offline',
    })

    expect(deps.recordSubmittedEmailStatus).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        emailSent: false,
        emailMessage: 'SMTP offline',
      }),
      expect.any(Object),
    )
  })

  it('sends a shop order email with the generated PDF attachment and records success status', async () => {
    const deps = makeShopOrderDeps({
      getUserProfile: vi.fn<() => Promise<{ uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; assignedJobIds: never[]; }>>(async () => adminUser),
    })

    await expect(
      handleSendShopOrderEmail(
        {
          auth: { uid: 'admin-1' },
          data: {
            jobId: 'job-1',
            shopOrderId: 'order-1',
            recipients: ['requested-shop@phase2co.com'],
          },
        },
        deps as never,
      ),
    ).resolves.toEqual({ success: true, message: 'Email sent successfully' })

    expect(deps.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['requested-shop@phase2co.com', 'global-shop@phase2co.com', 'job-shop@phase2co.com', 'admin@phase2co.com'],
        replyTo: 'admin@phase2co.com',
        subject: 'Shop Order | CJ Blanchard | #5229 Lucky 3 Ranch | Order #20260617000000',
        html: '<p>shop order</p>',
        attachments: [
          {
            name: 'Shop Order.pdf',
            contentType: 'application/pdf',
            contentBytes: Buffer.from('pdf-body').toString('base64'),
          },
        ],
      }),
    )
    expect(deps.recordSubmittedEmailStatus).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({
        emailSent: true,
        emailMessage: 'Email sent successfully',
        operationId: 'shopOrderSubmittedEmail:order-1',
      }),
      expect.objectContaining({
        operation: 'sendShopOrderEmail',
        operationId: 'shopOrderSubmittedEmail:order-1',
      }),
    )
  })

  it('allows an assigned project manager to send a submitted shop order email', async () => {
    const deps = makeShopOrderDeps({
      getUserProfile: vi.fn<() => Promise<{ uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; assignedJobIds: string[]; }>>(async () => assignedProjectManager),
    })

    await expect(
      handleSendShopOrderEmail(
        {
          auth: { uid: 'project-manager-1' },
          data: {
            jobId: 'job-1',
            shopOrderId: 'order-1',
          },
        },
        deps as never,
      ),
    ).resolves.toEqual({ success: true, message: 'Email sent successfully' })

    expect(deps.claimSubmittedEmailOperation).toHaveBeenCalled()
    expect(deps.sendEmail).toHaveBeenCalled()
  })

  it('denies an unassigned project manager before sending a shop order email', async () => {
    const deps = makeShopOrderDeps({
      getUserProfile: vi.fn<() => Promise<{ assignedJobIds: never[]; uid: string; email: string; firstName: string; lastName: string; role: string; active: boolean; }>>(async () => ({
        ...assignedProjectManager,
        assignedJobIds: [],
      })),
    })

    await expect(
      handleSendShopOrderEmail(
        {
          auth: { uid: 'project-manager-1' },
          data: {
            jobId: 'job-1',
            shopOrderId: 'order-1',
          },
        },
        deps as never,
      ),
    ).rejects.toMatchObject({
      code: 'permission-denied',
    })

    expect(deps.claimSubmittedEmailOperation).not.toHaveBeenCalled()
    expect(deps.sendEmail).not.toHaveBeenCalled()
  })

  it('rejects shop orders that do not belong to the requested job', async () => {
    const deps = makeShopOrderDeps({
      getShopOrder: vi.fn<() => Promise<{ id: string; jobId: string; items: never[]; }>>(async () => ({
        id: 'order-1',
        jobId: 'other-job',
        items: [],
      })),
    })

    await expect(
      handleSendShopOrderEmail(
        {
          auth: { uid: 'foreman-1' },
          data: { jobId: 'job-1', shopOrderId: 'order-1' },
        },
        deps as never,
      ),
    ).rejects.toMatchObject({
      code: 'permission-denied',
      message: 'Shop order does not belong to the requested job',
    })

    expect(deps.sendEmail).not.toHaveBeenCalled()
  })
})
