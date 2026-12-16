import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type SerialListResponse = { items?: Array<{ serial_number?: string | null }> }

async function searchSerials(
  request: APIRequestContext,
  token: string,
  path: string,
  warehouseId: string,
  search: string,
): Promise<string[]> {
  const params = new URLSearchParams({ warehouseId, search, page: '1', pageSize: '100' })
  const response = await apiRequest(request, 'GET', `${path}?${params.toString()}`, { token })
  expect(response.status(), `GET ${path} should answer 200`).toBe(200)
  const body = await readJsonSafe<SerialListResponse>(response)
  return (body?.items ?? []).map((item) => String(item.serial_number ?? '')).sort((left, right) => left.localeCompare(right))
}

test.describe('TC-WMS-10094: inventory search matches the typed text anywhere', () => {
  test('balance and movement search find serials and warehouse codes by any part of the value', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8).toUpperCase()
    const warehouseCode = `TCW${stamp}`
    // Hex stamps never contain S, N, X or Q, so the short terms below only hit these fixtures.
    const serials = [`SN-${stamp}-0001`, `SN-${stamp}-0002`, `ZZ${stamp}0003`]
    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.receive_inventory',
    ])

    try {
      productId = await createProductFixture(request, adminToken, { title: `TC-WMS-10094 ${stamp}`, sku: `TCW10094-P-${stamp}` })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-10094 Variant ${stamp}`,
        sku: `TCW10094-${stamp}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-10094 WH ${stamp}`,
        code: warehouseCode,
        isActive: true,
        timezone: 'UTC',
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-${stamp}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pc',
        defaultStrategy: 'fifo',
        trackSerial: true,
      })
      for (const serialNumber of serials) {
        await postAction(request, adminToken, '/api/wms/inventory/receive', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId,
          catalogVariantId: variantId,
          serialNumber,
          quantity: 1,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        })
      }
      const fixtureWarehouseId = warehouseId
      const sortedSerials = [...serials].sort((left, right) => left.localeCompare(right))

      for (const path of ['/api/wms/inventory/balances', '/api/wms/inventory/movements']) {
        // Wait until the query index has caught up with the received units.
        await expect
          .poll(() => searchSerials(request, adminToken, path, fixtureWarehouseId, serials[0]), { timeout: 15_000 })
          .toEqual([serials[0]])

        const cases: Array<[string, string[]]> = [
          ['SN', [serials[0], serials[1]]],
          ['0001', [serials[0]]],
          [`XQ-${stamp}-0001`, []],
          [`${stamp.slice(4)}0003`, [serials[2]]],
          [warehouseCode.slice(1), sortedSerials],
        ]
        for (const [search, expected] of cases) {
          expect(
            await searchSerials(request, adminToken, path, fixtureWarehouseId, search),
            `${path} search "${search}" should return only the rows that contain it`,
          ).toEqual(expected)
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
