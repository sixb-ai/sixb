import type { ModelPricingDimensions } from "@sixb/core/models"

type Quality = "low" | "medium" | "high"

/** Output tokens of one image, by quality: square, portrait and landscape. OpenAI publishes these. */
const FIXED_SIZE_TOKENS: Readonly<Record<Quality, Readonly<Record<string, number>>>> = {
  low: { "1024x1024": 272, "1024x1536": 408, "1536x1024": 400 },
  medium: { "1024x1024": 1056, "1024x1536": 1584, "1536x1024": 1568 },
  high: { "1024x1024": 4160, "1024x1536": 6240, "1536x1024": 6208 },
}

/** gpt-image-1.5 may write text beside its image: 141 tokens in Azure's replies so far. */
const TEXT_OUTPUT_ALLOWANCE = 1_000

/** The largest square gpt-image-2 draws, which takes the most tokens of any size it accepts. */
const LARGEST_EDGE = 2_880

/**
 * The most output tokens one image of a request can take. A size or quality the model chooses
 * counts as its dearest. Undefined for a model whose token counts are not known.
 */
export function gptImageOutputTokens(
  modelName: string,
  { size, quality }: ModelPricingDimensions
): number | undefined {
  const name = modelName.toLowerCase()
  const tier: Quality = quality === "low" || quality === "medium" ? quality : "high"

  if (name === "gpt-image-2") {
    const [, width, height] = /^(\d+)x(\d+)$/.exec(size ?? "") ?? []
    return width && height
      ? gptImage2Tokens(Number(width), Number(height), tier)
      : gptImage2Tokens(LARGEST_EDGE, LARGEST_EDGE, tier)
  }

  if (!/^gpt-image-1(\.5|-mini)?$/.test(name)) return undefined
  const tokens = FIXED_SIZE_TOKENS[tier]
  const image =
    size !== undefined && Object.hasOwn(tokens, size)
      ? tokens[size]!
      : Math.max(...Object.values(tokens))
  return name === "gpt-image-1.5" ? image + TEXT_OUTPUT_ALLOWANCE : image
}

/**
 * gpt-image-2 takes any size, and OpenAI publishes a calculator rather than a table. This formula
 * was derived from it, and gives the price OpenAI lists for each standard size and quality.
 */
function gptImage2Tokens(width: number, height: number, quality: Quality): number {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  const longPatches = { low: 16, medium: 48, high: 96 }[quality]
  const shortPatches = Math.round((longPatches * short) / long)
  return Math.ceil((longPatches * shortPatches * (2_000_000 + width * height)) / 4_000_000)
}
