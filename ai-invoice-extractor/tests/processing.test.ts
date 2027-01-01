import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DedupeStore, DedupeStoreError, FileHashUtils } from "../src/utils/dedupe"
import {
  createTesseractOcr,
  isValidOcrLanguage,
  normalizeOcrLanguage,
  type OcrCommandRunner,
  OcrError,
  parseAvailableLanguages
} from "../src/utils/ocr"
import {
  confidenceThresholdSchema,
  extractionOptionsSchema,
  localeSchema,
  ocrLanguageSchema
} from "../src/utils/options"
import { applyRegionalParsing, normalizeCurrency, normalizeDate, normalizeRegionalAmount } from "../src/utils/regional"
import { collectConfidenceReviewReasons, postProcessExtraction } from "../src/utils/review"

const field = (value: unknown, confidence = 0.95) => ({ value, confidence })

function invoiceFixture() {
  return {
    document_type: field("invoice"),
    invoice_number: field("INV-001"),
    issue_date: field("15/08/2025"),
    due_date: field("15-09-2025"),
    supplier: {
      name: field("Acme Supplies"),
      vat_id: field("VAT123"),
      address: field("1 Test Street")
    },
    customer: {
      name: field("Test Customer"),
      address: field("2 Test Road")
    },
    items: [
      {
        description: field("Consulting"),
        quantity: field("1"),
        unit_price: field("1,00,000.00"),
        total: field("1,00,000.00")
      }
    ],
    total_amount: field("1,00,000.00"),
    currency: field("₹")
  }
}

const optionEnvKeys = [
  "EXTRACTOR_LOCALE",
  "EXTRACTOR_CONFIDENCE_THRESHOLD",
  "EXTRACTOR_OCR_LANGUAGE",
  "EXTRACTOR_DEDUPE",
  "EXTRACTOR_DEDUPE_STORE"
] as const

describe("regional normalization", () => {
  it("normalizes DD/MM/YYYY and DD-MM-YYYY to ISO-8601 for day-first locales", () => {
    expect(normalizeDate("15/08/2025", { locale: "en-IN" })).toEqual({ status: "normalized", value: "2025-08-15" })
    expect(normalizeDate("15-08-2025", { locale: "en-IN" })).toEqual({ status: "normalized", value: "2025-08-15" })
    expect(normalizeDate("05/06/2025", { locale: "en-GB" })).toEqual({ status: "normalized", value: "2025-06-05" })
    expect(normalizeDate("01-02-2025", { locale: "en-IN" })).toEqual({ status: "normalized", value: "2025-02-01" })
  })

  it("respects month-first locales and leaves ISO dates unchanged", () => {
    expect(normalizeDate("08/15/2025", { locale: "en-US" })).toEqual({ status: "normalized", value: "2025-08-15" })
    expect(normalizeDate("2025-08-15", { locale: "en-IN" })).toEqual({ status: "unchanged", value: "2025-08-15" })
    expect(normalizeDate("2025-08-15T10:30:00.000Z", { locale: "en-IN" })).toEqual({
      status: "unchanged",
      value: "2025-08-15T10:30:00.000Z"
    })
  })

  it("reports invalid dates and day/month ambiguity without throwing", () => {
    expect(normalizeDate("31/02/2025", { locale: "en-IN" })).toEqual({ status: "invalid", value: "31/02/2025" })
    expect(normalizeDate("15/13/2025", { locale: "en-IN" })).toEqual({ status: "invalid", value: "15/13/2025" })
    expect(normalizeDate("not a date", { locale: "en-IN" })).toEqual({ status: "invalid", value: "not a date" })
    expect(normalizeDate("", { locale: "en-IN" })).toEqual({ status: "invalid", value: "" })
    expect(normalizeDate("25/25/2025")).toEqual({ status: "invalid", value: "25/25/2025" })

    const ambiguous = normalizeDate("05/06/2025")
    expect(ambiguous.status).toBe("ambiguous")
    if (ambiguous.status === "ambiguous") {
      expect(ambiguous.value).toBe("05/06/2025")
      expect(ambiguous.candidates).toEqual(["2025-06-05", "2025-05-06"])
    }
  })

  it("maps rupees and currency codes to ISO-4217 codes", () => {
    expect(normalizeCurrency("₹")).toBe("INR")
    expect(normalizeCurrency("INR")).toBe("INR")
    expect(normalizeCurrency("inr")).toBe("INR")
    expect(normalizeCurrency("Rs.")).toBe("INR")
    expect(normalizeCurrency("₹ INR")).toBe("INR")
    expect(normalizeCurrency("$")).toBe("USD")
    expect(normalizeCurrency("€")).toBe("EUR")
    expect(normalizeCurrency("Unknown")).toBe("Unknown")
    expect(normalizeCurrency(null)).toBeNull()
  })

  it("parses Indian grouped amounts and currency-prefixed strings", () => {
    expect(normalizeRegionalAmount("1,00,000.00")).toBe("100000.00")
    expect(normalizeRegionalAmount("₹1,00,000.00")).toBe("100000.00")
    expect(normalizeRegionalAmount("INR 1,00,000.00")).toBe("100000.00")
    expect(normalizeRegionalAmount("Rs. 1,00,000")).toBe("100000")
    expect(normalizeRegionalAmount("1,00,00,000.50")).toBe("10000000.50")
    expect(normalizeRegionalAmount("1,000,000.00")).toBe("1000000.00")
    expect(normalizeRegionalAmount("(1,00,000.00)")).toBe("-100000.00")
    expect(normalizeRegionalAmount("100000.00")).toBe("100000.00")
  })

  it("leaves malformed or non-string amounts untouched", () => {
    expect(normalizeRegionalAmount("1,23,45.00")).toBe("1,23,45.00")
    expect(normalizeRegionalAmount("abc")).toBe("abc")
    expect(normalizeRegionalAmount(12345.67)).toBe(12345.67)
    expect(normalizeRegionalAmount(null)).toBeNull()
  })
})

describe("confidence review tagging", () => {
  it("returns the original object when no post-processing options are enabled", () => {
    const original = invoiceFixture()
    expect(postProcessExtraction(original)).toBe(original)
    expect(original).not.toHaveProperty("needs_review")
    expect(original).not.toHaveProperty("review_reasons")
  })

  it("normalizes locale fields while preserving confidence wrappers", () => {
    const result = postProcessExtraction(invoiceFixture(), { locale: "en-IN" })

    expect(result.issue_date).toEqual({ value: "2025-08-15", confidence: 0.95 })
    expect(result.due_date).toEqual({ value: "2025-09-15", confidence: 0.95 })
    expect(result.currency).toEqual({ value: "INR", confidence: 0.95 })
    expect(result.total_amount).toEqual({ value: "100000.00", confidence: 0.95 })
    expect(result.items[0].unit_price).toEqual({ value: "100000.00", confidence: 0.95 })
    expect(result.items[0].total).toEqual({ value: "100000.00", confidence: 0.95 })
    expect(result).not.toHaveProperty("needs_review")
  })

  it("leaves invalid and ambiguous dates untouched and records review reasons", () => {
    const fixture = invoiceFixture()
    fixture.issue_date = field("31/02/2025")
    fixture.due_date = field("31-04-2025")

    const result = postProcessExtraction(fixture, { locale: "en-IN" })
    expect(result.issue_date.value).toBe("31/02/2025")
    expect(result.due_date.value).toBe("31-04-2025")
    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toEqual(["invalid_date:issue_date", "invalid_date:due_date"])

    const autoFixture = invoiceFixture()
    autoFixture.due_date = field("05/06/2025")
    const auto = applyRegionalParsing(autoFixture, {})
    // With no locale, 15/08/2025 is unambiguously day-first and normalizes;
    // 05/06/2025 is ambiguous and must be left untouched and flagged.
    expect(auto.data.issue_date.value).toBe("2025-08-15")
    expect(auto.data.due_date.value).toBe("05/06/2025")
    expect(auto.reviewReasons).toEqual(["ambiguous_date:due_date"])
  })

  it("tags low-confidence fields and missing required fields", () => {
    const fixture = invoiceFixture()
    fixture.total_amount = field("100000.00", 0.4)
    fixture.supplier.name = field(null, 0)
    fixture.invoice_number = field("INV-001", 0.2)

    const result = postProcessExtraction(fixture, { confidenceThreshold: 0.8 })
    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toContain("low_confidence:total_amount (0.4 < 0.8)")
    expect(result.review_reasons).toContain("low_confidence:supplier.name (0 < 0.8)")
    expect(result.review_reasons).toContain("missing_required_field:supplier.name")
    expect(result.review_reasons).toContain("low_confidence:invoice_number (0.2 < 0.8)")
  })

  it("reports missing required fields even when confidence is high", () => {
    const fixture = invoiceFixture()
    fixture.invoice_number = field(null, 0.95)
    fixture.currency = field("  ", 0.95)
    fixture.supplier.name = field("", 0.95)

    const reasons = collectConfidenceReviewReasons(fixture, 0.5)
    expect(reasons).toContain("missing_required_field:invoice_number")
    expect(reasons).toContain("missing_required_field:currency")
    expect(reasons).toContain("missing_required_field:supplier.name")

    const result = postProcessExtraction(fixture, { confidenceThreshold: 0.5 })
    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toEqual(expect.arrayContaining(reasons))
  })

  it("marks clean records as not needing review when a threshold is configured", () => {
    const clean = invoiceFixture()
    clean.issue_date = field("2025-08-15")
    clean.due_date = field("2025-09-15")
    clean.total_amount = field("100000.00")
    clean.currency = field("INR")
    clean.items[0].unit_price = field("100000.00")
    clean.items[0].total = field("100000.00")

    expect(collectConfidenceReviewReasons(clean, 0.8)).toEqual([])
    const result = postProcessExtraction(clean, { confidenceThreshold: 0.8 })
    expect(result.needs_review).toBe(false)
    expect(result.review_reasons).toEqual([])
    expect(result.issue_date.confidence).toBe(0.95)
  })

  it("flags only confidences strictly below the threshold", () => {
    const fixture = invoiceFixture()
    fixture.total_amount = field("100.00", 0.8)
    const result = postProcessExtraction(fixture, { confidenceThreshold: 0.8 })
    expect(result.needs_review).toBe(false)
    expect(result.review_reasons).toEqual([])
  })

  it("applies locale normalization and threshold review together", () => {
    const fixture = invoiceFixture()
    fixture.items[0].total = field("1,00,000.00", 0.3)

    const result = postProcessExtraction(fixture, { locale: "en-IN", confidenceThreshold: 0.8 })
    expect(result.issue_date.value).toBe("2025-08-15")
    expect(result.currency.value).toBe("INR")
    expect(result.total_amount.value).toBe("100000.00")
    expect(result.items[0].total).toEqual({ value: "100000.00", confidence: 0.3 })
    expect(result.needs_review).toBe(true)
    expect(result.review_reasons).toContain("low_confidence:items[0].total (0.3 < 0.8)")
  })
})

describe("option validation", () => {
  it("accepts valid BCP-47 locales and rejects malformed values", () => {
    expect(localeSchema.parse("en-IN")).toBe("en-IN")
    expect(localeSchema.parse("en-GB")).toBe("en-GB")
    expect(localeSchema.safeParse("not a locale").success).toBe(false)
    expect(localeSchema.safeParse("en_US").success).toBe(false)
    expect(localeSchema.safeParse("").success).toBe(false)
  })

  it("accepts thresholds between 0 and 1 and coerces numeric strings", () => {
    expect(confidenceThresholdSchema.parse(0)).toBe(0)
    expect(confidenceThresholdSchema.parse(1)).toBe(1)
    expect(confidenceThresholdSchema.parse("0.75")).toBe(0.75)
    expect(confidenceThresholdSchema.safeParse("1.5").success).toBe(false)
    expect(confidenceThresholdSchema.safeParse("-0.1").success).toBe(false)
    expect(confidenceThresholdSchema.safeParse("abc").success).toBe(false)
    expect(confidenceThresholdSchema.safeParse("").success).toBe(false)
  })

  it("validates and normalizes Tesseract language expressions", () => {
    expect(ocrLanguageSchema.parse(" MAR+hin+eng ")).toBe("mar+hin+eng")
    expect(ocrLanguageSchema.parse("ENG")).toBe("eng")
    expect(ocrLanguageSchema.parse("chi_sim")).toBe("chi_sim")
    expect(ocrLanguageSchema.safeParse("english").success).toBe(false)
    expect(ocrLanguageSchema.safeParse("eng+").success).toBe(false)
    expect(ocrLanguageSchema.safeParse("").success).toBe(false)
    expect(ocrLanguageSchema.safeParse("eng;hin").success).toBe(false)
  })

  it("leaves unset extraction options unset", () => {
    expect(extractionOptionsSchema.parse({})).toEqual({})
    expect(
      extractionOptionsSchema.parse({ locale: "en-IN", confidenceThreshold: "0.6", ocrLanguage: "hin+eng" })
    ).toEqual({
      locale: "en-IN",
      confidenceThreshold: 0.6,
      ocrLanguage: "hin+eng"
    })
  })
})

describe("OCR language handling", () => {
  it("validates language tokens and parses installed language lists", () => {
    expect(isValidOcrLanguage("eng")).toBe(true)
    expect(isValidOcrLanguage("mar+hin+eng")).toBe(true)
    expect(isValidOcrLanguage("eng+")).toBe(false)
    expect(normalizeOcrLanguage(" HIN + mar + hin ")).toBe("hin+mar")
    expect(normalizeOcrLanguage("english")).toBeNull()

    const output = [
      'List of available languages in "C:\\Program Files\\Tesseract-OCR/tessdata/" (4):',
      "eng",
      "HIN",
      "mar",
      "osd",
      "eng",
      ""
    ].join("\r\n")
    expect(parseAvailableLanguages(output)).toEqual(["eng", "hin", "mar", "osd"])
  })

  it("uses the injected command runner to list languages and OCR an image", async () => {
    const calls: Array<{ command: string; args: string[]; input?: Buffer }> = []
    const run: OcrCommandRunner = async (command, args, input) => {
      calls.push({ command, args, input })
      if (args[0] === "--list-langs") {
        return { stdout: "List of available languages (3):\neng\nhin\nmar\n", stderr: "", exitCode: 0 }
      }
      return { stdout: "  Invoice total 1,00,000.00  \n", stderr: "", exitCode: 0 }
    }

    const ocr = createTesseractOcr(run)
    const image = Buffer.from("fake-image-bytes")
    const text = await ocr({ image, mimeType: "image/png", language: "MAR+hin+eng" })

    expect(text).toBe("Invoice total 1,00,000.00")
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ command: "tesseract", args: ["--list-langs"], input: undefined })
    expect(calls[1]).toEqual({ command: "tesseract", args: ["stdin", "stdout", "-l", "mar+hin+eng"], input: image })
  })

  it("rejects invalid languages and missing language packs before running OCR", async () => {
    const calls: Array<{ args: string[] }> = []
    const run: OcrCommandRunner = async (_command, args) => {
      calls.push({ args })
      return { stdout: "List of available languages (2):\neng\nmar\n", stderr: "", exitCode: 0 }
    }
    const ocr = createTesseractOcr(run)

    await expect(ocr({ image: Buffer.from("x"), mimeType: "image/png", language: "english" })).rejects.toMatchObject({
      name: "OcrError",
      reason: "unsupported_language"
    })
    expect(calls).toHaveLength(0)

    const error = await ocr({ image: Buffer.from("x"), mimeType: "image/png", language: "hin+eng" }).catch(e => e)
    expect(error).toBeInstanceOf(OcrError)
    expect(error.reason).toBe("unsupported_language")
    expect(error.missing).toEqual(["hin"])
    expect(error.installed).toEqual(["eng", "mar"])
    // Only the language listing ran; OCR itself must not start with a missing pack.
    expect(calls).toHaveLength(1)
  })

  it("reports a missing Tesseract binary, runtime failure, and empty output distinctly", async () => {
    const missing = createTesseractOcr(async () => ({
      stdout: "",
      stderr: "spawn tesseract ENOENT",
      exitCode: null,
      errorCode: "ENOENT"
    }))
    await expect(missing({ image: Buffer.from("x"), mimeType: "image/png", language: "eng" })).rejects.toMatchObject({
      name: "OcrError",
      reason: "unavailable"
    })

    const failing = createTesseractOcr(async (_command, args) =>
      args[0] === "--list-langs"
        ? { stdout: "eng\n", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "Error opening data file eng.traineddata", exitCode: 1 }
    )
    await expect(failing({ image: Buffer.from("x"), mimeType: "image/png", language: "eng" })).rejects.toMatchObject({
      name: "OcrError",
      reason: "failed"
    })

    const empty = createTesseractOcr(async (_command, args) =>
      args[0] === "--list-langs"
        ? { stdout: "eng\n", stderr: "", exitCode: 0 }
        : { stdout: "  \n", stderr: "", exitCode: 0 }
    )
    await expect(empty({ image: Buffer.from("x"), mimeType: "image/png", language: "eng" })).rejects.toMatchObject({
      name: "OcrError",
      reason: "empty"
    })
  })
})

describe("SHA-256 dedupe store", () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "invoice-dedupe-"))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("computes SHA-256 hex digests of file contents", () => {
    const expected = createHash("sha256").update("abc").digest("hex")
    expect(FileHashUtils.sha256("abc")).toBe(expected)
    expect(FileHashUtils.sha256(Buffer.from("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
    expect(FileHashUtils.sha256(Buffer.from("same content"))).toBe(FileHashUtils.sha256(Buffer.from("same content")))
  })

  it("persists entries by hash across store instances", () => {
    const storePath = join(tempDir, "nested", "dedupe.json")
    const hash = FileHashUtils.sha256("invoice bytes")
    const entry = {
      path: "first.png",
      processedAt: "2026-01-01T00:00:00.000Z",
      data: { invoice_number: "INV-001", total_amount: "100000.00" }
    }

    const store = new DedupeStore(storePath)
    expect(store.lookup(hash)).toBeUndefined()
    store.record(hash, entry)

    const reloaded = new DedupeStore(storePath)
    expect(reloaded.lookup(hash)).toEqual(entry)
    expect(reloaded.lookup(FileHashUtils.sha256("other bytes"))).toBeUndefined()
  })

  it("overwrites an existing hash entry and keeps other entries", () => {
    const store = new DedupeStore(join(tempDir, "dedupe.json"))
    const first = FileHashUtils.sha256("first")
    const second = FileHashUtils.sha256("second")

    store.record(first, { path: "a.png", processedAt: "2026-01-01T00:00:00.000Z", data: { version: 1 } })
    store.record(second, { path: "b.png", processedAt: "2026-01-01T00:00:01.000Z", data: { version: 2 } })
    store.record(first, { path: "a-copy.png", processedAt: "2026-01-01T00:00:02.000Z", data: { version: 3 } })

    expect(store.lookup(first)?.data).toEqual({ version: 3 })
    expect(store.lookup(second)?.data).toEqual({ version: 2 })
  })

  it("reports corrupt or malformed store files instead of throwing raw errors", () => {
    const storePath = join(tempDir, "dedupe.json")
    writeFileSync(storePath, "{not valid json")
    expect(() => new DedupeStore(storePath).lookup("abc")).toThrow(DedupeStoreError)

    writeFileSync(storePath, JSON.stringify({ version: 1, entries: [] }))
    expect(() => new DedupeStore(storePath).lookup("abc")).toThrow(DedupeStoreError)

    writeFileSync(storePath, JSON.stringify({ version: 2, entries: {} }))
    expect(() => new DedupeStore(storePath).lookup("abc")).toThrow(DedupeStoreError)
  })
})

describe("opt-in environment configuration", () => {
  const snapshot = Object.fromEntries(optionEnvKeys.map(key => [key, process.env[key]]))

  beforeEach(() => {
    for (const key of optionEnvKeys) delete process.env[key]
  })

  afterEach(() => {
    for (const key of optionEnvKeys) {
      if (snapshot[key] === undefined) delete process.env[key]
      else process.env[key] = snapshot[key]
    }
  })

  it("leaves all processing options disabled/undefined by default", async () => {
    vi.resetModules()
    const { env } = await import("@/libs/env")
    const { config } = await import("@/libs/config")

    expect(env.EXTRACTOR_LOCALE).toBeUndefined()
    expect(env.EXTRACTOR_CONFIDENCE_THRESHOLD).toBeUndefined()
    expect(env.EXTRACTOR_OCR_LANGUAGE).toBeUndefined()
    expect(env.EXTRACTOR_DEDUPE).toBe(false)
    expect(env.EXTRACTOR_DEDUPE_STORE).toBeUndefined()
    expect(config.processing).toEqual({
      locale: undefined,
      confidenceThreshold: undefined,
      ocrLanguage: undefined,
      dedupe: false,
      dedupeStorePath: ".ai-invoice-extractor-dedupe.json"
    })
  })

  it("reads and validates processing options from the environment", async () => {
    process.env.EXTRACTOR_LOCALE = "en-IN"
    process.env.EXTRACTOR_CONFIDENCE_THRESHOLD = "0.8"
    process.env.EXTRACTOR_OCR_LANGUAGE = "MAR+hin+eng"
    process.env.EXTRACTOR_DEDUPE = "true"
    process.env.EXTRACTOR_DEDUPE_STORE = "custom-dedupe.json"
    vi.resetModules()
    const { env } = await import("@/libs/env")
    const { config } = await import("@/libs/config")

    expect(env.EXTRACTOR_LOCALE).toBe("en-IN")
    expect(env.EXTRACTOR_CONFIDENCE_THRESHOLD).toBe(0.8)
    expect(env.EXTRACTOR_OCR_LANGUAGE).toBe("mar+hin+eng")
    expect(env.EXTRACTOR_DEDUPE).toBe(true)
    expect(env.EXTRACTOR_DEDUPE_STORE).toBe("custom-dedupe.json")
    expect(config.processing).toEqual({
      locale: "en-IN",
      confidenceThreshold: 0.8,
      ocrLanguage: "mar+hin+eng",
      dedupe: true,
      dedupeStorePath: "custom-dedupe.json"
    })
  })

  it("enables dedupe when only a store path is configured", async () => {
    process.env.EXTRACTOR_DEDUPE_STORE = "custom-dedupe.json"
    vi.resetModules()
    const { config } = await import("@/libs/config")
    expect(config.processing.dedupe).toBe(true)
    expect(config.processing.dedupeStorePath).toBe("custom-dedupe.json")
  })

  it("rejects invalid environment values", async () => {
    process.env.EXTRACTOR_CONFIDENCE_THRESHOLD = "1.5"
    vi.resetModules()
    await expect(import("@/libs/env")).rejects.toThrow(/Environment variables validation error/)

    delete process.env.EXTRACTOR_CONFIDENCE_THRESHOLD
    process.env.EXTRACTOR_OCR_LANGUAGE = "english"
    vi.resetModules()
    await expect(import("@/libs/env")).rejects.toThrow(/Environment variables validation error/)

    delete process.env.EXTRACTOR_OCR_LANGUAGE
    process.env.EXTRACTOR_LOCALE = "not a locale"
    vi.resetModules()
    await expect(import("@/libs/env")).rejects.toThrow(/Environment variables validation error/)
  })
})
