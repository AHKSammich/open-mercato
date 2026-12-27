import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-SALES-CM-CF-001 — credit memo custom fields.
 *
 * The credit memo route dropped `cf_*` / `customFields` input and the update
 * command had no write path, so credit memo custom fields were never stored.
 */

const CREDIT_MEMOS = '/api/sales/credit-memos'
const DEFINITIONS = '/api/entities/definitions'
const CREDIT_MEMO_ENTITY = 'sales:sales_credit_memo'

type JsonMap = Record<string, unknown>

async function createDefinition(request: APIRequestContext, token: string, key: string): Promise<void> {
  const response = await apiRequest(request, 'POST', DEFINITIONS, {
    token,
    data: { entityId: CREDIT_MEMO_ENTITY, key, label: key, kind: 'text', formEditable: true, listVisible: true },
  })
  expect(response.ok(), `custom field definition create failed (${response.status()})`).toBeTruthy()
}

async function deleteDefinition(request: APIRequestContext, token: string, key: string): Promise<void> {
  try {
    const response = await apiRequest(request, 'DELETE', DEFINITIONS, { token, data: { entityId: CREDIT_MEMO_ENTITY, key } })
    if (!response.ok()) console.warn(`[TC-SALES-CM-CF-001] custom field definition ${key} delete failed (${response.status()})`)
  } catch (err) {
    console.warn(`[TC-SALES-CM-CF-001] custom field definition ${key} delete failed`, err)
  }
}

async function readCreditMemo(request: APIRequestContext, token: string, id: string): Promise<JsonMap | undefined> {
  const response = await apiRequest(request, 'GET', `${CREDIT_MEMOS}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status(), 'GET /api/sales/credit-memos should be 200').toBe(200)
  const body = await readJsonSafe<{ items?: JsonMap[] }>(response)
  return body?.items?.find((item) => item.id === id)
}

async function createCreditMemo(request: APIRequestContext, token: string, data: JsonMap) {
  const response = await apiRequest(request, 'POST', CREDIT_MEMOS, {
    token,
    data: { currencyCode: 'EUR', reason: 'TC-SALES-CM-CF-001', ...data },
  })
  expect(response.status(), 'POST /api/sales/credit-memos should be 201').toBe(201)
  const body = await readJsonSafe<{ creditMemoId?: string; id?: string }>(response)
  const creditMemoId = body?.creditMemoId ?? body?.id ?? null
  expect(typeof creditMemoId, 'credit memo create should return an id').toBe('string')
  return { creditMemoId: creditMemoId as string, operation: expectOperation(response, 'credit memo create') }
}

async function customFieldRowCount(creditMemoId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from custom_field_values where record_id = $1',
      [creditMemoId],
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

async function purgeCreditMemo(creditMemoId: string | null): Promise<void> {
  if (!creditMemoId) return
  await withClient(async (client) => {
    await client.query('delete from custom_field_values where record_id = $1', [creditMemoId])
    await client.query('delete from sales_credit_memo_lines where credit_memo_id = $1', [creditMemoId])
    await client.query('delete from sales_credit_memos where id = $1', [creditMemoId])
  })
}

test.describe('TC-SALES-CM-CF-001: credit memo custom fields', () => {
  test('stores custom fields on create and update, and update undo restores them', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const code = `cm_code_${stamp}`
    const extra = `cm_extra_${stamp}`
    let creditMemoId: string | null = null
    try {
      await createDefinition(request, token, code)
      await createDefinition(request, token, extra)

      ;({ creditMemoId } = await createCreditMemo(request, token, { [`cf_${code}`]: 'damaged' }))
      expect((await readCreditMemo(request, token, creditMemoId))?.[`cf_${code}`]).toBe('damaged')

      const response = await apiRequest(request, 'PUT', CREDIT_MEMOS, {
        token,
        data: { id: creditMemoId, customFields: { [code]: 'returned', [extra]: 'added' } },
      })
      expect(response.status(), 'PUT /api/sales/credit-memos should be 200').toBe(200)
      const update = expectOperation(response, 'credit memo update')
      const updated = await readCreditMemo(request, token, creditMemoId)
      expect(updated?.[`cf_${code}`]).toBe('returned')
      expect(updated?.[`cf_${extra}`]).toBe('added')

      const undo = await undoByToken(request, token, update.undoToken)
      expect(undo.status(), 'undo of an unchanged update should succeed').toBe(200)
      const restored = await readCreditMemo(request, token, creditMemoId)
      expect(restored?.[`cf_${code}`]).toBe('damaged')
      expect(restored?.[`cf_${extra}`] ?? null, 'the field the update added must be cleared').toBeNull()
    } finally {
      await purgeCreditMemo(creditMemoId)
      await deleteDefinition(request, token, code)
      await deleteDefinition(request, token, extra)
    }
  })

  test('create undo removes the custom field values it stored', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const token = await getAuthToken(request, 'admin')
    const field = `cm_undo_${Date.now()}`
    let creditMemoId: string | null = null
    try {
      await createDefinition(request, token, field)
      const created = await createCreditMemo(request, token, { customFields: { [field]: 'value' } })
      creditMemoId = created.creditMemoId
      expect(await customFieldRowCount(creditMemoId)).toBeGreaterThan(0)

      const undo = await undoByToken(request, token, created.operation.undoToken)
      expect(undo.status(), 'undo of a create should succeed').toBe(200)
      expect(await readCreditMemo(request, token, creditMemoId)).toBeUndefined()
      expect(await customFieldRowCount(creditMemoId), 'create undo must not leave custom-field rows behind').toBe(0)
    } finally {
      await purgeCreditMemo(creditMemoId)
      await deleteDefinition(request, token, field)
    }
  })
})
