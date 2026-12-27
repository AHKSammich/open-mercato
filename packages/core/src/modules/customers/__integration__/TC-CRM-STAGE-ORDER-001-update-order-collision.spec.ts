import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-STAGE-ORDER-001: moving a pipeline stage with PUT onto an order held by a
 * sibling stage keeps every stage order in the pipeline unique.
 */
const PIPELINES = '/api/customers/pipelines'
const STAGES = '/api/customers/pipeline-stages'

type StageItem = { id: string; label: string; order: number }

async function createStage(request: APIRequestContext, token: string, pipelineId: string, label: string): Promise<string> {
  const res = await apiRequest(request, 'POST', STAGES, { token, data: { pipelineId, label } })
  const body = await readJsonSafe<{ id?: string }>(res)
  expect(res.ok(), `POST stage failed: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return expectId(body?.id, 'stage id')
}

async function listStages(request: APIRequestContext, token: string, pipelineId: string): Promise<StageItem[]> {
  const res = await apiRequest(request, 'GET', `${STAGES}?pipelineId=${encodeURIComponent(pipelineId)}`, { token })
  const body = await readJsonSafe<{ items?: StageItem[] }>(res)
  expect(res.ok(), `GET stages failed: ${res.status()}`).toBeTruthy()
  return body?.items ?? []
}

test.describe('TC-CRM-STAGE-ORDER-001: pipeline stage order stays unique on update', () => {
  test('PUT moving a stage onto a sibling order shifts the stages in between', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let pipelineId: string | null = null
    const stageIds: string[] = []

    try {
      const pipelineRes = await apiRequest(request, 'POST', PIPELINES, {
        token,
        data: { name: `TC-CRM-STAGE-ORDER-001 ${stamp}`, isDefault: false },
      })
      const pipelineBody = await readJsonSafe<{ id?: string }>(pipelineRes)
      expect(pipelineRes.ok(), `POST pipeline failed: ${pipelineRes.status()}`).toBeTruthy()
      pipelineId = expectId(pipelineBody?.id, 'pipeline id')

      for (const label of ['Lead', 'Qualified', 'Proposal', 'Won']) {
        stageIds.push(await createStage(request, token, pipelineId, `${label} ${stamp}`))
      }

      const before = await listStages(request, token, pipelineId)
      expect(before.map((item) => item.id)).toEqual(stageIds)
      const proposalOrder = before[2].order

      const updateRes = await apiRequest(request, 'PUT', STAGES, {
        token,
        data: { id: stageIds[0], order: proposalOrder },
      })
      expect(updateRes.ok(), `PUT stage failed: ${updateRes.status()}`).toBeTruthy()

      const after = await listStages(request, token, pipelineId)
      const orders = after.map((item) => item.order)
      expect(new Set(orders).size).toBe(after.length)
      expect(after.map((item) => item.id)).toEqual([stageIds[1], stageIds[2], stageIds[0], stageIds[3]])
    } finally {
      for (const stageId of stageIds.reverse()) {
        await apiRequest(request, 'DELETE', STAGES, { token, data: { id: stageId } }).catch(() => undefined)
      }
      if (pipelineId) {
        await apiRequest(request, 'DELETE', PIPELINES, { token, data: { id: pipelineId } }).catch(() => undefined)
      }
    }
  })
})
