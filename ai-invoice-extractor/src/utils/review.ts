import { applyRegionalParsing } from "./regional.js"

export const REQUIRED_INVOICE_FIELDS = [
  "invoice_number",
  "issue_date",
  "total_amount",
  "currency",
  "supplier.name"
] as const

export type PostProcessingOptions = {
  locale?: string
  confidenceThreshold?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getPath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data
  for (const segment of path.split(".")) {
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

function collectLowConfidence(value: unknown, threshold: number, path: string, reasons: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectLowConfidence(item, threshold, `${path}[${index}]`, reasons)
    })
    return
  }
  if (!isRecord(value)) return

  if (typeof value.confidence === "number" && "value" in value) {
    if (value.confidence < threshold) {
      reasons.push(`low_confidence:${path} (${value.confidence} < ${threshold})`)
    }
    return
  }

  for (const [key, child] of Object.entries(value)) {
    collectLowConfidence(child, threshold, path ? `${path}.${key}` : key, reasons)
  }
}

/**
 * Return review reasons for fields below the threshold or required fields
 * that are missing/blank. Does not mutate the extraction result.
 */
export function collectConfidenceReviewReasons(data: unknown, threshold: number): string[] {
  const reasons: string[] = []
  collectLowConfidence(data, threshold, "", reasons)

  if (!isRecord(data)) return reasons

  for (const path of REQUIRED_INVOICE_FIELDS) {
    const field = getPath(data, path)
    const value = isRecord(field) ? field.value : field
    const missing = value === null || value === undefined || (typeof value === "string" && value.trim() === "")
    if (missing) reasons.push(`missing_required_field:${path}`)
  }

  return reasons
}

/**
 * Opt-in post-processing for invoice extractions. With no options the original
 * object is returned untouched (same reference), preserving default behavior.
 */
export function postProcessExtraction<T>(data: T, options: PostProcessingOptions = {}): T {
  const { locale, confidenceThreshold } = options
  if (locale === undefined && confidenceThreshold === undefined) return data

  let working: unknown = data
  const reasons: string[] = []

  if (locale !== undefined) {
    const parsed = applyRegionalParsing(working, { locale })
    working = parsed.data
    reasons.push(...parsed.reviewReasons)
  }

  if (confidenceThreshold !== undefined) {
    reasons.push(...collectConfidenceReviewReasons(working, confidenceThreshold))
  }

  const uniqueReasons = [...new Set(reasons)]
  const reviewRequested = confidenceThreshold !== undefined
  if (!reviewRequested && uniqueReasons.length === 0) return working as T
  if (!isRecord(working)) return working as T

  return {
    ...working,
    needs_review: uniqueReasons.length > 0,
    review_reasons: uniqueReasons
  } as T
}
