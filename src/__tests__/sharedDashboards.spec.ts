import { describe, it, expect } from 'vitest'
import {
  defaultSharedWidgets,
  sharedDashboardKey,
  sharedWidgetTypes,
  validateSharedWidgets,
  validateSharedCalendar,
  upgradeDashboardWidgets,
} from '../../functions/src/sharedDashboardModel'
import { resolveDashboardText } from '@/features/dashboard/sharedText'
describe('parallel shared dashboard contracts', () => {
  it('keeps personal identities separate and preserves older personal notes without requiring shared navigation', () => {
    expect(sharedDashboardKey('personal', 'foreman', 'a')).not.toBe(sharedDashboardKey('personal', 'foreman', 'b'))
    expect(() => sharedDashboardKey('personal', 'foreman')).toThrow('Personal layouts require their authenticated owner.')
    expect(validateSharedWidgets([], 'personal')).toEqual([])
    const old = [{ id: 'my-notes', type: 'notes', span: 6, title: 'Private notes', text: 'Keep this text' }]
    expect(upgradeDashboardWidgets(old, 'personal')).toEqual(old)
    expect(old[0]?.text).toBe('Keep this text')
    expect(upgradeDashboardWidgets(old, 'role').some(widget => widget.type === 'jobs')).toBe(true)
  })
  it('shares the job template across roles and keeps role templates distinct', () => {
    expect(sharedDashboardKey('job', 'admin')).toBe(sharedDashboardKey('job', 'foreman'))
    expect(sharedDashboardKey('role', 'foreman')).not.toBe(
      sharedDashboardKey('role', 'shop-foreman'),
    )
    expect(sharedWidgetTypes('job')).toEqual(sharedWidgetTypes('role'))
    expect(defaultSharedWidgets('job')[0]?.text).toContain('{{ job.name }}')
  })
  it('rejects duplicate tool identities, unsafe styling and an unusable default navigation', () => {
    const widgets = defaultSharedWidgets('job')
    expect(() => validateSharedWidgets([...widgets, { ...widgets[0]! }], 'job')).toThrow('Invalid dashboard widget.')
    expect(() =>
      validateSharedWidgets(
        widgets.filter((w) => w.type !== 'workflows'),
        'job',
      ),
    ).toThrow('Keep Job tools available for every job.')
    expect(() =>
      validateSharedWidgets(
        widgets.map((w) => ({
          ...w,
          textStyle: {
            size: 25,
            color: 'url(javascript:alert(1))',
            weight: 400,
            align: 'left',
            lineHeight: 1.5,
          },
        })),
        'job',
      ),
    ).toThrow('Invalid text styling.')
    const styled = structuredClone(widgets)
    styled[0]!.textStyle = {
      size: 32,
      color: '#123abc',
      weight: 700,
      align: 'center',
      lineHeight: 1.25,
    }
    expect(validateSharedWidgets(styled, 'job')[0]?.textStyle).toEqual(styled[0]?.textStyle)
  })
  it('accepts one read-only job information widget per layout', () => {
    const widget = { id: 'info', type: 'job-info', span: 6, title: 'Job information', text: '' }
    expect(validateSharedWidgets([widget], 'personal')[0]?.type).toBe('job-info')
    expect(() => validateSharedWidgets([widget, { ...widget, id: 'duplicate' }], 'personal')).toThrow('Add each tool only once')
  })
  it('validates dates, strips surrounding title spaces and sorts them', () => {
    expect(
      validateSharedCalendar([
        { id: 'late', title: ' Review ', date: '2026-10-10' },
        { id: 'early', title: 'Start', date: '2026-10-03' },
      ]).map((e) => e.id),
    ).toEqual(['early', 'late'])
    expect(() =>
      validateSharedCalendar([{ id: 'bad', title: 'Bad', date: '2026-02-30' }]),
    ).toThrow('Use a valid calendar date.')
    expect(() =>
      validateSharedCalendar([
        { id: 'bad', title: 'Bad', date: '2026-10-03', ownerUid: 'another-user' },
      ]),
    ).toThrow('Use a title and valid calendar date.')
  })
  it('resolves only supported variables and never evaluates executable expressions', () => {
    const context = {
      job: { name: '<img src=x onerror=alert(1)>', code: '101' },
      user: { name: 'Pat', role: 'Foreman' },
    }
    expect(resolveDashboardText('{{ job.name }} / {{user.name}}', context).text).toBe(
      '<img src=x onerror=alert(1)> / Pat',
    )
    expect(
      resolveDashboardText('{{ constructor }} {{ user.name.toUpperCase() }}', context).unknown,
    ).toEqual(['constructor', 'user.name.toUpperCase()'])
    expect(
      resolveDashboardText('{{job.name}} {{job.name}}', { user: context.user }).unavailable,
    ).toEqual(['job.name'])
    expect(resolveDashboardText('{{ toString }}', context).unknown).toEqual(['toString'])
  })
})
