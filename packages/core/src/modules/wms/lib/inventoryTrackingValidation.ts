import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

type InventoryTrackingProfile = {
  trackLot?: boolean | null
  trackSerial?: boolean | null
} | null

type InventoryTrackingInput = {
  lotId?: string | null
  serialNumber?: string | null
}

export function resolveInventoryTrackingError(
  profile: InventoryTrackingProfile,
  input: InventoryTrackingInput,
): 'lot_required' | 'serial_required' | null {
  if (profile?.trackLot && !input.lotId?.trim()) return 'lot_required'
  if (profile?.trackSerial && !input.serialNumber?.trim()) return 'serial_required'
  return null
}

export function enforceInventoryTrackingRequirements(
  profile: InventoryTrackingProfile,
  input: InventoryTrackingInput,
): void {
  const error = resolveInventoryTrackingError(profile, input)
  if (error) throw new CrudHttpError(422, { error })
}

const SERIAL_QUANTITY_EPSILON = 0.000001

export function resolveSerialBucketQuantityError(
  serialNumber: string | null | undefined,
  resultingQuantityOnHand: number,
): 'invalid_serial_quantity' | null {
  if (typeof serialNumber !== 'string' || serialNumber.trim().length === 0) return null
  if (Math.abs(resultingQuantityOnHand) < SERIAL_QUANTITY_EPSILON) return null
  if (Math.abs(resultingQuantityOnHand - 1) < SERIAL_QUANTITY_EPSILON) return null
  return 'invalid_serial_quantity'
}

export function assertSerialBucketQuantity(
  serialNumber: string | null | undefined,
  resultingQuantityOnHand: number,
): void {
  const error = resolveSerialBucketQuantityError(serialNumber, resultingQuantityOnHand)
  if (error) throw new CrudHttpError(422, { error })
}
