/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { setRecordCustomFields } from '@open-mercato/core/modules/entities/lib/helpers'
import { sanitizeCustomFieldHtmlRichTextValuesServer } from '@open-mercato/core/modules/entities/lib/htmlRichTextSanitizer'
import { E } from '#generated/entities.ids.generated'
import type { creditMemoCreateSchema, creditMemoUpdateSchema } from '../../data/validators'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { SalesCreditMemo, SalesCreditMemoLine } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  ...jest.requireActual('@open-mercato/core/modules/entities/lib/helpers'),
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/entities/lib/htmlRichTextSanitizer', () => ({
  sanitizeCustomFieldHtmlRichTextValuesServer: jest.fn(
    async (_em: unknown, { values }: { values: Record<string, unknown> }) => values,
  ),
}))

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({})),
}))

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const CREDIT_MEMO_ID = '44444444-4444-4444-8444-444444444444'
const SCOPE = { organizationId: ORGANIZATION_ID, tenantId: TENANT_ID }

type CreditMemoCreateInput = z.infer<typeof creditMemoCreateSchema>
type CreditMemoUpdateInput = z.infer<typeof creditMemoUpdateSchema>
type CreditMemoResult = { creditMemoId: string }

function makeCreditMemo(): SalesCreditMemo {
  return Object.assign(new SalesCreditMemo(), {
    id: CREDIT_MEMO_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    creditMemoNumber: 'CM-OLD',
    statusEntryId: null,
    status: null,
    reason: 'Stored reason',
    issueDate: new Date('2026-07-02T00:00:00.000Z'),
    currencyCode: 'EUR',
    subtotalNetAmount: '50',
    subtotalGrossAmount: '61.5',
    taxTotalAmount: '11.5',
    grandTotalNetAmount: '50',
    grandTotalGrossAmount: '61.5',
    metadata: null,
    customFieldSetId: null,
    updatedAt: new Date('2026-07-02T00:00:00.000Z'),
    deletedAt: null,
  })
}

function makeHarness(creditMemo: SalesCreditMemo) {
  const entityManager = {
    findOne: jest.fn(async () => creditMemo),
    find: jest.fn(async () => []),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) =>
      Object.assign(new SalesCreditMemo(), data),
    ),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    transactional: jest.fn(),
    getReference: jest.fn(),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  entityManager.fork.mockReturnValue(entityManager)
  entityManager.transactional.mockImplementation(
    async (work: (tx: typeof entityManager) => Promise<unknown>) => work(entityManager),
  )
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(entityManager as unknown as EntityManager),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    rbacService: asValue({ userHasAllFeatures: jest.fn(async () => true) }),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORGANIZATION_ID, sub: 'user-1' },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationScope: null,
    organizationIds: [ORGANIZATION_ID],
  }
  return { ctx, entityManager }
}

function getHandler<TInput>(id: string) {
  const handler = commandRegistry.get<TInput, CreditMemoResult>(id)
  if (!handler) throw new Error(`[internal] ${id} was not registered`)
  return handler
}

describe('credit memo custom fields', () => {
  const setRecordCustomFieldsMock = jest.mocked(setRecordCustomFields)
  const loadCustomFieldValuesMock = jest.mocked(loadCustomFieldValues)
  const sanitizeMock = jest.mocked(sanitizeCustomFieldHtmlRichTextValuesServer)

  beforeAll(async () => {
    commandRegistry.clear()
    await import('../documents')
  })

  beforeEach(() => {
    setRecordCustomFieldsMock.mockClear()
    sanitizeMock.mockClear()
    loadCustomFieldValuesMock.mockReset()
    loadCustomFieldValuesMock.mockResolvedValue({})
  })

  it.each(['create', 'update'] as const)(
    'the credit memo %s route folds cf_* and customFields into customFields',
    async (action) => {
      const { makeCrudRoute } = await import('@open-mercato/shared/lib/crud/factory')
      await import('../../api/credit-memos/route')
      const [{ actions }] = jest.mocked(makeCrudRoute).mock.calls[0]
      const mapInput = actions?.[action]?.mapInput
      if (!mapInput) throw new Error(`[internal] ${action} mapInput missing`)
      const { ctx } = makeHarness(makeCreditMemo())
      const raw = {
        ...SCOPE,
        id: CREDIT_MEMO_ID,
        currencyCode: 'EUR',
        cf_reason_code: 'damaged',
        customFields: { approved: false },
      }
      const mapped = await mapInput({ raw, parsed: raw, ctx })
      expect(mapped).toMatchObject({ customFields: { reason_code: 'damaged', approved: false } })
    },
  )

  it('sales.credit_memos.create stores custom fields without a custom field set', async () => {
    const { ctx, entityManager } = makeHarness(makeCreditMemo())
    const handler = getHandler<CreditMemoCreateInput>('sales.credit_memos.create')

    const result = await handler.execute(
      { ...SCOPE, creditMemoNumber: 'CM-NEW', currencyCode: 'EUR', customFields: { reason_code: '<p>damaged</p>' } },
      ctx,
    )

    expect(sanitizeMock).toHaveBeenCalledWith(entityManager, {
      entityId: E.sales.sales_credit_memo,
      ...SCOPE,
      values: { reason_code: '<p>damaged</p>' },
    })
    expect(setRecordCustomFieldsMock).toHaveBeenCalledWith(entityManager, {
      entityId: E.sales.sales_credit_memo,
      recordId: result.creditMemoId,
      ...SCOPE,
      values: { reason_code: '<p>damaged</p>' },
    })
    expect(entityManager.commit).toHaveBeenCalled()
  })

  it('sales.credit_memos.create undo removes the custom field values it stored', async () => {
    const { ctx, entityManager } = makeHarness(makeCreditMemo())
    const handler = getHandler<CreditMemoCreateInput>('sales.credit_memos.create')
    const input = { ...SCOPE, creditMemoNumber: 'CM-OLD', currencyCode: 'EUR', customFields: { reason_code: 'damaged' } }
    const after = { creditMemo: { id: CREDIT_MEMO_ID, ...SCOPE } }

    await handler.undo?.({ input, ctx, logEntry: { snapshotAfter: after } })

    expect(entityManager.nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
      entityId: E.sales.sales_credit_memo,
      recordId: CREDIT_MEMO_ID,
      ...SCOPE,
    })
    expect(entityManager.nativeDelete).toHaveBeenCalledWith(SalesCreditMemoLine, { creditMemo: CREDIT_MEMO_ID })
  })

  it('sales.credit_memos.create writes nothing when no custom fields are sent', async () => {
    const { ctx } = makeHarness(makeCreditMemo())
    const handler = getHandler<CreditMemoCreateInput>('sales.credit_memos.create')

    await handler.execute({ ...SCOPE, creditMemoNumber: 'CM-NEW', currencyCode: 'EUR' }, ctx)

    expect(setRecordCustomFieldsMock).not.toHaveBeenCalled()
  })

  it('sales.credit_memos.update stores custom fields, records them in the after snapshot, and undo resets them', async () => {
    const creditMemo = makeCreditMemo()
    const { ctx, entityManager } = makeHarness(creditMemo)
    const handler = getHandler<CreditMemoUpdateInput>('sales.credit_memos.update')
    loadCustomFieldValuesMock
      .mockResolvedValueOnce({ [CREDIT_MEMO_ID]: { cf_reason_code: 'damaged' } })
      .mockResolvedValueOnce({ [CREDIT_MEMO_ID]: { cf_reason_code: 'returned', cf_approved: true } })
    const input = { ...SCOPE, id: CREDIT_MEMO_ID, customFields: { reason_code: 'returned', approved: true } }

    const result = await handler.execute(input, ctx)

    expect(setRecordCustomFieldsMock).toHaveBeenCalledWith(entityManager, {
      entityId: E.sales.sales_credit_memo,
      recordId: CREDIT_MEMO_ID,
      ...SCOPE,
      values: { reason_code: 'returned', approved: true },
    })
    expect(entityManager.commit).toHaveBeenCalledTimes(1)
    expect(setRecordCustomFieldsMock.mock.invocationCallOrder[0])
      .toBeLessThan(entityManager.commit.mock.invocationCallOrder[0])

    const after = await handler.captureAfter?.(input, result, ctx)
    expect(after).toMatchObject({
      creditMemo: { customFields: { cf_reason_code: 'returned', cf_approved: true } },
    })
    const log = await handler.buildLog?.({ input, result, ctx, snapshots: { after } })
    expect(log?.changes).toMatchObject({
      customFields: {
        from: { cf_reason_code: 'damaged' },
        to: { cf_reason_code: 'returned', cf_approved: true },
      },
    })

    setRecordCustomFieldsMock.mockClear()
    await handler.undo?.({
      input,
      ctx,
      logEntry: { snapshotBefore: log?.snapshotBefore, snapshotAfter: log?.snapshotAfter },
    })
    expect(setRecordCustomFieldsMock).toHaveBeenCalledWith(entityManager, {
      entityId: E.sales.sales_credit_memo,
      recordId: CREDIT_MEMO_ID,
      ...SCOPE,
      values: { reason_code: 'damaged', approved: null },
    })
  })

  it('sales.credit_memos.update leaves custom fields alone when none are sent', async () => {
    const { ctx } = makeHarness(makeCreditMemo())
    const handler = getHandler<CreditMemoUpdateInput>('sales.credit_memos.update')
    loadCustomFieldValuesMock.mockResolvedValue({ [CREDIT_MEMO_ID]: { cf_reason_code: 'damaged' } })
    const input = { ...SCOPE, id: CREDIT_MEMO_ID, reason: 'New reason' }

    const result = await handler.execute(input, ctx)
    const after = await handler.captureAfter?.(input, result, ctx)
    const log = await handler.buildLog?.({ input, result, ctx, snapshots: { after } })
    await handler.undo?.({
      input,
      ctx,
      logEntry: { snapshotBefore: log?.snapshotBefore, snapshotAfter: log?.snapshotAfter },
    })

    expect(setRecordCustomFieldsMock).not.toHaveBeenCalled()
    expect(after).toMatchObject({ creditMemo: { customFields: { cf_reason_code: 'damaged' } } })
  })
})
