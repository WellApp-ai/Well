import { z } from "zod"
import { isValidOcrLanguage, normalizeOcrLanguage } from "./ocr.js"
import { isValidLocaleTag } from "./regional.js"

export const localeSchema = z.string().trim().refine(isValidLocaleTag, {
  message: "Locale must be a valid BCP-47 language tag (for example: en-IN, en-GB, en-US)"
})

export const confidenceThresholdSchema = z.preprocess(
  value => {
    if (typeof value === "number") return value
    if (typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) return Number(value)
    return value
  },
  z
    .number("Confidence threshold must be a number between 0 and 1")
    .min(0, "Confidence threshold must be between 0 and 1")
    .max(1, "Confidence threshold must be between 0 and 1")
)

export const ocrLanguageSchema = z
  .string()
  .trim()
  .refine(isValidOcrLanguage, {
    message: 'OCR language must be three-letter Tesseract codes joined by "+" (for example: eng, hin, mar, mar+hin+eng)'
  })
  .transform(value => normalizeOcrLanguage(value) ?? value)

export const extractionOptionsSchema = z.object({
  locale: localeSchema.optional(),
  confidenceThreshold: confidenceThresholdSchema.optional(),
  ocrLanguage: ocrLanguageSchema.optional()
})

export type ExtractionOptions = z.infer<typeof extractionOptionsSchema>
