jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (entity: unknown, filters: unknown) => unknown }, entity: unknown, filters: unknown) =>
    em.find(entity, filters),
  findOneWithDecryption: (em: { findOne: (entity: unknown, filters: unknown) => unknown }, entity: unknown, filters: unknown) =>
    em.findOne(entity, filters),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual<typeof import('../shared')>('../shared'),
  invalidateDictionaryKindCaches: jest.fn(async () => {}),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CustomerPipelineStage } from '../../data/entities'
import '../pipeline-stages'

const ids = {
  tenant: '550e8400-e29b-41d4-a716-446655440001',
  organization: '550e8400-e29b-41d4-a716-446655440002',
  otherOrganization: '550e8400-e29b-41d4-a716-446655440003',
  pipeline: '550e8400-e29b-41d4-a716-446655440010',
  otherPipeline: '550e8400-e29b-41d4-a716-446655440011',
  user: '550e8400-e29b-41d4-a716-446655440040',
}

type StageRow = {
  id: string
  tenantId: string
  organizationId: string
  pipelineId: string
  label: string
  order: number
  updatedAt: Date
}

const initialUpdatedAt = new Date('2026-10-25T10:00:00.000Z')

function stage(index: number, order: number, overrides: Partial<StageRow> = {}): StageRow {
  return {
    id: `550e8400-e29b-41d4-a716-4466554401${String(index).padStart(2, '0')}`,
    tenantId: ids.tenant,
    organizationId: ids.organization,
    pipelineId: ids.pipeline,
    label: `Stage ${index}`,
    order,
    updatedAt: new Date(initialUpdatedAt),
    ...overrides,
  }
}

function matches(row: StageRow, filters: Partial<StageRow>): boolean {
  return Object.entries(filters).every(([key, value]) => row[key as keyof StageRow] === value)
}

function createHarness(stages: StageRow[]) {
  const em = {
    fork: () => em,
    findOne: jest.fn(async (entity: unknown, filters: Partial<StageRow>) =>
      entity === CustomerPipelineStage ? stages.find((row) => matches(row, filters)) ?? null : null),
    find: jest.fn(async (entity: unknown, filters: Partial<StageRow>) =>
      entity === CustomerPipelineStage ? stages.filter((row) => matches(row, filters)) : []),
    upsert: jest.fn(async (_entity: unknown, values: Record<string, unknown>) => values),
    persist: jest.fn(),
    flush: jest.fn(async () => {}),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`[internal] Unexpected dependency ${name}`)
    },
  } as unknown as CommandRuntimeContext['container']
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: ids.user, tenantId: ids.tenant, orgId: ids.organization },
    selectedOrganizationId: ids.organization,
    organizationScope: null,
    organizationIds: [ids.organization],
  }
  return { em, ctx }
}

async function updateStage(ctx: CommandRuntimeContext, input: { id: string; order?: number; label?: string }) {
  const handler = commandRegistry.get('customers.pipeline-stages.update')
  if (!handler) throw new Error('[internal] customers.pipeline-stages.update is not registered')
  await handler.execute(input, ctx)
}

function boardOrder(stages: StageRow[]): string[] {
  return stages
    .filter((row) => row.pipelineId === ids.pipeline && row.organizationId === ids.organization)
    .slice()
    .sort((left, right) => left.order - right.order)
    .map((row) => row.label)
}

describe('customers.pipeline-stages.update order', () => {
  test('moving a stage later onto an occupied order shifts the stages in between back by one', async () => {
    const stages = [stage(1, 0), stage(2, 1), stage(3, 2), stage(4, 3)]
    const { ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[0].id, order: 2 })

    expect(stages.map((row) => row.order)).toEqual([2, 0, 1, 3])
    expect(boardOrder(stages)).toEqual(['Stage 2', 'Stage 3', 'Stage 1', 'Stage 4'])
    expect(stages[1].updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime())
    expect(stages[3].updatedAt).toEqual(initialUpdatedAt)
  })

  test('moving a stage earlier onto an occupied order shifts the stages in between forward by one', async () => {
    const stages = [stage(1, 0), stage(2, 1), stage(3, 2), stage(4, 3)]
    const { ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[3].id, order: 1 })

    expect(stages.map((row) => row.order)).toEqual([0, 2, 3, 1])
    expect(boardOrder(stages)).toEqual(['Stage 1', 'Stage 4', 'Stage 2', 'Stage 3'])
    expect(stages[0].updatedAt).toEqual(initialUpdatedAt)
  })

  test('keeps orders unique when stored orders have gaps', async () => {
    const stages = [stage(1, 0), stage(2, 2), stage(3, 4)]
    const { ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[0].id, order: 4 })

    expect(new Set(stages.map((row) => row.order)).size).toBe(stages.length)
    expect(boardOrder(stages)).toEqual(['Stage 2', 'Stage 3', 'Stage 1'])
  })

  test('only shifts stages of the same pipeline and organization', async () => {
    const stages = [
      stage(1, 0),
      stage(2, 1),
      stage(3, 1, { pipelineId: ids.otherPipeline }),
      stage(4, 1, { organizationId: ids.otherOrganization }),
    ]
    const { ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[0].id, order: 1 })

    expect(stages.map((row) => row.order)).toEqual([1, 0, 1, 1])
    expect(stages[2].updatedAt).toEqual(initialUpdatedAt)
    expect(stages[3].updatedAt).toEqual(initialUpdatedAt)
  })

  test('leaves siblings alone when the requested order is free', async () => {
    const stages = [stage(1, 0), stage(2, 1), stage(3, 2)]
    const { ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[0].id, order: 5 })

    expect(stages.map((row) => row.order)).toEqual([5, 1, 2])
    expect(stages[1].updatedAt).toEqual(initialUpdatedAt)
    expect(stages[2].updatedAt).toEqual(initialUpdatedAt)
  })

  test('does not read siblings when the order is not changed', async () => {
    const stages = [stage(1, 0), stage(2, 1)]
    const { em, ctx } = createHarness(stages)

    await updateStage(ctx, { id: stages[0].id, label: 'Renamed' })
    await updateStage(ctx, { id: stages[1].id, order: 1 })

    expect(em.find).not.toHaveBeenCalled()
    expect(stages.map((row) => row.order)).toEqual([0, 1])
  })
})
