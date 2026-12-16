import {
  clearSearchFieldPolicyCache,
  isPlaintextBypassField,
  resolveEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import {
  getSearchModuleConfigs,
  registerSearchModuleConfigs,
  type SearchModuleConfig,
} from '@open-mercato/shared/modules/search'
import wmsSearchConfig from '../search'

// #10094: the inventory list search must match the typed text anywhere in these identifiers.
// Declaring them as literal search fields keeps a plaintext column on SQL ILIKE instead of the
// lossy search-token rewrite (which splits on separators and only indexes word prefixes).
const LITERAL_FIELDS: Array<[string, string]> = [
  ['wms:inventory_balance', 'serial_number'],
  ['wms:inventory_movement', 'serial_number'],
  ['wms:inventory_movement', 'reason_code'],
  ['wms:inventory_reservation', 'serial_number'],
  ['wms:warehouse', 'code'],
]

let savedConfigs: SearchModuleConfig[] = []

beforeEach(() => {
  savedConfigs = getSearchModuleConfigs()
  registerSearchModuleConfigs([wmsSearchConfig])
  clearSearchFieldPolicyCache()
})

afterEach(() => {
  registerSearchModuleConfigs(savedConfigs)
  clearSearchFieldPolicyCache()
})

describe('wms search field policy (#10094)', () => {
  it.each(LITERAL_FIELDS)('declares %s.%s as a literal search field', (entityId, field) => {
    const policy = resolveEntitySearchFieldPolicy(entityId, resolveSearchConfig())
    expect(isPlaintextBypassField(policy, field)).toBe(true)
  })

  it('keeps free-text fields on word matching', () => {
    const config = resolveSearchConfig()
    expect(isPlaintextBypassField(resolveEntitySearchFieldPolicy('wms:warehouse', config), 'name')).toBe(false)
    expect(isPlaintextBypassField(resolveEntitySearchFieldPolicy('wms:inventory_movement', config), 'reason')).toBe(false)
  })

  it('adds the inventory list entries as policy-only, so global search does not start indexing them', () => {
    const inventoryEntities = wmsSearchConfig.entities.filter((entity) =>
      ['wms:inventory_balance', 'wms:inventory_movement', 'wms:inventory_reservation'].includes(String(entity.entityId)),
    )
    expect(inventoryEntities).toHaveLength(3)
    for (const entity of inventoryEntities) {
      expect(entity.enabled).toBe(false)
      expect(entity.buildSource).toBeUndefined()
    }
  })
})
