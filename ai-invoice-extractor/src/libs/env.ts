import * as dotenv from "dotenv"
import { z } from "zod"
import { DEFAULT_MODEL_ID } from "@/constants"
import { confidenceThresholdSchema, localeSchema, ocrLanguageSchema } from "@/utils/options"

// Load .env and .env.local files
dotenv.config()

if (process.env.NODE_ENV === "development") {
  dotenv.config({ path: ".env.local", override: true })
}

// A string flag with a closed vocabulary. z.coerce.boolean would turn the
// string "false" into true, and an unknown word must be an error, not false.
const booleanFlag = z
  .preprocess(
    value => (value === undefined ? "false" : String(value).toLowerCase()),
    z.enum(["1", "true", "yes", "0", "false", "no"])
  )
  .transform(value => ["1", "true", "yes"].includes(value))

/**
 * Load and validate environment variables.
 *
 * @returns Environment variables
 */
const loadEnv = () => {
  const result = z
    .object({
      EXTRACTOR_DEBUG: booleanFlag,
      EXTRACTOR_VENDOR: z.enum(["openai", "mistral", "anthropic", "google", "ollama"]).default("openai"),
      EXTRACTOR_MODEL: z.string().optional(),
      EXTRACTOR_API_KEY: z.string().optional(),
      // Opt-in processing options. Undefined keeps the default behavior.
      EXTRACTOR_LOCALE: localeSchema.optional(),
      EXTRACTOR_CONFIDENCE_THRESHOLD: confidenceThresholdSchema.optional(),
      EXTRACTOR_OCR_LANGUAGE: ocrLanguageSchema.optional(),
      EXTRACTOR_DEDUPE: booleanFlag,
      EXTRACTOR_DEDUPE_STORE: z.string().trim().min(1).optional()
    })
    .transform(data => {
      // Set default model if not set
      if (data.EXTRACTOR_VENDOR === "openai" && !data.EXTRACTOR_MODEL) {
        data.EXTRACTOR_MODEL = DEFAULT_MODEL_ID["openai" as const]
      }
      if (data.EXTRACTOR_VENDOR === "mistral" && !data.EXTRACTOR_MODEL) {
        data.EXTRACTOR_MODEL = DEFAULT_MODEL_ID["mistral" as const]
      }

      return data
    })
    .safeParse({
      EXTRACTOR_DEBUG: process.env.EXTRACTOR_DEBUG,
      EXTRACTOR_VENDOR: process.env.EXTRACTOR_VENDOR,
      EXTRACTOR_MODEL: process.env.EXTRACTOR_MODEL,
      EXTRACTOR_API_KEY: process.env.EXTRACTOR_API_KEY,
      EXTRACTOR_LOCALE: process.env.EXTRACTOR_LOCALE,
      EXTRACTOR_CONFIDENCE_THRESHOLD: process.env.EXTRACTOR_CONFIDENCE_THRESHOLD,
      EXTRACTOR_OCR_LANGUAGE: process.env.EXTRACTOR_OCR_LANGUAGE,
      EXTRACTOR_DEDUPE: process.env.EXTRACTOR_DEDUPE,
      EXTRACTOR_DEDUPE_STORE: process.env.EXTRACTOR_DEDUPE_STORE
    })

  if (!result.success) {
    throw new Error(`Environment variables validation error: ${result.error.message}`)
  }

  return result.data
}

/**
 * Environment variables.
 */
export const env = loadEnv()
