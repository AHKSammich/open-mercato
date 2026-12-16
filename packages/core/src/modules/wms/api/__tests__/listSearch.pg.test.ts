/** @jest-environment node */
/**
 * Real-Postgres check of the WMS inventory list search (#10094) on both query engines, with the
 * default search configuration (OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS off) and search tokens
 * present for every row, the state a deployment is in once the query index has run.
 *
 * The search must find the typed text anywhere in the serial number or warehouse code: no splitting
 * on separators, no word-prefix-only matching, and a short term must still filter.
 *
 * Runs only when OM_SEARCH_TOKENS_PG_URL points at a database (like the other *.pg.test.ts files).
 */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../../../query_index/lib/engine'
import wmsSearchConfig from '../../search'
import { buildInventoryListSearchOrFilters } from '../listSearch'

const databaseUrl = process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = databaseUrl ? describe : describe.skip

const BALANCE = 'wms:inventory_balance'
const WAREHOUSE = 'wms:warehouse'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '44444444-4444-4444-8444-444444444444'

// The stub EntityManager below carries no ORM metadata, so both engines resolve each entity to its
// fallback table name (`wms:inventory_balance` -> `inventory_balances`); the columns match the real
// `wms_inventory_balances`, `wms_warehouses` and `catalog_product_variants` tables.

describePostgres('WMS inventory list search matches the typed text anywhere (#10094)', () => {
  const originalEnv = { ...process.env }
  let previousConfigs: ReturnType<typeof getSearchModuleConfigs>
  let pool: Pool
  let db: Kysely<any>
  let schema: string

  const northId = randomUUID()
  const southId = randomUUID()
  const rows = {
    sn1: { id: randomUUID(), serial: 'SN-0001', warehouseId: northId },
    sn2: { id: randomUUID(), serial: 'SN-0002', warehouseId: northId },
    sn3: { id: randomUUID(), serial: 'SN0003', warehouseId: northId },
    cable5: { id: randomUUID(), serial: 'CAB-5M-01', warehouseId: southId },
    cable10: { id: randomUUID(), serial: 'CAB-10M-01', warehouseId: southId },
  }
  const idOf = Object.fromEntries(Object.entries(rows).map(([key, row]) => [row.id, key]))

  async function seedTokens(entityType: string, entityId: string, field: string, text: string) {
    const { hashes } = tokenizeIndexField(text, resolveSearchConfig(), { enablePartials: true })
    if (!hashes.length) return
    await db
      .insertInto('search_tokens')
      .values(hashes.map((tokenHash) => ({
        id: randomUUID(),
        entity_type: entityType,
        entity_id: entityId,
        field,
        token_hash: tokenHash,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      })))
      .execute()
  }

  function buildEngines(): Array<[string, QueryEngine]> {
    const em = { getKysely: () => db } as unknown as EntityManager
    const service = {
      getEncryptedFieldNames: async () => [],
      getEncryptedFieldNamesBatch: async (entities: readonly string[]) =>
        new Map(entities.map((entity) => [entity, [] as string[]] as const)),
    } as any
    const basic = new BasicQueryEngine(em, undefined, () => service)
    const hybrid = new HybridQueryEngine(em, basic, undefined, undefined, () => service)
    return [['basic', basic], ['hybrid', hybrid]]
  }

  async function searchBalances(engine: QueryEngine, term: string): Promise<string[]> {
    const ctx = {
      auth: { tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      container: { resolve: () => engine },
    } as unknown as CrudCtx
    const $or = await buildInventoryListSearchOrFilters(ctx, term, escapeLikePattern)
    const result = await engine.query<{ id: string }>(BALANCE, {
      fields: ['id'],
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      filters: { $or },
      page: { page: 1, pageSize: 100 },
    })
    return result.items.map((row) => idOf[String(row.id)] ?? String(row.id)).sort()
  }

  beforeAll(async () => {
    previousConfigs = getSearchModuleConfigs()
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'false'
    registerSearchModuleConfigs([wmsSearchConfig])
    clearSearchFieldPolicyCache()

    schema = `wms_list_search_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })

    await sql`create table inventory_balances (
      id uuid primary key,
      warehouse_id uuid not null,
      catalog_variant_id uuid,
      serial_number text,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table warehouses (
      id uuid primary key,
      name text not null,
      code text not null,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table catalog_product_variants (
      id uuid primary key,
      name text,
      sku text,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table entity_indexes (
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      doc jsonb not null,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table entity_index_coverage (
      entity_type text not null,
      tenant_id uuid,
      organization_id uuid,
      base_count int not null default 0,
      indexed_count int not null default 0,
      updated_at timestamptz not null default now()
    )`.execute(db)
    await sql`create table search_tokens (
      id uuid primary key,
      entity_type text not null,
      entity_id text not null,
      field text not null,
      token_hash text not null,
      token text,
      tenant_id uuid,
      organization_id uuid
    )`.execute(db)
    await sql`create table custom_field_defs (
      id uuid primary key,
      entity_id text not null,
      key text not null,
      kind text not null,
      config_json jsonb,
      is_active boolean not null default true,
      tenant_id uuid,
      organization_id uuid,
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table custom_field_values (
      id uuid primary key,
      entity_id text not null,
      record_id text not null,
      field_key text not null,
      value_text text,
      value_multiline text,
      tenant_id uuid,
      organization_id uuid,
      deleted_at timestamptz
    )`.execute(db)

    const warehouses = [
      { id: northId, name: 'North Depot', code: 'NORTH-1' },
      { id: southId, name: 'South Depot', code: 'SOUTH-2' },
    ]
    for (const warehouse of warehouses) {
      await sql`insert into warehouses (id, name, code, tenant_id, organization_id)
        values (${warehouse.id}::uuid, ${warehouse.name}, ${warehouse.code}, ${TENANT_ID}::uuid, ${ORG_ID}::uuid)`.execute(db)
      await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc)
        values (${WAREHOUSE}, ${warehouse.id}, ${ORG_ID}::uuid, ${TENANT_ID}::uuid, ${JSON.stringify({ id: warehouse.id, name: warehouse.name, code: warehouse.code })}::jsonb)`.execute(db)
      await seedTokens(WAREHOUSE, warehouse.id, 'name', warehouse.name)
      await seedTokens(WAREHOUSE, warehouse.id, 'code', warehouse.code)
    }
    for (const row of Object.values(rows)) {
      await sql`insert into inventory_balances (id, warehouse_id, serial_number, tenant_id, organization_id)
        values (${row.id}::uuid, ${row.warehouseId}::uuid, ${row.serial}, ${TENANT_ID}::uuid, ${ORG_ID}::uuid)`.execute(db)
      await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc)
        values (${BALANCE}, ${row.id}, ${ORG_ID}::uuid, ${TENANT_ID}::uuid, ${JSON.stringify({ id: row.id, serial_number: row.serial, warehouse_id: row.warehouseId })}::jsonb)`.execute(db)
      await seedTokens(BALANCE, row.id, 'serial_number', row.serial)
    }
    await sql`insert into entity_index_coverage (entity_type, tenant_id, organization_id, base_count, indexed_count) values
      (${BALANCE}, ${TENANT_ID}::uuid, ${ORG_ID}::uuid, 5, 5),
      (${WAREHOUSE}, ${TENANT_ID}::uuid, ${ORG_ID}::uuid, 2, 2)
    `.execute(db)
  })

  beforeEach(() => {
    clearSearchTokenPresenceCache()
    clearEncryptedLikeFieldsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
  })

  afterAll(async () => {
    process.env = originalEnv
    registerSearchModuleConfigs(previousConfigs)
    clearSearchFieldPolicyCache()
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  const cases: Array<[string, string[]]> = [
    // The reporter's examples.
    ['SN', ['sn1', 'sn2', 'sn3']],
    ['0001', ['sn1']],
    ['XQ-0001', []],
    ['SM-0001', []],
    ['SN-9999', []],
    ['5m', ['cable5']],
    // Text inside a word, which the word-prefix token index cannot answer.
    ['0003', ['sn3']],
    ['N-000', ['sn1', 'sn2']],
    ['B-10M', ['cable10']],
    // Warehouse code, matched anywhere in the code.
    ['ORTH-1', ['sn1', 'sn2', 'sn3']],
  ]

  it.each(cases)('search %p returns exactly the rows that contain it', async (term, expected) => {
    for (const [name, engine] of buildEngines()) {
      expect({ engine: name, term, rows: await searchBalances(engine, term) }).toEqual({ engine: name, term, rows: expected })
    }
  })
})
