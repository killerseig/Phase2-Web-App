import { afterEach, expect, it, vi } from 'vitest'
import { notifySecretExpiration } from '../../functions/src/secretMonitoring'
import { sendEmail } from '../../functions/src/emailService'

const fixture = vi.hoisted(() => ({ emails: [] as unknown[] }))
vi.mock('../../functions/src/runtime', () => ({
  db: {
    collection: () => {
      const query = {
        where: () => query,
        get: async () => ({ empty: false, docs: fixture.emails.map(email => ({ data: () => ({ email }) })) }),
      }
      return query
    },
  },
}))
vi.mock('../../functions/src/functionConfig', () => ({
  getGraphEmailSecrets: () => [],
  getGraphSecretExpirationDate: () => '2026-12-25',
}))
vi.mock('../../functions/src/emailService', () => ({
  buildSecretExpirationEmail: () => '<p>Expiration reminder</p>',
  sendEmail: vi.fn<typeof import('../../functions/src/emailService').sendEmail>(),
}))

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

it('sends the scheduled reminder to valid admins even when another email field is malformed', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'))
  fixture.emails = [null, 42, ' ', 'admin@example.invalid']
  await notifySecretExpiration.run({ scheduleTime: '2026-12-10T12:00:00Z' })
  expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: ['admin@example.invalid'] }))
})
