import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Opt-in extractor pipeline tests.
 *
 * The AI SDK and OCR runner are mocked; fixtures are synthetic dummy bytes so
 * no API key, network access, or Tesseract installation is required.
 */

type GenerateObjectArgs = {
  model: unknown
  schema: unknown
  system?: string
  messages?: Array<{ role: string; content: Array<Record<string, unknown>> }>
  prompt?: string
}

const generatedFixture = () => ({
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
      total: { value: "1,00,000.00", confidence: 0.4 }
    }
  ],
  total_amount: { value: "1,00,000.00", confidence: 0.4 },
  currency: { value: "₹", confidence: 0.95 }
})

type ExtractorModule = typeof import("../../../src/extractors/extractor.js")
type ExtractorInstance = InstanceType<ExtractorModule["BaseExtractor"]>

let nextObject: Record<string, unknown> = generatedFixture()
let generateObjectMock: ReturnType<typeof mock>
let createExtractor: () => ExtractorInstance
let ValidationError: typeof import("../../../../shared/errors/base.js").ValidationError
let BaseError: typeof import("../../../../shared/errors/base.js").BaseError
let OcrError: typeof import("../../../src/utils/ocr.js").OcrError
let tempDir: string
let imagePath: string
let textPath: string
let pdfPath: string
let outputSchema: Parameters<ExtractorInstance["analyseFile"]>[0]["output"]

beforeAll(async () => {
  generateObjectMock = mock(async (_args: GenerateObjectArgs) => ({ object: nextObject }))
  mock.module("ai", () => ({
    generateObject: generateObjectMock,
    APICallError: { isInstance: () => false },
    NoObjectGeneratedError: { isInstance: () => false }
  }))

  const extractorModule = await import("../../../src/extractors/extractor.js")
  const errorsModule = await import("../../../../shared/errors/base.js")
  const ocrModule = await import("../../../src/utils/ocr.js")
  ValidationError = errorsModule.ValidationError
  BaseError = errorsModule.BaseError
  OcrError = ocrModule.OcrError

  // BaseExtractor is abstract only at the type level (no abstract members).
  const ExtractorCtor = extractorModule.BaseExtractor as unknown as new (model: unknown) => ExtractorInstance
  createExtractor = () => new ExtractorCtor({ provider: "test-provider", modelId: "test-model" })
  outputSchema = { parse: (value: unknown) => value } as unknown as typeof outputSchema

  tempDir = mkdtempSync(join(tmpdir(), "invoice-extractor-options-"))
  imagePath = join(tempDir, "dummy-receipt.png")
  textPath = join(tempDir, "dummy-invoice.txt")
  pdfPath = join(tempDir, "dummy-invoice.pdf")
  writeFileSync(imagePath, Buffer.from("fake-png-bytes"))
  writeFileSync(textPath, "Invoice INV-001 total 1,00,000.00")
  writeFileSync(pdfPath, "%PDF-1.4 fake pdf bytes")
})

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

beforeEach(() => {
  nextObject = generatedFixture()
  generateObjectMock.mockClear()
  generateObjectMock.mockImplementation(async (_args: GenerateObjectArgs) => ({ object: nextObject }))
})

describe("extractor opt-in processing", () => {
  test("default call shape and output are unchanged", async () => {
    const extractor = createExtractor()
    const result = await extractor.analyseFile({ path: imagePath, prompt: "EXTRACT_INVOICE", output: outputSchema })

    expect(generateObjectMock).toHaveBeenCalledTimes(1)
    const args = generateObjectMock.mock.calls[0][0] as GenerateObjectArgs
    expect(args.messages?.[0].content[0]).toMatchObject({ type: "image", mediaType: "image/png" })
    expect(args.messages?.[0].content[0].image).toBeInstanceOf(URL)

    // No normalization, no review tags by default.
    expect(result).toBe(nextObject)
    expect(result.issue_date.value).toBe("15/08/2025")
    expect(result.currency.value).toBe("₹")
    expect(result.total_amount.value).toBe("1,00,000.00")
    expect(result).not.toHaveProperty("needs_review")
    expect(result).not.toHaveProperty("review_reasons")
  })

  test("locale option normalizes dates, currency and amounts from the model output", async () => {
    const extractor = createExtractor()
    const result = await extractor.analyseFile({
      path: imagePath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { locale: "en-IN" }
    })

    expect(result.issue_date).toEqual({ value: "2025-08-15", confidence: 0.95 })
    expect(result.due_date).toEqual({ value: "2025-09-15", confidence: 0.95 })
    expect(result.currency).toEqual({ value: "INR", confidence: 0.95 })
    expect(result.total_amount).toEqual({ value: "100000.00", confidence: 0.4 })
    expect(result.items[0].unit_price).toEqual({ value: "100000.00", confidence: 0.95 })
    expect(result.items[0].total).toEqual({ value: "100000.00", confidence: 0.4 })
    expect(result).not.toHaveProperty("needs_review")
  })

  test("confidence threshold tags low-confidence and missing required fields", async () => {
    nextObject.invoice_number = { value: null, confidence: 0 }
    const extractor = createExtractor()
    const result = await extractor.analyseFile({
      path: imagePath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { confidenceThreshold: 0.8 }
    })

    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toContain("low_confidence:total_amount (0.4 < 0.8)")
    expect(result.review_reasons).toContain("low_confidence:items[0].total (0.4 < 0.8)")
    expect(result.review_reasons).toContain("low_confidence:invoice_number (0 < 0.8)")
    expect(result.review_reasons).toContain("missing_required_field:invoice_number")
    // Values are not normalized when locale is not enabled.
    expect(result.issue_date.value).toBe("15/08/2025")
  })

  test("invalid dates are left untouched and flagged instead of throwing", async () => {
    nextObject.issue_date = { value: "31/02/2025", confidence: 0.95 }
    const extractor = createExtractor()
    const result = await extractor.analyseFile({
      path: imagePath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { locale: "en-IN", confidenceThreshold: 0.8 }
    })

    expect(result.issue_date).toEqual({ value: "31/02/2025", confidence: 0.95 })
    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toContain("invalid_date:issue_date")
  })

  test("rejects invalid programmatic options before calling the model", async () => {
    const extractor = createExtractor()

    await expect(
      extractor.analyseFile({
        path: imagePath,
        prompt: "EXTRACT_INVOICE",
        output: outputSchema,
        options: { locale: "not a locale" }
      })
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      extractor.analyseFile({
        path: imagePath,
        prompt: "EXTRACT_INVOICE",
        output: outputSchema,
        options: { confidenceThreshold: 1.5 }
      })
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      extractor.analyseFile({
        path: imagePath,
        prompt: "EXTRACT_INVOICE",
        output: outputSchema,
        options: { ocrLanguage: "english" }
      })
    ).rejects.toBeInstanceOf(ValidationError)

    expect(generateObjectMock).not.toHaveBeenCalled()
  })

  test("OCR language runs the mocked OCR runner and sends recognized text to the model", async () => {
    const ocrCalls: Array<{ image: Buffer; mimeType: string; language: string }> = []
    const ocrRunner = async (input: { image: Buffer; mimeType: string; language: string }) => {
      ocrCalls.push(input)
      return "OCR TEXT: Invoice INV-001 15/08/2025 ₹ 1,00,000.00"
    }

    const extractor = createExtractor()
    const result = await extractor.analyseFile({
      path: imagePath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { ocrLanguage: "mar+hin+eng", ocrRunner, locale: "en-IN" }
    })

    expect(ocrCalls).toHaveLength(1)
    expect(ocrCalls[0].language).toBe("mar+hin+eng")
    expect(ocrCalls[0].mimeType).toBe("image/png")
    expect(ocrCalls[0].image.equals(Buffer.from("fake-png-bytes"))).toBe(true)

    expect(generateObjectMock).toHaveBeenCalledTimes(1)
    const args = generateObjectMock.mock.calls[0][0] as GenerateObjectArgs
    expect(args.messages?.[0].content).toEqual([
      { type: "text", text: "OCR TEXT: Invoice INV-001 15/08/2025 ₹ 1,00,000.00" }
    ])
    expect(result.issue_date.value).toBe("2025-08-15")
    expect(result.currency.value).toBe("INR")
    expect(result.total_amount.value).toBe("100000.00")
  })

  test("OCR is not run for text or PDF inputs", async () => {
    let ocrCalls = 0
    const ocrRunner = async () => {
      ocrCalls += 1
      return "should not be used"
    }
    const extractor = createExtractor()

    await extractor.analyseFile({
      path: pdfPath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { ocrLanguage: "eng", ocrRunner }
    })
    const pdfArgs = generateObjectMock.mock.calls[0][0] as GenerateObjectArgs
    expect(pdfArgs.messages?.[0].content[0]).toMatchObject({ type: "file", mediaType: "application/pdf" })

    await extractor.analyseFile({
      path: textPath,
      prompt: "EXTRACT_INVOICE",
      output: outputSchema,
      options: { ocrLanguage: "eng", ocrRunner }
    })
    const textArgs = generateObjectMock.mock.calls[1][0] as GenerateObjectArgs
    expect(textArgs.prompt).toBe("Invoice INV-001 total 1,00,000.00")

    expect(ocrCalls).toBe(0)
  })

  test("maps OCR configuration failures to validation errors and runtime failures to processing errors", async () => {
    const extractor = createExtractor()

    const configFailure = async () => {
      throw new OcrError("unsupported_language", "Tesseract language pack(s) not installed: hin.", {
        installed: ["eng"],
        missing: ["hin"]
      })
    }
    await expect(
      extractor.analyseFile({
        path: imagePath,
        prompt: "EXTRACT_INVOICE",
        output: outputSchema,
        options: { ocrLanguage: "hin", ocrRunner: configFailure }
      })
    ).rejects.toThrow("Tesseract language pack(s) not installed: hin.")

    const runtimeFailure = async () => {
      throw new OcrError("failed", "Tesseract OCR failed: exit code 1")
    }
    const error = await extractor
      .analyseFile({
        path: imagePath,
        prompt: "EXTRACT_INVOICE",
        output: outputSchema,
        options: { ocrLanguage: "eng", ocrRunner: runtimeFailure }
      })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(BaseError)
    expect((error as InstanceType<typeof BaseError>).statusCode).toBe(500)
    expect((error as Error).name).toBe("ProcessingError")
    expect(generateObjectMock).not.toHaveBeenCalled()
  })
})
