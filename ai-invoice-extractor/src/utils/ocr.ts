import { spawn } from "node:child_process"

export type OcrErrorReason = "unavailable" | "unsupported_language" | "failed" | "empty"

/**
 * Error raised by the optional Tesseract integration. Configuration problems
 * (missing binary or language pack) are distinguished from runtime failures so
 * the extractor can surface a caller-facing validation error.
 */
export class OcrError extends Error {
  public readonly reason: OcrErrorReason
  public readonly installed: string[]
  public readonly missing: string[]

  constructor(reason: OcrErrorReason, message: string, details: { installed?: string[]; missing?: string[] } = {}) {
    super(message)
    this.name = "OcrError"
    this.reason = reason
    this.installed = details.installed ?? []
    this.missing = details.missing ?? []
  }

  get isConfigurationError(): boolean {
    return this.reason === "unavailable" || this.reason === "unsupported_language"
  }
}

export type OcrInput = {
  image: Buffer
  mimeType: string
  language: string
}

export type OcrRunner = (input: OcrInput) => Promise<string>

export type OcrCommandResult = {
  stdout: string
  stderr: string
  exitCode: number | null
  errorCode?: string
}

export type OcrCommandRunner = (command: string, args: string[], input?: Buffer) => Promise<OcrCommandResult>

const OCR_LANGUAGE_TOKEN = /^[a-z]{3}(?:_[a-z0-9]+)*$/i

/**
 * Validate a Tesseract language expression such as "eng" or "mar+hin+eng".
 * Three-letter codes may carry a script suffix (e.g. "chi_sim").
 */
export function isValidOcrLanguage(value: string): boolean {
  const tokens = value.split("+")
  return tokens.length > 0 && tokens.every(token => OCR_LANGUAGE_TOKEN.test(token.trim()))
}

export function normalizeOcrLanguage(value: string): string | null {
  if (!isValidOcrLanguage(value)) return null

  const tokens = value.split("+").map(token => token.trim().toLowerCase())
  return [...new Set(tokens)].join("+")
}

/**
 * Parse the output of `tesseract --list-langs`. Header lines and paths are
 * ignored; language codes are normalized to lowercase.
 */
export function parseAvailableLanguages(output: string): string[] {
  const languages = output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => OCR_LANGUAGE_TOKEN.test(line))
    .map(line => line.toLowerCase())

  return [...new Set(languages)]
}

function unavailableError(): OcrError {
  return new OcrError(
    "unavailable",
    "Tesseract OCR is not available. Install Tesseract and ensure `tesseract` is on PATH, or omit --ocr-language."
  )
}

/**
 * Build an OCR runner backed by the Tesseract CLI. The command runner is
 * injectable so tests can exercise JSON-free OCR flows without spawning a
 * process or requiring any language pack to be installed.
 */
export function createTesseractOcr(runCommand: OcrCommandRunner = runChildProcess): OcrRunner {
  return async ({ image, language }) => {
    const normalized = normalizeOcrLanguage(language)
    if (!normalized) {
      throw new OcrError(
        "unsupported_language",
        `Invalid OCR language "${language}". Use three-letter Tesseract codes joined by "+" (for example: eng, hin, mar, mar+hin+eng).`
      )
    }

    const listResult = await runCommand("tesseract", ["--list-langs"])
    if (listResult.errorCode === "ENOENT") throw unavailableError()

    const installed = parseAvailableLanguages(`${listResult.stdout}\n${listResult.stderr}`)
    if (listResult.exitCode !== 0 && installed.length === 0) {
      const detail = listResult.stderr.trim() || listResult.stdout.trim()
      throw new OcrError(
        "unavailable",
        `Tesseract OCR is not available${detail ? `: ${detail}` : "."} Ensure \`tesseract\` is installed and on PATH.`
      )
    }

    const requested = normalized.split("+")
    const missing = requested.filter(code => !installed.includes(code))
    if (missing.length > 0) {
      throw new OcrError(
        "unsupported_language",
        `Tesseract language pack(s) not installed: ${missing.join(", ")}. Installed: ${installed.join(", ") || "(none)"}.`,
        { installed, missing }
      )
    }

    const result = await runCommand("tesseract", ["stdin", "stdout", "-l", normalized], image)
    if (result.errorCode === "ENOENT") throw unavailableError()
    if (result.errorCode) {
      throw new OcrError("failed", `Tesseract OCR failed: ${result.errorCode}.`)
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode ?? "unknown"}`
      throw new OcrError("failed", `Tesseract OCR failed: ${detail}`)
    }

    const text = result.stdout.trim()
    if (text === "") {
      throw new OcrError("empty", "Tesseract OCR returned no text for the image.")
    }

    return text
  }
}

function runChildProcess(command: string, args: string[], input?: Buffer): Promise<OcrCommandResult> {
  return new Promise(resolve => {
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (result: OcrCommandResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })
    } catch (error) {
      finish({
        stdout,
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
        errorCode: (error as NodeJS.ErrnoException).code ?? "SPAWN_FAILED"
      })
      return
    }

    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        stdout,
        stderr: stderr || error.message,
        exitCode: null,
        errorCode: error.code ?? "SPAWN_FAILED"
      })
    })
    child.on("close", (code: number | null) => {
      finish({ stdout, stderr, exitCode: code })
    })
    child.stdin?.on("error", () => {
      // Tesseract may exit before consuming stdin; the exit code/stderr carries the useful error.
    })
    child.stdin?.end(input)
  })
}

export const runTesseractOcr: OcrRunner = createTesseractOcr()
