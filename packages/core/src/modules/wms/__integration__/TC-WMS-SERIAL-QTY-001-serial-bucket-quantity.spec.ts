import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, ensureRoleFeatures, fetchBalance, fetchBalancesAtLocation, postAction, toNumber } from './helpers/wmsFixtures'
import { ensureEnglishLocale, fillCombobox, waitForInventoryMutationScope, WMS_INVENTORY_MUTATION_FEATURES } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type SerialFixture = {
  token: string
  scope: ReturnType<typeof getTokenScope>
  serialNumber: string
  warehouseId: string
  warehouseName: string
  locationId: string
  locationCode: string
  secondLocationId: string
  variantId: string
  variantSku: string
}

async function withSerialTrackedVariant(
  request: APIRequestContext,
  run: (fixture: SerialFixture) => Promise<void>,
): Promise<void> {
  const token = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenScope(token)
  const suffix = randomUUID().slice(0, 8)
  const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
    ...WMS_INVENTORY_MUTATION_FEATURES,
    'wms.receive_inventory',
  ])
  const owned = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const serialNumber = `SN-${suffix}`
  let productId: string | null = null
  let warehouseId: string | null = null
  let locationId: string | null = null
  let secondLocationId: string | null = null
  let profileId: string | null = null
  let variantId: string | null = null
  try {
    productId = await createProductFixture(request, token, { title: `TC-WMS-SERIAL-QTY ${suffix}`, sku: `SQ-P-${suffix}` })
    const variantSku = `SQ-V-${suffix}`
    variantId = await createVariantFixture(request, token, { productId, name: `SQ Variant ${suffix}`, sku: variantSku })
    const warehouseName = `TC-WMS-SERIAL-QTY WH ${suffix}`
    warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
      ...owned,
      name: warehouseName,
      code: `SQ${suffix}`,
      isActive: true,
    })
    const locationCode = `SQ-BIN-${suffix}`
    locationId = await createCrudFixture(request, token, '/api/wms/locations', {
      ...owned,
      warehouseId,
      code: locationCode,
      type: 'bin',
      isActive: true,
    })
    secondLocationId = await createCrudFixture(request, token, '/api/wms/locations', {
      ...owned,
      warehouseId,
      code: `SQ-BIN2-${suffix}`,
      type: 'bin',
      isActive: true,
    })
    profileId = await createCrudFixture(request, token, '/api/wms/inventory-profiles', {
      ...owned,
      catalogProductId: productId,
      catalogVariantId: variantId,
      defaultUom: 'pcs',
      defaultStrategy: 'fifo',
      trackSerial: true,
    })
    await run({ token, scope, serialNumber, warehouseId, warehouseName, locationId, locationCode, secondLocationId, variantId, variantSku })
  } finally {
    try {
      for (const stockLocationId of [locationId, secondLocationId]) {
        if (!warehouseId || !variantId || !stockLocationId) continue
        const balances = await fetchBalancesAtLocation(request, token, stockLocationId)
        for (const balance of balances.filter((row) => row.catalog_variant_id === variantId)) {
          const onHand = toNumber(balance.quantity_on_hand)
          if (onHand <= 0) continue
          await postAction(request, token, '/api/wms/inventory/adjust', {
            ...owned,
            warehouseId,
            locationId: stockLocationId,
            catalogVariantId: variantId,
            serialNumber,
            delta: -onHand,
            reason: 'cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          })
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', secondLocationId)
      await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, token, productId)
      await restoreAdminAcl()
    }
  }
}

test.describe('TC-WMS-SERIAL-QTY-001: a serial number holds at most one unit per location', () => {
  test('adjust, receive and cycle count refuse to put more than one unit on a serial, and the single unit still moves', async ({ request }) => {
    await withSerialTrackedVariant(request, async (fixture) => {
      const bucket = {
        tenantId: fixture.scope.tenantId,
        organizationId: fixture.scope.organizationId,
        warehouseId: fixture.warehouseId,
        locationId: fixture.locationId,
        catalogVariantId: fixture.variantId,
        serialNumber: fixture.serialNumber,
        performedBy: fixture.scope.userId,
      }
      const post = (path: string, data: Record<string, unknown>) =>
        apiRequest(request, 'POST', path, {
          token: fixture.token,
          data: { ...bucket, referenceType: 'manual', referenceId: randomUUID(), ...data },
        })
      const expectRefused = async (response: Awaited<ReturnType<typeof post>>) => {
        expect(response.status()).toBe(422)
        expect(await readJsonSafe<{ error?: string }>(response)).toMatchObject({ error: 'invalid_serial_quantity' })
      }
      const onHand = async () =>
        toNumber((await fetchBalance(request, fixture.token, fixture.warehouseId, fixture.variantId))?.quantity_on_hand)

      await expectRefused(await post('/api/wms/inventory/adjust', { delta: 5, reason: 'found stock' }))
      await expectRefused(await post('/api/wms/inventory/receive', { quantity: 3 }))
      expect(await onHand()).toBe(0)

      const added = await post('/api/wms/inventory/adjust', { delta: 1, reason: 'found stock' })
      expect(added.ok(), `adjust +1 failed: ${added.status()}`).toBeTruthy()
      await expectRefused(await post('/api/wms/inventory/adjust', { delta: 1, reason: 'found stock' }))
      await expectRefused(
        await post('/api/wms/inventory/cycle-count', { countedQuantity: 3, autoAdjust: true, reason: 'cycle count' }),
      )
      expect(await onHand()).toBe(1)

      const moved = await post('/api/wms/inventory/move', {
        fromLocationId: fixture.locationId,
        toLocationId: fixture.secondLocationId,
        quantity: 1,
        reason: 'relocate',
      })
      expect(moved.ok(), `move of the single unit failed: ${moved.status()}`).toBeTruthy()
      const atSource = await fetchBalancesAtLocation(request, fixture.token, fixture.locationId)
      expect(atSource.map((row) => toNumber(row.quantity_on_hand))).toEqual([0])
      const atTarget = await fetchBalancesAtLocation(request, fixture.token, fixture.secondLocationId)
      expect(atTarget.map((row) => toNumber(row.quantity_on_hand))).toEqual([1])
    })
  })

  test('the adjust dialog shows a translated message instead of storing 5 units on one serial', async ({
    page,
    request,
  }) => {
    test.slow()
    await withSerialTrackedVariant(request, async (fixture) => {
      await login(page, 'admin')
      await ensureEnglishLocale(page)
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)

      await page.getByRole('button', { name: 'Adjust inventory' }).click()
      const dialog = page.getByRole('dialog').filter({ hasText: /Adjust inventory/i }).first()
      await expect(dialog).toBeVisible()
      await fillCombobox(page, 'Search variant or SKU', fixture.variantSku, {
        scope: dialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, 'Select warehouse', fixture.warehouseName, {
        scope: dialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: 'Select location',
      })
      await fillCombobox(page, 'Select location', fixture.locationCode, {
        scope: dialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await dialog.locator('input[inputmode="decimal"]').fill('5')
      await dialog.getByPlaceholder('Optional — for serial-tracked variants').fill(fixture.serialNumber)
      await dialog.getByRole('combobox').filter({ hasText: 'Select reason' }).click()
      await page.getByRole('option', { name: 'Found stock' }).click()
      await dialog.getByRole('button', { name: 'Save adjustment' }).click()

      await expect(
        page.getByText('A serial number identifies one unit, so its quantity at a location can only be 0 or 1.').first(),
      ).toBeVisible({ timeout: 10_000 })
      await expect(dialog).toBeVisible()
      const balance = await fetchBalance(request, fixture.token, fixture.warehouseId, fixture.variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(0)
    })
  })
})
