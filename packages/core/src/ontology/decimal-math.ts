import { type DecimalValue, normalizeDecimalValue } from "./decimal"

/**
 * Exact arithmetic over `"decimal"` values, for formulas. A value is `unscaled / 10^scale`, so no
 * operation goes through a JS number.
 */
export interface ScaledDecimal {
  readonly unscaled: bigint
  readonly scale: number
}

/** `undefined` for anything that isn't an exact decimal string. */
export function parseDecimal(value: unknown): ScaledDecimal | undefined {
  if (typeof value !== "string") return undefined

  let canonical: DecimalValue
  try {
    canonical = normalizeDecimalValue(value)
  } catch {
    return undefined
  }

  const point = canonical.indexOf(".")
  if (point === -1) return { unscaled: BigInt(canonical), scale: 0 }

  return {
    unscaled: BigInt(canonical.slice(0, point) + canonical.slice(point + 1)),
    scale: canonical.length - point - 1,
  }
}

/** Throws when the value has more digits than a stored decimal may have. */
export function formatDecimal({ unscaled, scale }: ScaledDecimal): DecimalValue {
  if (scale === 0) return normalizeDecimalValue(unscaled)

  const negative = unscaled < 0n
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, "0")
  const point = digits.length - scale

  return normalizeDecimalValue(
    `${negative ? "-" : ""}${digits.slice(0, point)}.${digits.slice(point)}`
  )
}

/** The decimal a finite JS number prints as: `0.1` is one tenth, not its binary neighbour. */
export function decimalFromNumber(value: number): ScaledDecimal {
  const [mantissa, exponent = "0"] = value.toString().split("e") as [string, string?]
  const point = mantissa.indexOf(".")
  const unscaled = BigInt(mantissa.replace(".", ""))
  const scale = (point === -1 ? 0 : mantissa.length - point - 1) - Number(exponent)

  return scale >= 0 ? { unscaled, scale } : { unscaled: unscaled * 10n ** BigInt(-scale), scale: 0 }
}

export function addDecimals(left: ScaledDecimal, right: ScaledDecimal): ScaledDecimal {
  const scale = Math.max(left.scale, right.scale)
  return { unscaled: rescale(left, scale) + rescale(right, scale), scale }
}

export function subtractDecimals(left: ScaledDecimal, right: ScaledDecimal): ScaledDecimal {
  return addDecimals(left, { unscaled: -right.unscaled, scale: right.scale })
}

export function multiplyDecimals(left: ScaledDecimal, right: ScaledDecimal): ScaledDecimal {
  return { unscaled: left.unscaled * right.unscaled, scale: left.scale + right.scale }
}

/** `left / right` rounded to `digits` decimals. The caller rules out a zero divisor. */
export function divideDecimals(
  left: ScaledDecimal,
  right: ScaledDecimal,
  digits: number
): ScaledDecimal {
  // left / right = (left.unscaled / right.unscaled) * 10^(right.scale - left.scale)
  const shift = digits + right.scale - left.scale
  const numerator = shift >= 0 ? left.unscaled * 10n ** BigInt(shift) : left.unscaled
  const denominator = shift >= 0 ? right.unscaled : right.unscaled * 10n ** BigInt(-shift)

  return { unscaled: divideRounded(numerator, denominator), scale: digits }
}

/** Rounded to `digits` decimals, halves away from zero, as PostgreSQL rounds a `numeric`. */
export function roundDecimal(value: ScaledDecimal, digits: number): ScaledDecimal {
  if (value.scale <= digits) return value

  const divisor = 10n ** BigInt(value.scale - digits)
  return { unscaled: divideRounded(value.unscaled, divisor), scale: digits }
}

export function compareScaledDecimals(left: ScaledDecimal, right: ScaledDecimal): number {
  const scale = Math.max(left.scale, right.scale)
  const difference = rescale(left, scale) - rescale(right, scale)
  return difference < 0n ? -1 : difference > 0n ? 1 : 0
}

function rescale(value: ScaledDecimal, scale: number): bigint {
  return scale === value.scale
    ? value.unscaled
    : value.unscaled * 10n ** BigInt(scale - value.scale)
}

/** Integer division, halves away from zero. */
function divideRounded(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n
  const top = numerator < 0n ? -numerator : numerator
  const bottom = denominator < 0n ? -denominator : denominator

  const quotient = (top * 2n + bottom) / (bottom * 2n)
  return negative ? -quotient : quotient
}
