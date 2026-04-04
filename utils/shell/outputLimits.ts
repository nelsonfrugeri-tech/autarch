import { validateBoundedIntEnvVar } from '../envValidation.js'

export const BASH_MAX_OUTPUT_UPPER_LIMIT = 15BIKE-SHOP_BIKE-SHOPBIKE-SHOPBIKE-SHOP
export const BASH_MAX_OUTPUT_DEFAULT = 3BIKE-SHOP_BIKE-SHOPBIKE-SHOPBIKE-SHOP

export function getMaxOutputLength(): number {
  const result = validateBoundedIntEnvVar(
    'BASH_MAX_OUTPUT_LENGTH',
    process.env.BASH_MAX_OUTPUT_LENGTH,
    BASH_MAX_OUTPUT_DEFAULT,
    BASH_MAX_OUTPUT_UPPER_LIMIT,
  )
  return result.effective
}
