import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import { skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'sales', 'audit_logs'],
}

/**
 * TC-WMS-11525
 *
 * Undoing a sales order warehouse reassignment (A -> B) must put the order
 * back on warehouse A instead of reporting success and leaving B.
 *
 * Self-contained: creates its own order and warehouses, clears the assignment
 * and deletes every fixture in finally.
 */

type AssignmentResponse = { assignment?: { id?: string; warehouseId?: string } | null }
type AssignResponse = { assignmentId?: string }
type ActionsResponse = {
  items?: Array<{ commandId?: string; undoToken?: string | null; executionState?: string }>
}

async function assignWarehouse(
  request: APIRequestContext,
  token: string,
  orderId: string,
  warehouseId: string,
): Promise<string> {
  const { tenantId, organizationId } = getTokenScope(token)
  const response = await apiRequest(request, 'PUT', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, {
    token,
    data: { tenantId, organizationId, warehouseId },
  })
  expect(response.ok(), `PUT warehouse-assignment -> ${warehouseId}: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<AssignResponse>(response)
  expect(body?.assignmentId).toBeTruthy()
  return String(body?.assignmentId)
}

async function readAssignedWarehouseId(
  request: APIRequestContext,
  token: string,
  orderId: string,
): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, { token })
  expect(response.ok(), `GET warehouse-assignment: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<AssignmentResponse>(response)
  return body?.assignment?.warehouseId ?? null
}

test.describe('TC-WMS-11525: undoing a warehouse reassignment restores the previous warehouse', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('undo of the A -> B reassignment puts the order back on warehouse A', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const stamp = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()
    let restoreAcl: (() => Promise<void>) | null = null
    let orderId: string | null = null
    const warehouseIds: string[] = []

    try {
      restoreAcl = await ensureRoleFeatures(request, token, scope.tenantId, 'admin', [
        'wms.view',
        'wms.manage_reservations',
        'wms.manage_warehouses',
        'sales.orders.view',
      ])

      orderId = await createSalesOrderFixture(request, token)
      for (const suffix of ['A', 'B']) {
        const id = await createCrudFixture(request, token, '/api/wms/warehouses', {
          name: `QA Reassign Undo ${suffix} ${stamp}`,
          code: `QARU-${suffix}-${stamp}`,
          isActive: true,
        })
        warehouseIds.push(id)
      }
      const [warehouseA, warehouseB] = warehouseIds

      const assignmentId = await assignWarehouse(request, token, orderId, warehouseA)
      await assignWarehouse(request, token, orderId, warehouseB)
      expect(await readAssignedWarehouseId(request, token, orderId)).toBe(warehouseB)

      const actionsResponse = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceKind=wms.sales_order_warehouse_assignment&resourceId=${assignmentId}&undoableOnly=true&sortField=createdAt&sortDir=desc`,
        { token },
      )
      expect(actionsResponse.ok(), `GET audit actions: ${actionsResponse.status()}`).toBeTruthy()
      const actions = await readJsonSafe<ActionsResponse>(actionsResponse)
      const reassignment = actions?.items?.[0]
      expect(reassignment?.commandId).toBe('wms.sales-order.assign-warehouse')
      expect(reassignment?.undoToken).toBeTruthy()

      await undoOk(request, token, String(reassignment?.undoToken), 'warehouse reassignment A -> B')

      expect(await readAssignedWarehouseId(request, token, orderId)).toBe(warehouseA)
    } finally {
      if (orderId) {
        await apiRequest(request, 'DELETE', `/api/wms/sales-orders/${orderId}/warehouse-assignment`, { token }).catch(
          () => undefined,
        )
      }
      for (const id of warehouseIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', id)
      }
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      if (restoreAcl) await restoreAcl()
    }
  })
})
