#!/usr/bin/env node
import { Command } from "commander"
import figlet from "figlet"
import { z } from "zod"
import { BaseError } from "../../shared/errors/base.js"
import type { AnalyseFileOptions } from "./extractors/extractor.js"
import { Extractor } from "./extractors/index.js"
import { config } from "./libs/config.js"
import { logger } from "./libs/logger.js"
import { invoiceOutputSchema } from "./prompts/extract-invoice.prompt.js"
import type { AiConfig } from "./types.js"
import { ConfigUtils } from "./utils/config.js"
import { type DedupeEntry, DedupeStore, FileHashUtils } from "./utils/dedupe.js"
import { FileUtils } from "./utils/file.js"
import { confidenceThresholdSchema, localeSchema, ocrLanguageSchema } from "./utils/options.js"
import { StringUtils } from "./utils/string.js"

export type CliOptions = z.infer<typeof CliOptions>
export const CliOptions = z.object({
  vendor: z.enum(["openai", "mistral", "anthropic", "google", "ollama"]).optional(),
  model: z.string().optional(),
  // A blank key is the same as no key: the vendor would reject it later with a
  // less helpful message and a worse exit code.
  key: z.string().trim().min(1, "API key must not be blank").optional(),
  pretty: z.boolean().default(false),
  // Opt-in processing options (all undefined/false by default).
  locale: localeSchema.optional(),
  confidenceThreshold: confidenceThresholdSchema.optional(),
  ocrLanguage: ocrLanguageSchema.optional(),
  dedupe: z.boolean().default(false),
  dedupeStore: z.string().trim().min(1, "Dedupe store path must not be blank").optional()
})

export async function main(argv: string[]) {
  const program = new Command()
  const stdout: string[] = []
  const stderr: string[] = []
  let exitCode = 0

  program
    .name("ai-invoice-extractor")
    .description("AI-based image/PDF invoices/receipts data extractor.")
    .argument("<file-path>", "Invoice/receipt file path (image or PDF)")
    // ai options
    .option("-v, --vendor [vendor]", "AI vendor")
    .option("-m, --model [model]", "AI model")
    .option("-k, --key [key]", "AI key")
    // other options
    .option("-p, --pretty", "Output pretty JSON", false)
    // opt-in processing options (defaults preserve existing behavior)
    .option("--locale <locale>", "Normalize regional dates, currencies and amounts for a BCP-47 locale (e.g. en-IN)")
    .option(
      "--confidence-threshold <threshold>",
      "Tag records with needs_review/review_reasons below this confidence (0-1)"
    )
    .option(
      "--ocr-language <languages>",
      "Run Tesseract OCR on images with these language packs (e.g. eng, hin, mar+hin+eng)"
    )
    .option("--dedupe", "Skip extraction for files already seen by SHA-256 hash", false)
    .option("--dedupe-store <path>", "Dedupe ledger path (implies --dedupe)")
    .exitOverride(err => {
      // Commander exits 0 for --help and --version, 1 for usage errors.
      exitCode = err.exitCode
      throw err
    })
    .action(async (filePath, options) => {
      stdout.push(figlet.textSync("AI Invoice Extractor"))
      stdout.push("by Wellapp.ai\n")

      // Validate CLI options
      // ---------------------------
      const parsedCliOptions = CliOptions.safeParse({
        vendor: options.vendor,
        model: options.model,
        key: options.key,
        pretty: options.pretty,
        locale: options.locale,
        confidenceThreshold: options.confidenceThreshold,
        ocrLanguage: options.ocrLanguage,
        dedupe: options.dedupe,
        dedupeStore: options.dedupeStore
      } satisfies CliOptions)

      if (!parsedCliOptions.success) {
        const messages = parsedCliOptions.error.issues.map(issue =>
          issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message
        )
        stderr.push(messages.join("\n"))
        exitCode = 1
        return
      }

      logger.debug(`cli options: ${JSON.stringify(parsedCliOptions.data, null, 2)}`)

      // Merge CLI options with environment variables
      // ---------------------------
      const envAiConfig = config.ai

      const mergedAiConfig = ConfigUtils.mergeAiConfig({
        cliAiConfig: {
          vendor: parsedCliOptions.data.vendor,
          model: parsedCliOptions.data.model,
          apiKey: parsedCliOptions.data.key
        } as AiConfig,
        envAiConfig
      })

      if (!mergedAiConfig.apiKey) {
        stderr.push("No AI configuration found. Please provide an API key.")
        exitCode = 1
        return
      }

      stdout.push(
        `Using ${mergedAiConfig.vendor}:${mergedAiConfig.model} with API key ${StringUtils.mask(mergedAiConfig.apiKey)}`
      )

      // Resolve opt-in processing options (CLI overrides environment).
      // ---------------------------
      const cliOptions = parsedCliOptions.data
      const processingConfig = config.processing
      const locale = cliOptions.locale ?? processingConfig.locale
      const confidenceThreshold = cliOptions.confidenceThreshold ?? processingConfig.confidenceThreshold
      const ocrLanguage = cliOptions.ocrLanguage ?? processingConfig.ocrLanguage
      const dedupe = cliOptions.dedupe || cliOptions.dedupeStore !== undefined || processingConfig.dedupe
      const dedupeStorePath = cliOptions.dedupeStore ?? processingConfig.dedupeStorePath

      const extractionOptions: AnalyseFileOptions = {}
      if (locale !== undefined) extractionOptions.locale = locale
      if (confidenceThreshold !== undefined) extractionOptions.confidenceThreshold = confidenceThreshold
      if (ocrLanguage !== undefined) extractionOptions.ocrLanguage = ocrLanguage
      const hasExtractionOptions = Object.keys(extractionOptions).length > 0

      // Start data extraction
      // ---------------------------
      const extractor = Extractor.create(mergedAiConfig)

      let dedupeStore: DedupeStore | undefined
      let fileHash: string | undefined
      let extractedData: unknown
      let isDuplicate = false

      if (dedupe) {
        let buffer: Buffer
        try {
          buffer = FileUtils.readFileSync(filePath)
        } catch {
          stderr.push(`File not found or not readable: ${filePath}`)
          exitCode = 1
          return
        }
        fileHash = FileHashUtils.sha256(buffer)
        dedupeStore = new DedupeStore(dedupeStorePath)

        let cached: DedupeEntry | undefined
        try {
          cached = dedupeStore.lookup(fileHash)
        } catch (error) {
          stderr.push(error instanceof Error ? error.message : String(error))
          exitCode = 1
          return
        }

        if (cached) {
          isDuplicate = true
          extractedData = cached.data
          logger.debug(`Duplicate file detected (sha256: ${fileHash}); returning cached result`)
        }
      }

      if (!isDuplicate) {
        try {
          const data = await extractor.analyseFile({
            path: filePath,
            prompt: "EXTRACT_INVOICE",
            output: invoiceOutputSchema,
            ...(hasExtractionOptions ? { options: extractionOptions } : {})
          })
          extractedData = data

          if (dedupe && dedupeStore && fileHash) {
            try {
              dedupeStore.record(fileHash, {
                path: filePath,
                processedAt: new Date().toISOString(),
                data
              })
            } catch (error) {
              stderr.push(error instanceof Error ? error.message : String(error))
              exitCode = 2
              return
            }
          }
        } catch (error) {
          if (error instanceof BaseError) {
            stderr.push(`Error ${error.code}: ${error.userMessage}`)
            if (error.recovery.type === "retry") {
              stderr.push(`Recovery: ${error.recovery.description}`)
            }
            if (error.technicalDetails && process.env.DEBUG) {
              stderr.push(`Technical details: ${error.technicalDetails}`)
            }
            exitCode = Math.floor(error.statusCode / 100) === 4 ? 1 : 2
          } else {
            stderr.push(`Unexpected error: ${(error as Error).message}`)
            exitCode = 2
          }
          return
        }
      }

      const output = dedupe
        ? {
            status: isDuplicate ? "duplicate" : "processed",
            hash: fileHash,
            data: extractedData
          }
        : extractedData

      if (options.pretty) {
        stdout.push(`\n${JSON.stringify(output, null, 2)}\n\n`)
      } else {
        stdout.push(`\n${JSON.stringify(output)}\n\n`)
      }
    })

  try {
    await program.parseAsync(argv, { from: "user" })
  } catch (error) {
    stderr.push((error as Error).message)
  }

  return {
    exitCode,
    stdout,
    stderr
  }
}

// `main` collects output and an exit code so tests can call it in-process;
// the process entry point is the only place that prints and exits. The guard
// is the module's entry status, not NODE_ENV: a test that spawns the CLI as a
// child process inherits NODE_ENV=test and still expects a real run.
if (import.meta.main) {
  main(process.argv.slice(2)).then(({ exitCode, stdout, stderr }) => {
    for (const line of stdout) console.log(line)
    for (const line of stderr) console.error(line)
    process.exitCode = exitCode
  })
}
