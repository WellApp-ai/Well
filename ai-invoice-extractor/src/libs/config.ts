import { env } from "@/libs/env"
import { logger } from "@/libs/logger"
import type { AiConfig } from "@/types"
import { DEFAULT_DEDUPE_STORE_PATH } from "@/utils/dedupe"

/**
 * Configuration.
 */
export const config = {
  debug: env.EXTRACTOR_DEBUG,
  ai: {
    vendor: env.EXTRACTOR_VENDOR,
    model: env.EXTRACTOR_MODEL,
    apiKey: env.EXTRACTOR_API_KEY
  } as AiConfig,
  // All processing options are opt-in: unset values leave default behavior untouched.
  processing: {
    locale: env.EXTRACTOR_LOCALE,
    confidenceThreshold: env.EXTRACTOR_CONFIDENCE_THRESHOLD,
    ocrLanguage: env.EXTRACTOR_OCR_LANGUAGE,
    dedupe: env.EXTRACTOR_DEDUPE || env.EXTRACTOR_DEDUPE_STORE !== undefined,
    dedupeStorePath: env.EXTRACTOR_DEDUPE_STORE ?? DEFAULT_DEDUPE_STORE_PATH
  }
}

logger.debug("env config: %s", JSON.stringify(config, null, 2))
