/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { assertSerialBucketQuantity, enforceInventoryTrackingRequirements } from '../inventoryTrackingValidation'

describe('enforceInventoryTrackingRequirements', () => {
  it('requires lot when profile.trackLot is true', () => {
    expect(() =>
      enforceInventoryTrackingRequirements({ trackLot: true, trackSerial: false }, {}),
    ).toThrow(CrudHttpError)
    try {
      enforceInventoryTrackingRequirements({ trackLot: true }, { lotId: null })
    } catch (error) {
      expect(error).toBeInstanceOf(CrudHttpError)
      expect((error as CrudHttpError).status).toBe(422)
      expect((error as CrudHttpError).body).toMatchObject({ error: 'lot_required' })
    }
  })

  it('requires serial when profile.trackSerial is true', () => {
    expect(() =>
      enforceInventoryTrackingRequirements({ trackLot: false, trackSerial: true }, { lotId: 'lot-1' }),
    ).toThrow(CrudHttpError)
    try {
      enforceInventoryTrackingRequirements({ trackSerial: true }, { serialNumber: '  ' })
    } catch (error) {
      expect((error as CrudHttpError).body).toMatchObject({ error: 'serial_required' })
    }
  })

  it('allows receive when tracking fields satisfy the profile', () => {
    expect(() =>
      enforceInventoryTrackingRequirements(
        { trackLot: true, trackSerial: true },
        { lotId: 'lot-1', serialNumber: 'SN-1' },
      ),
    ).not.toThrow()
  })
})

describe('assertSerialBucketQuantity', () => {
  it.each([
    ['no serial number', null, 5],
    ['a blank serial number', '  ', 5],
    ['an empty serial bucket', 'SN-1', 0],
    ['a single serial unit', 'SN-1', 1],
  ])('allows %s', (_label, serialNumber, quantity) => {
    expect(() => assertSerialBucketQuantity(serialNumber, quantity)).not.toThrow()
  })

  it.each([5, 2, 0.5, -1])('refuses a serial bucket that would hold %s', (quantity) => {
    expect(() => assertSerialBucketQuantity('SN-1', quantity)).toThrow(
      expect.objectContaining({ status: 422, body: { error: 'invalid_serial_quantity' } }),
    )
  })
})
