import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type JsonRecord = Record<string, unknown>

async function createOrder(request: APIRequestContext, token: string, marker: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: marker, unitPriceNet: 100, unitPriceGross: 100 }],
    },
  })
  expect(response.status(), 'create order').toBe(201)
  return expectId((await readJsonSafe<JsonRecord>(response))?.id, 'order id')
}

async function postPayment(request: APIRequestContext, token: string, data: JsonRecord) {
  const response = await apiRequest(request, 'POST', '/api/sales/payments', { token, data })
  return { status: response.status(), body: await readJsonSafe<JsonRecord>(response) }
}

async function movePayment(request: APIRequestContext, token: string, id: string, orderId: string) {
  const response = await apiRequest(request, 'PUT', '/api/sales/payments', { token, data: { id, orderId } })
  expect(response.status(), 'move payment').toBe(200)
}

test.describe('TC-SALES-R5-SA2c: payment operation key follows a payment moved to another order', () => {
  test('a replay on the order a keyed payment left is refused as retired, and moving it back re-links the key', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa2c-${randomUUID()}`
    const operationKey = `checkout:${randomUUID()}:payment`
    const orderIds: string[] = []
    let paymentId: string | null = null
    try {
      const originOrderId = await createOrder(request, token, `${marker}-origin`)
      orderIds.push(originOrderId)
      const destinationOrderId = await createOrder(request, token, `${marker}-destination`)
      orderIds.push(destinationOrderId)

      const created = await postPayment(request, token, { orderId: originOrderId, amount: 25, currencyCode: 'USD', operationKey })
      expect(created.status).toBe(201)
      paymentId = expectId(created.body?.id, 'payment id')

      await movePayment(request, token, paymentId, destinationOrderId)
      const replayOnOrigin = await postPayment(request, token, { orderId: originOrderId, amount: 25, currencyCode: 'USD', operationKey })
      expect(replayOnOrigin.status).toBe(409)
      expect(replayOnOrigin.body).toMatchObject({ code: 'payment_operation_key_retired' })

      await movePayment(request, token, paymentId, originOrderId)
      const replayAfterReturn = await postPayment(request, token, { orderId: originOrderId, amount: 25, currencyCode: 'USD', operationKey })
      expect(replayAfterReturn.status).toBe(201)
      expect(replayAfterReturn.body).toMatchObject({ id: paymentId, duplicate: true })
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/sales/payments', paymentId)
      for (const orderId of orderIds) await deleteGeneralEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
