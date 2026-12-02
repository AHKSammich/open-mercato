/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { SalesOrderWarehouseAssignment, Warehouse } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: jest.Mock }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
}))

const TENANT = 'tenant-1'
const ORG = 'org-1'

function createEm() {
  const persisted: unknown[] = []
  const em = {
    persisted,
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => {
      const record = { id: 'assignment-new', ...payload }
      persisted.push(record)
      return record
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

describe('wms sales order warehouse assignment commands', () => {
  beforeAll(async () => {
    await import('../sales-order-assignment')
  })

  it('assigns a warehouse to a sales order', async () => {
    const em = createEm()
    em.findOne
      .mockResolvedValueOnce({
        id: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
        isActive: true,
      })
      .mockResolvedValueOnce(null)

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')
    const result = await handler!.execute!(
      {
        salesOrderId: 'order-1',
        warehouseId: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
      },
      createCtx(em),
    )

    expect(result).toEqual({
      assignmentId: 'assignment-new',
      warehouseId: 'warehouse-1',
    })
    expect(em.create).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
  })

  it('rejects an unassignment outside the actor organization before reading the assignment', async () => {
    const em = createEm()
    const handler = commandRegistry.get('wms.sales-order.unassign-warehouse')
    const input = { salesOrderId: 'order-1', tenantId: TENANT, organizationId: 'org-2' }

    await expect(handler!.prepare!(input, createCtx(em))).rejects.toMatchObject({ status: 403 })
    await expect(handler!.execute!(input, createCtx(em))).rejects.toMatchObject({ status: 403 })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('soft-deletes an explicit assignment on unassign', async () => {
    const em = createEm()
    const existing = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: { id: 'warehouse-1' },
      deletedAt: null as Date | null,
    }
    em.findOne.mockResolvedValue(existing)

    const handler = commandRegistry.get('wms.sales-order.unassign-warehouse')
    const result = await handler!.execute!(
      {
        salesOrderId: 'order-1',
        tenantId: TENANT,
        organizationId: ORG,
      },
      createCtx(em),
    )

    expect(result).toEqual({ ok: true })
    expect(existing.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalled()
  })

  describe('undo of a warehouse reassignment', () => {
    const warehouseA = { id: 'warehouse-a', tenantId: TENANT, organizationId: ORG, isActive: true, deletedAt: null }
    const warehouseB = { id: 'warehouse-b', tenantId: TENANT, organizationId: ORG, isActive: true, deletedAt: null }
    const input = { salesOrderId: 'order-1', warehouseId: warehouseB.id, tenantId: TENANT, organizationId: ORG }

    function createReassignmentEm() {
      const em = createEm()
      const assignment = {
        id: 'assignment-1',
        salesOrderId: 'order-1',
        warehouse: warehouseA as { id: string },
        notes: null as string | null,
        organizationId: ORG,
        tenantId: TENANT,
        deletedAt: null as Date | null,
      }
      em.findOne.mockImplementation(async (entity: unknown, filters: { id?: string }) => {
        if (entity === Warehouse) return [warehouseA, warehouseB].find((row) => row.id === filters.id) ?? null
        if (entity === SalesOrderWarehouseAssignment) {
          if ('id' in filters) return filters.id === assignment.id ? assignment : null
          return assignment
        }
        return null
      })
      return { em, assignment }
    }

    function snapshotOf(assignment: ReturnType<typeof createReassignmentEm>['assignment'], warehouseId: string) {
      return {
        id: assignment.id,
        salesOrderId: assignment.salesOrderId,
        warehouseId,
        notes: null,
        organizationId: ORG,
        tenantId: TENANT,
      }
    }

    it('restores the previous warehouse from the log the command bus records', async () => {
      const { em, assignment } = createReassignmentEm()
      const ctx = createCtx(em)
      const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!

      const prepared = (await handler.prepare!(input, ctx)) ?? {}
      const result = await handler.execute(input, ctx)
      const after = await handler.captureAfter!(input, result, ctx)
      const log = await handler.buildLog!({ input, result, ctx, snapshots: { ...prepared, after } })
      expect(assignment.warehouse.id).toBe(warehouseB.id)

      await handler.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })

      expect(assignment.warehouse.id).toBe(warehouseA.id)
      expect(assignment.deletedAt).toBeNull()
    })

    it('removes a first-time assignment from the log the command bus records', async () => {
      const em = createEm()
      const stored: { row: { id: string; warehouse: { id: string }; deletedAt: Date | null } | null } = { row: null }
      em.findOne.mockImplementation(async (entity: unknown, filters: { id?: string }) => {
        if (entity === Warehouse) return [warehouseA, warehouseB].find((row) => row.id === filters.id) ?? null
        const row = stored.row
        if (entity === SalesOrderWarehouseAssignment && row) {
          if ('id' in filters) return filters.id === row.id ? row : null
          return row
        }
        return null
      })
      em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => {
        const row = { id: 'assignment-new', deletedAt: null, warehouse: warehouseB, ...payload }
        stored.row = row
        return row
      })
      const ctx = createCtx(em)
      const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!

      const prepared = (await handler.prepare!(input, ctx)) ?? {}
      const result = await handler.execute(input, ctx)
      const after = await handler.captureAfter!(input, result, ctx)
      const log = await handler.buildLog!({ input, result, ctx, snapshots: { ...prepared, after } })

      await handler.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })

      expect(stored.row?.deletedAt).toBeInstanceOf(Date)
    })

    it('restores the previous warehouse from a log recorded with the nested after snapshot', async () => {
      const { em, assignment } = createReassignmentEm()
      assignment.warehouse = warehouseB
      const ctx = createCtx(em)
      const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!

      await handler.undo!({
        input,
        ctx,
        logEntry: {
          commandPayload: {
            undo: {
              before: snapshotOf(assignment, warehouseA.id),
              after: { after: snapshotOf(assignment, warehouseB.id) },
            },
          },
        },
      })

      expect(assignment.warehouse.id).toBe(warehouseA.id)
      expect(assignment.deletedAt).toBeNull()
    })
  })
})
