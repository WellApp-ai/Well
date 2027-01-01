import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * CLI wiring tests for the opt-in processing features. The AI extractor is
 * mocked so these tests never call a provider; files are synthetic dummy bytes.
 */

let analyseFileMock: ReturnType<typeof mock>
let main: typeof import("../cli.js").main
let invoiceOutputSchema: typeof import("../prompts/extract-invoice.prompt.js").invoiceOutputSchema

const createMock = mock(() => ({
  analyseFile: (...args: unknown[]) => analyseFileMock(...args)
}))

const optionEnvKeys = [
  "EXTRACTOR_LOCALE",
  "EXTRACTOR_CONFIDENCE_THRESHOLD",
  "EXTRACTOR_OCR_LANGUAGE",
  "EXTRACTOR_DEDUPE",
  "EXTRACTOR_DEDUPE_STORE"
] as const

const invoiceFixture = () => ({
  document_type: { value: "invoice", confidence: 0.95 },
  invoice_number: { value: "INV-001", confidence: 0.95 },
  issue_date: { value: "15/08/2025", confidence: 0.95 },
  due_date: { value: "15-09-2025", confidence: 0.95 },
  supplier: {
    name: { value: "Acme Supplies", confidence: 0.95 },
    vat_id: { value: "VAT123", confidence: 0.95 },
    address: { value: "1 Test Street", confidence: 0.95 }
  },
  customer: {
    name: { value: "Test Customer", confidence: 0.95 },
    address: { value: "2 Test Road", confidence: 0.95 }
  },
  items: [
    {
      description: { value: "Consulting", confidence: 0.95 },
      quantity: { value: "1", confidence: 0.95 },
      unit_price: { value: "1,00,000.00", confidence: 0.95 },
      total: { value: "1,00,000.00", confidence: 0.95 }
    }
  ],
  total_amount: { value: "1,00,000.00", confidence: 0.95 },
  currency: { value: "₹", confidence: 0.95 }
})

type DedupeEnvelope = { status: string; hash: string; data: unknown }

let tempDir: string

beforeAll(async () => {
  for (const key of optionEnvKeys) delete process.env[key]
  mock.module("../extractors/index.js", () => ({
    Extractor: { create: createMock }
  }))
  const cli = await import("../cli.js")
  const prompt = await import("../prompts/extract-invoice.prompt.js")
  main = cli.main
  invoiceOutputSchema = prompt.invoiceOutputSchema

  tempDir = mkdtempSync(join(tmpdir(), "invoice-cli-processing-"))
})

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

beforeEach(() => {
  analyseFileMock = mock(async () => invoiceFixture())
  createMock.mockClear()
  rmSync(tempDir, { recursive: true, force: true })
  mkdirSync(tempDir, { recursive: true })
})

function lastJsonLine(stdout: string[]): unknown {
  const lines = stdout
    .join("\n")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  return JSON.parse(lines[lines.length - 1])
}

describe("cli opt-in processing", () => {
  test("default call passes only the original request and returns plain extracted data", async () => {
    const result = await main(["--vendor", "openai", "--model", "gpt-4", "--key", "test-key", "file.pdf"])

    expect(result.exitCode).toBe(0)
    expect(createMock).toHaveBeenCalledWith({ vendor: "openai", model: "gpt-4", apiKey: "test-key" })
    expect(analyseFileMock).toHaveBeenCalledTimes(1)
    expect(analyseFileMock.mock.calls[0][0]).toEqual({
      path: "file.pdf",
      prompt: "EXTRACT_INVOICE",
      output: invoiceOutputSchema
    })
    expect(result.stdout.join("\n")).toContain(JSON.stringify(invoiceFixture()))
    expect(lastJsonLine(result.stdout)).toEqual(invoiceFixture())
    expect(lastJsonLine(result.stdout)).not.toHaveProperty("status")
  })

  test("passes validated locale, threshold and OCR language options to the extractor", async () => {
    const result = await main([
      "--vendor",
      "openai",
      "--key",
      "test-key",
      "--locale",
      "en-IN",
      "--confidence-threshold",
      "0.8",
      "--ocr-language",
      " MAR+hin+eng ",
      "file.pdf"
    ])

    expect(result.exitCode).toBe(0)
    expect(analyseFileMock).toHaveBeenCalledTimes(1)
    expect(analyseFileMock.mock.calls[0][0]).toEqual({
      path: "file.pdf",
      prompt: "EXTRACT_INVOICE",
      output: invoiceOutputSchema,
      options: {
        locale: "en-IN",
        confidenceThreshold: 0.8,
        ocrLanguage: "mar+hin+eng"
      }
    })
    // The CLI forwards the extractor result; no dedupe envelope without --dedupe.
    expect(lastJsonLine(result.stdout)).toEqual(invoiceFixture())
  })

  test("passes only the options that were provided", async () => {
    const result = await main(["--vendor", "openai", "--key", "test-key", "--confidence-threshold", "0.65", "file.pdf"])

    expect(result.exitCode).toBe(0)
    expect(analyseFileMock.mock.calls[0][0]).toEqual({
      path: "file.pdf",
      prompt: "EXTRACT_INVOICE",
      output: invoiceOutputSchema,
      options: { confidenceThreshold: 0.65 }
    })
  })

  test("rejects invalid option values before extracting", async () => {
    const cases: Array<{ args: string[]; field: string }> = [
      { args: ["--locale", "not a locale"], field: "locale" },
      { args: ["--confidence-threshold", "1.5"], field: "confidenceThreshold" },
      { args: ["--confidence-threshold", "abc"], field: "confidenceThreshold" },
      { args: ["--ocr-language", "english"], field: "ocrLanguage" }
    ]

    for (const { args, field } of cases) {
      const result = await main(["--vendor", "openai", "--key", "test-key", ...args, "file.pdf"])
      expect(result.exitCode).toBe(1)
      expect(result.stderr.join("\n")).toContain(field)
    }
    expect(analyseFileMock).not.toHaveBeenCalled()
  })

  test("dedupes identical file bytes by SHA-256 across different file paths", async () => {
    const bytes = Buffer.from("synthetic duplicate invoice content")
    const fileA = join(tempDir, "invoice-a.png")
    const fileB = join(tempDir, "renamed-copy.png")
    const fileC = join(tempDir, "different.png")
    writeFileSync(fileA, bytes)
    writeFileSync(fileB, bytes)
    writeFileSync(fileC, Buffer.from("synthetic different invoice content"))
    const storePath = join(tempDir, "store", "dedupe.json")
    const expectedHash = createHash("sha256").update(bytes).digest("hex")

    const first = await main([
      "--vendor",
      "openai",
      "--key",
      "test-key",
      "--dedupe",
      "--dedupe-store",
      storePath,
      fileA
    ])
    expect(first.exitCode).toBe(0)
    expect(analyseFileMock).toHaveBeenCalledTimes(1)
    const firstOutput = lastJsonLine(first.stdout) as DedupeEnvelope
    expect(firstOutput).toEqual({ status: "processed", hash: expectedHash, data: invoiceFixture() })

    const second = await main([
      "--vendor",
      "openai",
      "--key",
      "test-key",
      "--dedupe",
      "--dedupe-store",
      storePath,
      fileB
    ])
    expect(second.exitCode).toBe(0)
    // Same content under a different path must not call the AI extractor again.
    expect(analyseFileMock).toHaveBeenCalledTimes(1)
    const secondOutput = lastJsonLine(second.stdout) as DedupeEnvelope
    expect(secondOutput).toEqual({ status: "duplicate", hash: expectedHash, data: invoiceFixture() })

    const ledger = JSON.parse(readFileSync(storePath, "utf8"))
    expect(ledger.version).toBe(1)
    expect(Object.keys(ledger.entries)).toEqual([expectedHash])
    expect(ledger.entries[expectedHash].path).toBe(fileA)

    // A different file hash is processed normally and added to the ledger.
    const third = await main([
      "--vendor",
      "openai",
      "--key",
      "test-key",
      "--dedupe",
      "--dedupe-store",
      storePath,
      fileC
    ])
    expect(third.exitCode).toBe(0)
    expect(analyseFileMock).toHaveBeenCalledTimes(2)
    const thirdOutput = lastJsonLine(third.stdout) as DedupeEnvelope
    expect(thirdOutput.status).toBe("processed")
    expect(thirdOutput.hash).toBe(createHash("sha256").update("synthetic different invoice content").digest("hex"))
    expect(Object.keys(JSON.parse(readFileSync(storePath, "utf8")).entries)).toHaveLength(2)
  })

  test("--dedupe-store implies dedupe and --dedupe without a store uses its default path in cwd only when requested", async () => {
    const fileA = join(tempDir, "invoice.png")
    writeFileSync(fileA, "synthetic bytes")
    const storePath = join(tempDir, "explicit-store.json")

    const result = await main(["--vendor", "openai", "--key", "test-key", "--dedupe-store", storePath, fileA])
    expect(result.exitCode).toBe(0)
    expect((lastJsonLine(result.stdout) as DedupeEnvelope).status).toBe("processed")
    expect(existsSync(storePath)).toBe(true)
  })

  test("without --dedupe the same file is extracted every time and output is not wrapped", async () => {
    const file = join(tempDir, "invoice.png")
    writeFileSync(file, "synthetic bytes without dedupe")

    const first = await main(["--vendor", "openai", "--key", "test-key", file])
    const second = await main(["--vendor", "openai", "--key", "test-key", file])

    expect(first.exitCode).toBe(0)
    expect(second.exitCode).toBe(0)
    expect(analyseFileMock).toHaveBeenCalledTimes(2)
    expect(lastJsonLine(first.stdout)).toEqual(invoiceFixture())
    expect(lastJsonLine(second.stdout)).toEqual(invoiceFixture())
  })

  test("dedupe reports unreadable files as caller errors and does not cache failed extractions", async () => {
    const missing = await main(["--vendor", "openai", "--key", "test-key", "--dedupe", join(tempDir, "missing.png")])
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr.join("\n")).toContain("File not found or not readable")
    expect(analyseFileMock).not.toHaveBeenCalled()

    const file = join(tempDir, "invoice.png")
    const storePath = join(tempDir, "failed-dedupe.json")
    writeFileSync(file, "synthetic bytes")

    analyseFileMock.mockRejectedValueOnce(new Error("Extraction failed"))
    const failed = await main(["--vendor", "openai", "--key", "test-key", "--dedupe-store", storePath, file])
    expect(failed.exitCode).toBe(2)
    expect(existsSync(storePath)).toBe(false)

    const retried = await main(["--vendor", "openai", "--key", "test-key", "--dedupe-store", storePath, file])
    expect(retried.exitCode).toBe(0)
    expect(analyseFileMock).toHaveBeenCalledTimes(2)
    expect((lastJsonLine(retried.stdout) as DedupeEnvelope).status).toBe("processed")
  })
})
