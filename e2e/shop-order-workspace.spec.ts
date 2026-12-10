import assert from 'node:assert/strict'
import { expect, test, type Page } from './helpers/test.js'
import { createShopOrdersFixture, gotoPhase2App } from './helpers/phase2AppFixture.js'

async function expandAllCatalogFolders(page: Page) {
  await page.getByTestId('shoporder-root-row').click({ button: 'right' })
  await page.getByTestId('shoporder-context-expand-all').click()
}

async function gotoShopOrderApp(page: Page) {
  await gotoPhase2App(page, '/jobs/job-e2e/shop-orders', createShopOrdersFixture())
}

async function confirmSubmitShopOrder(page: Page) {
  await page
    .getByRole('dialog', { name: 'Submit shop order?' })
    .getByRole('button', { name: 'Submit Order' })
    .click()
}

async function confirmRemoveOrderItem(page: Page) {
  await page
    .getByRole('dialog', { name: 'Remove item?' })
    .getByRole('button', { name: 'Remove Item' })
    .click()
}

test.describe('shop order workspace regressions', () => {
  test('side navigation stays open on desktop and collapses on tablets', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 800 })
    await gotoPhase2App(page, '/jobs/job-e2e/shop-orders', createShopOrdersFixture())

    const navigation = page.locator('#app-shell-navigation')
    const menuButton = page.getByRole('button', { name: 'Open navigation' })
    await expect(navigation).toBeInViewport()
    await expect(menuButton).toBeHidden()

    await page.setViewportSize({ width: 1366, height: 768 })
    await expect(menuButton).toBeHidden()
    await expect(navigation).toBeInViewport()

    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(menuButton).toBeVisible()
    await expect(navigation).not.toBeInViewport()

    await menuButton.click()
    await expect(navigation).toBeInViewport()
  })

  test('catalog tree stays tall and item names wrap on compact laptops', async ({ page }) => {
    const fixture = createShopOrdersFixture()
    fixture.shopCatalogItems.push({
      id: 'item-long-name',
      description: 'Extra Long Construction Supply Item Name That Needs Another Line To Stay Readable',
      categoryId: 'cat-all-purpose',
      sku: null,
      price: 25,
      active: true,
    })

    await page.setViewportSize({ width: 960, height: 720 })
    await gotoPhase2App(page, '/jobs/job-e2e/shop-orders', fixture)
    await expandAllCatalogFolders(page)

    const catalogTree = page.getByTestId('shoporder-catalog-tree')
    await expect(catalogTree).toBeVisible()
    await expect
      .poll(async () => catalogTree.evaluate((element) => element.clientHeight))
      .toBeGreaterThanOrEqual(320)

    const longName = page
      .getByTestId('shoporder-item-item-long-name')
      .locator('.shop-orders-tree-node__label')
    await expect(longName).toBeVisible()
    await expect
      .poll(async () => longName.evaluate((element) => getComputedStyle(element).whiteSpace))
      .toBe('normal')
  })

  test('switching to history saves delivery comments on the original draft', async ({ page }) => {
    await gotoShopOrderApp(page)
    await page.getByTestId('shoporder-load-history').click()
    const comments = page.getByTestId('shoporder-comments')
    await comments.fill('Use the west gate for delivery')
    await page.locator('.shop-orders-history-row').filter({ hasText: 'Order #20260604145900' }).click()
    await expect(comments).toBeHidden()
    await page.locator('.shop-orders-history-row').filter({ hasText: 'Draft' }).click()
    await expect(comments).toHaveValue('Use the west gate for delivery')
  })

  test('draft orders start with the next Thursday delivery date', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expect(page.getByTestId('shoporder-delivery-date')).toHaveValue('2026-06-11')
  })

  test('stale draft delivery dates refresh to the next Thursday when opened', async ({ page }) => {
    const fixture = createShopOrdersFixture()
    const draftOrder = fixture.shopOrders.find((order) => order.id === 'order-draft')
    assert.ok(draftOrder, 'Expected shop order draft fixture')
    draftOrder.deliveryDate = '2026-06-03'

    await gotoPhase2App(page, '/jobs/job-e2e/shop-orders', fixture)

    await expect(page.getByTestId('shoporder-delivery-date')).toHaveValue('2026-06-11')
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; deliveryDate?: string | null }>
        }
        return state.shopOrders?.find((order) => order.id === 'order-draft')?.deliveryDate ?? ''
      }))
      .toBe('2026-06-11')
  })

  test('new drafts reset the delivery date back to next Thursday', async ({ page }) => {
    await gotoShopOrderApp(page)

    await page.getByTestId('shoporder-delivery-date').fill('2026-06-20')
    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()
    await page.getByTestId('shoporder-submit').click()
    await confirmSubmitShopOrder(page)
    await page.getByTestId('shoporder-new-order').click()

    await expect(page.getByTestId('shoporder-delivery-date')).toHaveValue('2026-06-11')
  })

  test('collapse all and expand all folders work from the context menu', async ({ page }) => {
    await gotoShopOrderApp(page)

    await page.getByTestId('shoporder-root-row').click({ button: 'right' })
    await page.getByTestId('shoporder-context-collapse-all').click()

    await expect(page.getByTestId('shoporder-root-toggle')).toHaveAttribute('data-state', 'collapsed')
    await expect(page.getByTestId('shoporder-category-cat-drywall')).toHaveCount(0)

    await page.getByTestId('shoporder-root-row').click({ button: 'right' })
    await page.getByTestId('shoporder-context-expand-all').click()

    await expect(page.getByTestId('shoporder-root-toggle')).toHaveAttribute('data-state', 'expanded')
    await expect(page.getByTestId('shoporder-category-cat-drywall')).toBeVisible()
    await expect(page.getByTestId('shoporder-category-cat-all-purpose')).toBeVisible()
  })

  test('folders can be collapsed and expanded while catalog search is active', async ({ page }) => {
    await gotoShopOrderApp(page)

    await page.getByTestId('shoporder-catalog-search').fill('mud')

    await expect(page.getByTestId('shoporder-category-cat-drywall')).toBeVisible()
    await expect(page.getByTestId('shoporder-category-cat-all-purpose')).toBeVisible()
    await expect(page.getByTestId('shoporder-item-item-box')).toBeVisible()

    await page.getByTestId('shoporder-category-cat-drywall').click()

    await expect(page.getByTestId('shoporder-category-cat-drywall')).toBeVisible()
    await expect(page.getByTestId('shoporder-category-cat-all-purpose')).toHaveCount(0)
    await expect(page.getByTestId('shoporder-item-item-box')).toHaveCount(0)

    await page.getByTestId('shoporder-category-cat-drywall').click()

    await expect(page.getByTestId('shoporder-category-cat-all-purpose')).toBeVisible()
    await expect(page.getByTestId('shoporder-item-item-box')).toBeVisible()
  })

  test('catalog item rows show only the item name when added to the order', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await expect(page.getByTestId('shoporder-item-item-box')).toContainText('$12.50')
    await page.getByTestId('shoporder-add-item-box').click()

    const orderRow = page.getByTestId('shoporder-order-item-item-box')
    await expect(orderRow).toContainText('Box')
    await expect(page.getByTestId('shoporder-order-item-price-item-box')).toHaveText('$12.50')
    await expect(page.getByTestId('shoporder-order-item-line-total-item-box')).toHaveText('$12.50')
    await expect(page.getByTestId('shoporder-submit-total')).toContainText('$12.50')
    await expect(orderRow).not.toContainText('Drywall Mud / All Purpose Mud /')
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; items?: Array<{ price?: number | null }> }>
        }
        return state.shopOrders?.find((order) => order.id === 'order-draft')?.items?.[0]?.price ?? null
      }))
      .toBe(12.5)
  })

  test('custom items can be added from the real custom item form', async ({ page }) => {
    await gotoShopOrderApp(page)

    const customItemForm = page.locator('form.shop-orders-form__grid')
    await customItemForm.getByLabel('Description').fill('Lift Rental')
    await customItemForm.getByLabel('Quantity').fill('2')
    await customItemForm.getByLabel('Note').fill('North dock delivery')
    await customItemForm.getByRole('button', { name: 'Add Custom Item' }).click()

    await expect(page.locator('.shop-orders-items-list')).toContainText('Lift Rental')
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{
            id: string
            items?: Array<{ description?: string; quantity?: number | null; note?: string; sourceType?: string }>
          }>
        }
        const draftOrder = state.shopOrders?.find((order) => order.id === 'order-draft')
        return draftOrder?.items?.[0] ?? null
      }))
      .toMatchObject({
        description: 'Lift Rental',
        quantity: 2,
        note: 'North dock delivery',
        sourceType: 'custom',
      })
  })

  test('catalog and custom items submit together in one order', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()
    const customItemForm = page.locator('form.shop-orders-form__grid')
    await customItemForm.getByLabel('Description').fill('Special order bottled water')
    await customItemForm.getByLabel('Quantity').fill('5')
    await customItemForm.getByLabel('Note').fill('Special item')
    await customItemForm.getByRole('button', { name: 'Add Custom Item' }).click()

    const itemsList = page.locator('.shop-orders-items-list')
    await expect(itemsList).toContainText('Box')
    await expect(itemsList).toContainText('Special order bottled water')

    await page.getByTestId('shoporder-submit').click()
    await confirmSubmitShopOrder(page)

    await expect(page.getByTestId('shoporder-comments')).toHaveCount(0)
    await expect(itemsList).toContainText('Box')
    await expect(itemsList).toContainText('Special order bottled water')
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{
            id: string
            status?: string
            items?: Array<{ description?: string; sourceType?: string }>
          }>
        }
        const submittedOrder = state.shopOrders?.find((order) => order.id === 'order-draft')
        return {
          status: submittedOrder?.status ?? '',
          itemCount: submittedOrder?.items?.length ?? 0,
          customCount: submittedOrder?.items?.filter((item) => item.sourceType === 'custom').length ?? 0,
          hasCatalog: submittedOrder?.items?.some((item) => item.sourceType === 'catalog' && item.description?.includes('Box')) ?? false,
          hasCustom: submittedOrder?.items?.some((item) => item.sourceType === 'custom' && item.description === 'Special order bottled water') ?? false,
        }
      }))
      .toEqual({
        status: 'submitted',
        itemCount: 2,
        customCount: 1,
        hasCatalog: true,
        hasCustom: true,
      })
  })

  test('added order items stay alphabetized by item name', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-bucket').click()
    await page.getByTestId('shoporder-add-item-box').click()

    await expect(page.locator('.shop-orders-item-card__name')).toHaveText(['Box', 'Bucket'])
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; items?: Array<{ description?: string }> }>
        }
        return state.shopOrders
          ?.find((order) => order.id === 'order-draft')
          ?.items?.map((item) => item.description) ?? []
      }))
      .toEqual([
        'Drywall Mud / All Purpose Mud / Box',
        'Drywall Mud / All Purpose Mud / Bucket',
      ])
  })

  test('comments survive autosave echo while the draft stays editable', async ({ page }) => {
    await gotoShopOrderApp(page)

    const comments = page.getByTestId('shoporder-comments')
    const text = 'Delivery on Thursday 5/7 with 12 boxes and 4 buckets'

    await comments.fill(text)
    await expect(comments).toHaveValue(text)

    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; comments?: string | null }>
        }
        return state.shopOrders?.find((order) => order.id === 'order-draft')?.comments ?? ''
      }))
      .toBe(text)

    await expect(comments).toHaveValue(text)
  })

  test('item notes autosave while typing without waiting for blur', async ({ page }) => {
    const fixture = createShopOrdersFixture()
    fixture.delays = { shopOrderUpdateMs: 250 }

    await gotoPhase2App(page, '/jobs/job-e2e/shop-orders', fixture)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()

    const noteInput = page.getByTestId('shoporder-order-item-note-item-box')
    const noteText = 'Leave at north dock Friday AM'

    await noteInput.click()
    await noteInput.pressSequentially(noteText, { delay: 20 })

    await expect(noteInput).toHaveValue(noteText)
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; items?: Array<{ note?: string | null }> }>
        }
        const draftOrder = state.shopOrders?.find((order) => order.id === 'order-draft')
        return draftOrder?.items?.[0]?.note ?? ''
      }))
      .toBe(noteText)
  })

  test('catalog item quantity input is applied when adding an item to the order', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-quantity-item-box').fill('3')
    await page.getByTestId('shoporder-add-item-box').click()

    await expect(page.getByTestId('shoporder-order-item-qty-item-box')).toHaveValue('3')
  })

  test('Thursday delivery shortcut keeps the next Thursday delivery date selected', async ({ page }) => {
    await gotoShopOrderApp(page)

    await page.getByTestId('shoporder-shortcut').click()

    await expect(page.getByTestId('shoporder-delivery-date')).toHaveValue('2026-06-11')
  })

  test('removing the last item returns the empty state placeholder', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()
    await page.getByTestId('shoporder-order-item-remove-item-box').click()
    await confirmRemoveOrderItem(page)

    await expect(page.getByTestId('shoporder-empty')).toBeVisible()
    await expect(page.getByTestId('shoporder-order-item-item-box')).toHaveCount(0)
  })

  test('submitted orders render plain values instead of editable controls', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()
    await page.getByTestId('shoporder-comments').fill('Keep this read only after submit')
    await expect
      .poll(async () => page.evaluate(() => {
        const state = window.__PHASE2_E2E_STATE__ as {
          shopOrders?: Array<{ id: string; comments?: string | null }>
        }
        return state.shopOrders?.find((order) => order.id === 'order-draft')?.comments ?? ''
      }))
      .toBe('Keep this read only after submit')
    await page.getByTestId('shoporder-submit').click()
    await confirmSubmitShopOrder(page)

    await expect(page.getByTestId('shoporder-comments')).toHaveCount(0)
    await expect(page.getByTestId('shoporder-comments-readonly')).toHaveText('Keep this read only after submit')
    await expect(page.getByTestId('shoporder-order-item-remove-item-box')).toHaveCount(0)
    await expect(page.getByTestId('shoporder-order-item-qty-readonly-item-box')).toHaveText('1')
  })

  test('submitted orders show the same order number in the workspace header and history list', async ({ page }) => {
    await gotoShopOrderApp(page)

    await expandAllCatalogFolders(page)
    await page.getByTestId('shoporder-add-item-box').click()
    await page.getByTestId('shoporder-submit').click()
    await confirmSubmitShopOrder(page)

    await expect(page.locator('.shop-orders-workspace-strip__identity')).toContainText('Order #20260604163341')
    await expect(page.locator('.shop-orders-history-list')).toContainText('Order #20260604163341')
  })

  test('starting a new order from submitted history clears the previous order state', async ({ page }) => {
    await gotoShopOrderApp(page)

    await page.getByTestId('shoporder-load-history').click()
    await page.locator('.shop-orders-history-row').filter({ hasText: 'Order #20260604145900' }).click()

    await expect(page.getByTestId('shoporder-comments-readonly')).toHaveText('Previous order')
    await expect(page.getByTestId('shoporder-comments')).toHaveCount(0)

    await page.getByTestId('shoporder-new-order').click()

    await expect(page.getByTestId('shoporder-comments')).toHaveValue('')
    await expect(page.getByTestId('shoporder-comments-readonly')).toHaveCount(0)
    await expect(page.getByTestId('shoporder-empty')).toBeVisible()
    await expect(page.getByTestId('shoporder-delivery-date')).toHaveValue('2026-06-11')
  })
})
