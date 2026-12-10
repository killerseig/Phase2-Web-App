import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { getDocument } from 'pdfjs-dist'
import PdfCanvasViewer from '@/components/dashboard/PdfCanvasViewer.vue'

vi.mock('pdfjs-dist', () => ({ getDocument: vi.fn<typeof import("pdfjs-dist")["getDocument"]>(), GlobalWorkerOptions: {}, PDFWorker: class { promise = Promise.resolve(); destroy() {} } }))
vi.mock('@/features/documents/pdfRangeSource', () => ({ openPdfRangeSource: vi.fn<(...args: unknown[]) => Promise<object>>().mockResolvedValue({}) }))
const link = 'https://us-central1-phase2-website.cloudfunctions.net/downloadSdsFile?ticket=synthetic-test'
describe('PDF preview lifecycle', () => {
  beforeEach(async () => {
    await import('@/features/documents/pdfWorkerSession')
    vi.clearAllMocks()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  })
  afterEach(() => vi.unstubAllGlobals())
  it('shows a recoverable error for a malformed file URL without leaving a blank viewer', async () => {
    const wrapper = mount(PdfCanvasViewer, { props: { url: 'invalid URL' } })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Invalid URL')
    expect(wrapper.find('[role=status]').exists()).toBe(false)
    expect(getDocument).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('catches synchronous worker startup failure', async () => {
    vi.mocked(getDocument).mockImplementationOnce(() => { throw Error('Worker startup failed') })
    const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Worker startup failed')
    expect(wrapper.find('[role=status]').exists()).toBe(false)
    wrapper.unmount()
  })
  it('renders a loaded page then clears it on file change and exposes a failed request', async () => {
    const destroy = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined)
    const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }), cleanup: vi.fn<(...args: unknown[]) => unknown>(), render: () => ({ promise: Promise.resolve(), cancel: vi.fn<(...args: unknown[]) => unknown>() }) }
    vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 2, getPage: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(page) }), destroy } as unknown as ReturnType<typeof getDocument>)
    const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
    await flushPromises()
    expect(wrapper.get('canvas').attributes('aria-label')).toBe('PDF page 1 of 2')
    expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({ url: '/sds-file?ticket=synthetic-test' }))
    vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.reject(Error('Forbidden')), destroy: vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined) } as unknown as ReturnType<typeof getDocument>)
    await wrapper.setProps({ url: link + '-expired' })
    await flushPromises()
    expect(destroy).toHaveBeenCalled()
    expect(wrapper.find('canvas').exists()).toBe(false)
    expect(wrapper.get('[role=alert]').text()).toContain('Forbidden')
    wrapper.unmount()
  })
  it('keeps a 387-page book lazy, supports distant jumps and releases old pages', async () => {
    const cleanup = vi.fn<(...args: unknown[]) => unknown>(), getPage = vi.fn<(...args: unknown[]) => unknown>().mockImplementation(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn<(...args: unknown[]) => unknown>() }), cleanup,
    }))
    const destroy = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined)
    vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 387, getPage }), destroy } as unknown as ReturnType<typeof getDocument>)
    const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
    await flushPromises()
    expect(wrapper.findAll('[data-pdf-page]')).toHaveLength(387)
    expect(wrapper.findAll('canvas').length).toBeLessThanOrEqual(6)
    expect(getPage.mock.calls.length).toBeLessThan(8)
    await wrapper.get('input[aria-label="PDF page"]').setValue('200')
    await flushPromises()
    expect(wrapper.find('canvas[data-page="200"]').exists()).toBe(true)
    expect(wrapper.find('canvas[data-page="1"]').exists()).toBe(false)
    expect(wrapper.findAll('canvas').length).toBeLessThanOrEqual(6)
    expect(cleanup).toHaveBeenCalled()
    wrapper.unmount(); await flushPromises()
    expect(destroy).toHaveBeenCalled()
  })
  it('cancels unfinished page rendering and prevents stale content after a document switch', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const cancel = vi.fn<(...args: unknown[]) => unknown>(), oldCleanup = vi.fn<(...args: unknown[]) => unknown>(), destroy = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined)
    const page = (slow = false) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }),
      cleanup: slow ? oldCleanup : vi.fn<(...args: unknown[]) => unknown>(),
      render: () => ({ promise: slow ? pending : Promise.resolve(), cancel: slow ? cancel : vi.fn<(...args: unknown[]) => unknown>() }),
    })
    vi.mocked(getDocument)
      .mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 387, getPage: vi.fn<(number: unknown) => Promise<unknown>>(async number => page(number === 2)) }), destroy } as unknown as ReturnType<typeof getDocument>)
      .mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 1, getPage: vi.fn<() => Promise<unknown>>(async () => page()) }), destroy: vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined) } as unknown as ReturnType<typeof getDocument>)
    const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
    await flushPromises()
    await wrapper.setProps({ url: link + '-next' }); await flushPromises()
    expect(cancel).toHaveBeenCalled(); expect(destroy).toHaveBeenCalled()
    finish(); await flushPromises()
    expect(oldCleanup).toHaveBeenCalled()
    expect(wrapper.findAll('canvas')).toHaveLength(1)
    expect(wrapper.get('canvas').attributes('aria-label')).toBe('PDF page 1 of 1')
    wrapper.unmount()
  })
  it('preserves an uncommitted page number while a resize rerenders the viewer', async () => {
    let resize!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe() {} disconnect() {}
    })
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn<() => void>() }), cleanup: vi.fn<() => void>(),
    }
    vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 387, getPage: vi.fn<() => Promise<typeof page>>().mockResolvedValue(page) }), destroy: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) } as unknown as ReturnType<typeof getDocument>)
    const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
    await flushPromises()
    const input = wrapper.get<HTMLInputElement>('input[aria-label="PDF page"]')
    await input.setValue('200')
    await flushPromises()
    await input.trigger('focus')
    input.element.value = '387'
    await input.trigger('input')
    resize([{ contentRect: { width: 700 } } as ResizeObserverEntry], {} as ResizeObserver)
    await flushPromises()
    expect(input.element.value).toBe('387')
    await input.trigger('change')
    await input.trigger('blur')
    await flushPromises()
    expect(input.element.value).toBe('387')
    expect(wrapper.find('canvas[data-page="387"]').exists()).toBe(true)
    wrapper.unmount()
  })
})


it('signals first-page readiness only after its canvas paint completes', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  let paint!: () => void
  const pending = new Promise<void>(resolve => { paint = resolve })
  const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }), cleanup: vi.fn<(...args: unknown[]) => unknown>(), render: () => ({ promise: pending, cancel: vi.fn<(...args: unknown[]) => unknown>() }) }
  vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.resolve({ getDownloadInfo: () => new Promise(() => {}), numPages: 1, getPage: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(page) }), destroy: vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined) } as unknown as ReturnType<typeof getDocument>)
  const wrapper = mount(PdfCanvasViewer, { props: { url: link } })
  await flushPromises()
  expect(wrapper.find('[aria-label="PDF page"]').exists()).toBe(true)
  expect(wrapper.emitted('settled')).toBeUndefined()
  paint(); await flushPromises()
  expect(wrapper.get('canvas').attributes('data-page')).toBe('1')
  expect(wrapper.emitted('settled')).toEqual([[link]])
  wrapper.unmount()
})
