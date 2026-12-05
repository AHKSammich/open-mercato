import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalance,
  fetchMovements,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

test.describe('TC-WMS-MOVE-SELF-001: inventory move to the same location', () => {
  test('refuses a move whose source and destination are the same location and records no transfer', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(token)
    const suffix = randomUUID().slice(0, 8)
    const restoreAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let stock = 0

    try {
      productId = await createCrudFixture(request, token, '/api/catalog/products', {
        title: `TC-WMS-MOVE-SELF ${suffix}`,
        sku: `TCWMS-P-${suffix}`,
        description:
          'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
      })
      variantId = await createCrudFixture(request, token, '/api/catalog/variants', {
        productId,
        name: `TC-WMS-MOVE-SELF Variant ${suffix}`,
        sku: `TCWMS-${suffix}`,
        isActive: true,
      })
      warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-MOVE-SELF ${suffix}`,
        code: `TCWMS${suffix}`,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, token, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `TCWMS-BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      await postAction(request, token, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: 5,
        reason: 'TC-WMS-MOVE-SELF seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      stock = 5

      const response = await apiRequest(request, 'POST', '/api/wms/inventory/move', {
        token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          fromLocationId: locationId,
          toLocationId: locationId,
          catalogVariantId: variantId,
          quantity: 2,
          reason: 'TC-WMS-MOVE-SELF move',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        },
      })

      expect(response.status()).toBe(422)
      const body = await readJsonSafe<{ error?: string }>(response)
      expect(body?.error).toBe('invalid_location')

      const transfers = await fetchMovements(request, token, {
        warehouseId,
        catalogVariantId: variantId,
        type: 'transfer',
      })
      expect(transfers).toHaveLength(0)
      const balance = await fetchBalance(request, token, warehouseId, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(5)
    } finally {
      try {
        if (warehouseId && locationId && variantId && stock > 0) {
          await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
            token,
            data: {
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              warehouseId,
              locationId,
              catalogVariantId: variantId,
              delta: -stock,
              reason: 'TC-WMS-MOVE-SELF cleanup',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scope.userId,
            },
          }).catch(() => null)
        }
        await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
        await deleteGeneralEntityIfExists(request, token, '/api/catalog/variants', variantId)
        await deleteGeneralEntityIfExists(request, token, '/api/catalog/products', productId)
      } finally {
        await restoreAcl()
      }
    }
  })
})
