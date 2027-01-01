import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

export const DEFAULT_DEDUPE_STORE_PATH = ".ai-invoice-extractor-dedupe.json"

export type DedupeEntry<T = unknown> = {
  path: string
  processedAt: string
  fingerprint?: string
  data: T
}

type DedupeLedger = {
  version: 1
  entries: Record<string, DedupeEntry>
}

export class DedupeStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DedupeStoreError"
  }
}

export const FileHashUtils = {
  /** SHA-256 hex digest of file contents. */
  sha256(input: Buffer | string): string {
    return createHash("sha256").update(input).digest("hex")
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidEntry(value: unknown): value is DedupeEntry {
  if (!isRecord(value)) return false
  if (typeof value.path !== "string" || typeof value.processedAt !== "string") return false
  if (value.fingerprint !== undefined && typeof value.fingerprint !== "string") return false
  return "data" in value
}

/**
 * Small opt-in JSON ledger keyed by SHA-256 file hash. The CLI records only
 * successful extractions, so a later duplicate can return the cached result
 * without calling the AI provider again.
 */
export class DedupeStore {
  private readonly storePath: string
  private readonly targetPath: string

  constructor(storePath: string) {
    this.storePath = storePath
    this.targetPath = resolve(storePath)
  }

  private load(): DedupeLedger {
    if (!existsSync(this.targetPath)) return { version: 1, entries: {} }

    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.targetPath, "utf8"))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new DedupeStoreError(`Unable to read dedupe store at ${this.storePath}: ${reason}`)
    }

    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      throw new DedupeStoreError(
        `Invalid dedupe store at ${this.storePath}: expected version 1 with an entries object.`
      )
    }

    const entries: Record<string, DedupeEntry> = {}
    for (const [hash, entry] of Object.entries(parsed.entries)) {
      if (!isValidEntry(entry)) {
        throw new DedupeStoreError(`Invalid dedupe store at ${this.storePath}: malformed entry for hash ${hash}.`)
      }
      entries[hash] = entry
    }

    return { version: 1, entries }
  }

  lookup(hash: string): DedupeEntry | undefined {
    return this.load().entries[hash]
  }

  record(hash: string, entry: DedupeEntry): void {
    const ledger = this.load()
    ledger.entries[hash] = entry

    const tempPath = `${this.targetPath}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.targetPath), { recursive: true })
      writeFileSync(tempPath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
      renameSync(tempPath, this.targetPath)
    } catch (error) {
      try {
        rmSync(tempPath, { force: true })
      } catch {
        // Best-effort cleanup; preserve the original write error.
      }
      const reason = error instanceof Error ? error.message : String(error)
      throw new DedupeStoreError(`Unable to write dedupe store at ${this.storePath}: ${reason}`)
    }
  }
}
