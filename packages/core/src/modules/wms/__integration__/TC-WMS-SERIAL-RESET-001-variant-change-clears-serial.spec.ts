import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ensureRoleFeatures } from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  fillCombobox,
  inventoryOperationsSection,
  waitForInventoryMutationScope,
  WMS_INVENTORY_MUTATION_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const SERIAL_PLACEHOLDER = 'Optional — for serial-tracked variants'

async function expectSerialClearedOnVariantChange(
  page: Page,
  dialog: Locator,
  firstSku: string,
  secondSku: string,
  serialNumber: string,
) {
  await fillCombobox(page, 'Search variant or SKU', firstSku, {
    scope: dialog,
    suggestionsApiPath: '/api/wms/catalog-variant-labels',
  })
  const serialInput = dialog.getByPlaceholder(SERIAL_PLACEHOLDER, { exact: true })
  await serialInput.fill(serialNumber)
  await expect(serialInput).toHaveValue(serialNumber)

  await fillCombobox(page, 'Search variant or SKU', secondSku, {
    scope: dialog,
    suggestionsApiPath: '/api/wms/catalog-variant-labels',
  })

  await expect(serialInput).toHaveValue('')
}

test.describe('TC-WMS-SERIAL-RESET-001 stock dialogs drop the serial number when the variant changes', () => {
  test('adjust and receive dialogs clear the serial entered for the previous variant', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const firstSku = `TCSRA-${suffix}`
    const secondSku = `TCSRB-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_INVENTORY_MUTATION_FEATURES],
    )

    let productId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-SERIAL-RESET Product ${suffix}`,
        sku: `TCSRP-${suffix}`,
      })
      await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-SERIAL-RESET First ${suffix}`,
        sku: firstSku,
      })
      await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-SERIAL-RESET Second ${suffix}`,
        sku: secondSku,
      })

      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await page.getByRole('button', { name: 'Adjust inventory' }).click()
      const adjustDialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(adjustDialog).toBeVisible()
      await expectSerialClearedOnVariantChange(page, adjustDialog, firstSku, secondSku, `SN-ADJ-${suffix}`)
      await adjustDialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(adjustDialog).toHaveCount(0)

      await inventoryOperationsSection(page).getByRole('button', { name: 'Receive' }).click()
      const receiveDialog = page.getByRole('dialog').filter({ hasText: /Receive inventory/i }).first()
      await expect(receiveDialog).toBeVisible()
      await expectSerialClearedOnVariantChange(page, receiveDialog, firstSku, secondSku, `SN-RCV-${suffix}`)
    } finally {
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
