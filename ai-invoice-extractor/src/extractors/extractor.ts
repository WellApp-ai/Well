import { createAnthropic } from "@ai-sdk/anthropic"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createMistral } from "@ai-sdk/mistral"
import { createOpenAI } from "@ai-sdk/openai"
import { APICallError, generateObject, type LanguageModel, NoObjectGeneratedError } from "ai"
import { createOllama } from "ollama-ai-provider-v2"
import type { z } from "zod"
import { AIServiceError, BaseError, ProcessingError, ValidationError } from "../../../shared/errors/base.js"
import type { ErrorContext } from "../../../shared/errors/types.js"
import { PROMPTS } from "../constants.js"
import { logger } from "../libs/logger.js"
import type {
  AiConfig,
  AnthropicModelId,
  AnyString,
  GoogleModelId,
  MistralModelId,
  OpenAIModelId,
  PromptId
} from "../types.js"
import { FileUtils } from "../utils/file.js"
import { OcrError, type OcrRunner, runTesseractOcr } from "../utils/ocr.js"
import { extractionOptionsSchema } from "../utils/options.js"
import { postProcessExtraction } from "../utils/review.js"
import { StringUtils } from "../utils/string.js"

// ==============================
// Types
// ==============================

export type AnalyseFileOptions = {
  /** Normalize regional dates, currencies and grouped amounts. */
  locale?: string
  /** Tag records with needs_review/review_reasons when confidence is below this value. */
  confidenceThreshold?: number
  /** Run optional Tesseract OCR on images using these language packs (e.g. "mar+hin+eng"). */
  ocrLanguage?: string
  /** Injectable OCR runner for tests or custom preprocessing. */
  ocrRunner?: OcrRunner
}

type AnalyseFilePathInput<O = z.ZodSchema> = {
  path: string
  prompt: PromptId | AnyString
  output: z.ZodType<O>
  options?: AnalyseFileOptions
}

// ==============================
// Interfaces
// ==============================

export interface IExtractor {
  analyseFile<O>(props: AnalyseFilePathInput<O>): Promise<O>
}

// ==============================
// Abstract class
// ==============================

export abstract class BaseExtractor implements IExtractor {
  public constructor(protected readonly model: LanguageModel) {}

  // Public methods
  // ==============================

  async analyseFile<O>(input: AnalyseFilePathInput<O>): Promise<O> {
    const { path, prompt = "EXTRACT_INVOICE", output, options } = input

    const context: ErrorContext = {
      operation: "analyseFile",
      module: "extractor",
      timestamp: new Date().toISOString(),
      metadata: {
        path,
        prompt,
        model: `${this.model.provider}:${this.model.modelId}`
      }
    }

    try {
      const parsedOptions = extractionOptionsSchema.safeParse(options ?? {})
      if (!parsedOptions.success) {
        const message = parsedOptions.error.issues
          .map(issue => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
          .join("; ")
        throw new ValidationError(message, context)
      }
      const { locale, confidenceThreshold, ocrLanguage } = parsedOptions.data

      // Get file data. Anything wrong with the input file is the caller's
      // error (exit code 1), not a processing failure (exit code 2).
      const file = FileUtils.getMetadata(path)
      if (!FileUtils.isSupportedExtension(file.extension)) {
        throw new ValidationError(
          `Unsupported file extension: "${file.extension || "(none)"}". Supported: ${FileUtils.supportedExtensions().join(", ")}.`,
          context,
          `File: ${path}`
        )
      }

      let buffer: Buffer
      try {
        buffer = await FileUtils.readFile(path)
      } catch (error: unknown) {
        throw new ValidationError(
          `File not found or not readable: ${path}`,
          context,
          error instanceof Error ? error.message : "Unknown error"
        )
      }
      if (buffer.length === 0) {
        throw new ValidationError(`File is empty: ${path}`, context, `File: ${path}`)
      }

      const fileUrl = new globalThis.URL(`data:${file.mimeType};base64,${buffer.toString("base64")}`)

      if (file.fileType !== "image" && file.fileType !== "text" && file.fileType !== "file") {
        throw new ValidationError(
          `Unsupported file type: ${file.fileType}. Only image, text and PDF files are supported.`,
          context,
          `File: ${path}, Detected type: ${file.fileType}, MIME: ${file.mimeType}`
        )
      }

      // Optional OCR preprocessing (images only).
      // Without ocrLanguage the original image is sent to the model unchanged.
      let ocrText: string | undefined
      if (ocrLanguage && file.fileType === "image") {
        try {
          const runner = options?.ocrRunner ?? runTesseractOcr
          ocrText = await runner({ image: buffer, mimeType: file.mimeType, language: ocrLanguage })
          logger.debug(`OCR extracted ${ocrText.length} characters (languages: ${ocrLanguage})`)
        } catch (error: unknown) {
          if (error instanceof OcrError) {
            if (error.reason === "failed") throw new ProcessingError("OCR", context, error.message)
            throw new ValidationError(error.message, context, `OCR language: ${ocrLanguage}`)
          }
          throw error
        }
      }

      logger.info(`Analyzing ${file.filename}…`)

      // Call LLM
      // ---------------------------
      try {
        const instructions = PROMPTS[prompt as PromptId] || prompt

        logger.debug(`Using instructions: \n${instructions}`)

        const content = [
          file.fileType === "image"
            ? ocrText !== undefined
              ? {
                  type: "text" as const,
                  text: ocrText
                }
              : {
                  type: "image" as const,
                  image: fileUrl,
                  mediaType: file.mimeType
                }
            : file.fileType === "text"
              ? {
                  type: "text" as const,
                  text: buffer.toString()
                }
              : {
                  type: "file" as const,
                  data: fileUrl,
                  mediaType: file.mimeType,
                  filename: file.filename
                }
        ]

        logger.debug(
          `Using content: \n${JSON.stringify(
            content.map(c => ({
              type: c.type,
              mediaType: "mediaType" in c ? c.mediaType : undefined,
              filename: "filename" in c ? c.filename : undefined,
              image: "image" in c ? StringUtils.mask(c.image?.toString() ?? "", 50) : undefined,
              data: "data" in c ? StringUtils.mask(c.data?.toString() ?? "", 50) : undefined,
              text: "text" in c ? StringUtils.mask(c.text ?? "", 50) : undefined
            }))
          )}\n`
        )

        if (file.fileType !== "text") {
          const { object } = await generateObject({
            model: this.model,
            schema: output,
            system: instructions,
            messages: [{ role: "user", content }]
          })
          return postProcessExtraction(object, { locale, confidenceThreshold })
        }

        const { object } = await generateObject({
          model: this.model,
          schema: output,
          system: instructions,
          prompt: buffer.toString()
        })
        return postProcessExtraction(object, { locale, confidenceThreshold })
      } catch (error: unknown) {
        if (error instanceof BaseError) {
          throw error // Re-throw our custom errors
        }

        if (APICallError.isInstance(error)) {
          // A rejected credential is the caller's problem, not the provider's.
          if (error.statusCode === 401 || error.statusCode === 403) {
            throw new ValidationError(
              `The ${this.model.provider} API key was rejected (HTTP ${error.statusCode}).`,
              context,
              error.message
            )
          }
          throw new AIServiceError(this.model.provider, this.model.modelId, error.message, context)
        }

        if (NoObjectGeneratedError.isInstance(error)) {
          logger.debug(
            `[NoObjectGeneratedError] ${this.model.provider}:${this.model.modelId} returned: \n${error.text}`
          )
          logger.debug(`[NoObjectGeneratedError] ${this.model.provider}:${this.model.modelId} cause: \n${error.cause}`)

          throw new ProcessingError("object generation", context, `LLM Response: ${error.text}, Cause: ${error.cause}`)
        }

        throw new ProcessingError("file analysis", context, error instanceof Error ? error.message : "Unknown error")
      }
    } catch (error: unknown) {
      // Handle errors from file processing (outer try block)
      if (error instanceof BaseError) {
        throw error // Re-throw our custom errors
      }

      throw new ProcessingError("file processing", context, error instanceof Error ? error.message : "Unknown error")
    }
  }
}

// ==============================
// Implementations
// ==============================

export class MistralExtractor extends BaseExtractor {
  constructor(model: MistralModelId | AnyString, apiKey: string) {
    logger.debug(`Creating extractor mistral:${model} with apiKey: ${StringUtils.mask(apiKey)}`)
    const mistral = createMistral({ apiKey })
    super(mistral(model))
  }
}

export class AnthropicExtractor extends BaseExtractor {
  constructor(model: AnthropicModelId | AnyString, apiKey: string) {
    logger.debug(`Creating extractor anthropic:${model} with apiKey: ${StringUtils.mask(apiKey)}`)
    const anthropic = createAnthropic({ apiKey })
    super(anthropic(model))
  }
}

export class OpenAIExtractor extends BaseExtractor {
  constructor(model: OpenAIModelId | AnyString, apiKey: string) {
    logger.debug(`Creating extractor openai:${model} with apiKey: ${StringUtils.mask(apiKey)}`)
    const openai = createOpenAI({ apiKey })
    super(openai(model))
  }
}

export class GoogleExtractor extends BaseExtractor {
  constructor(model: GoogleModelId | AnyString, apiKey: string) {
    logger.debug(`Creating extractor google:${model} with apiKey: ${StringUtils.mask(apiKey)}`)
    const google = createGoogleGenerativeAI({ apiKey })
    super(google(model))
  }
}

export class OllamaExtractor extends BaseExtractor {
  constructor(model: AnyString, baseURL?: string) {
    logger.debug(`Creating extractor ollama:${model} with baseURL: ${baseURL || "http://localhost:11434"}`)
    const ollama = createOllama({
      baseURL: baseURL || "http://localhost:11434"
    })
    super(ollama(model))
  }
}

// ==============================
// Factory (entry point)
// ==============================

export class Extractor {
  static create(config: AiConfig): IExtractor {
    switch (config.vendor) {
      case "openai":
        return new OpenAIExtractor(config.model, config.apiKey)
      case "mistral":
        return new MistralExtractor(config.model, config.apiKey)
      case "google":
        return new GoogleExtractor(config.model, config.apiKey)
      case "anthropic":
        return new AnthropicExtractor(config.model, config.apiKey)
      case "ollama":
        return new OllamaExtractor(config.model, config.baseURL)
      default:
        throw new Error(`Unsupported vendor: ${(config as AiConfig).vendor}`)
    }
  }
}
