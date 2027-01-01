export type DateOrder = "dmy" | "mdy" | "auto"

export type DateParseResult =
  | { status: "normalized"; value: string }
  | { status: "unchanged"; value: string }
  | { status: "ambiguous"; value: string; candidates: string[] }
  | { status: "invalid"; value: string }

export type RegionalParseOptions = {
  locale?: string
  dateOrder?: DateOrder
}

/**
 * Whether a value is a plausible BCP-47 language tag accepted by Intl.Locale.
 */
export function isValidLocaleTag(value: string): boolean {
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value)) return false

  try {
    new Intl.Locale(value)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the day/month order for a locale. US English is month-first; the
 * opt-in regional parser treats other locales as day-first (e.g. en-IN, en-GB).
 */
export function dateOrderForLocale(locale: string): Exclude<DateOrder, "auto"> {
  const region = new Intl.Locale(locale).region
  return region === "US" ? "mdy" : "dmy"
}

function formatIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null

  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/**
 * Normalize a date to ISO-8601 (YYYY-MM-DD) without ever throwing on bad input.
 *
 * DD/MM/YYYY, DD-MM-YYYY and DD.MM.YYYY are interpreted using the locale's
 * order (or an explicit order). With no order and no locale, an auto-detected
 * day/month ambiguity is reported as "ambiguous" instead of guessed.
 */
export function normalizeDate(value: string, options: RegionalParseOptions = {}): DateParseResult {
  const original = value
  const input = value.trim()
  if (input === "") return { status: "invalid", value: original }

  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const [year, month, day] = input.split("-").map(Number)
    const iso = formatIsoDate(year, month, day)
    if (!iso) return { status: "invalid", value: original }
    return { status: iso === original ? "unchanged" : "normalized", value: iso }
  }

  if (/^\d{4}-\d{2}-\d{2}T/.test(input)) {
    return { status: "unchanged", value: input }
  }

  const match = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4})$/.exec(input)
  if (!match) return { status: "invalid", value: original }

  const first = Number(match[1])
  const second = Number(match[3])
  const year = Number(match[4])
  let order: DateOrder = options.dateOrder ?? "auto"

  if (order === "auto" && options.locale) {
    order = dateOrderForLocale(options.locale)
  }

  if (order === "auto") {
    const canBeDayFirst = first >= 1 && first <= 31 && second >= 1 && second <= 12
    const canBeMonthFirst = first >= 1 && first <= 12 && second >= 1 && second <= 31

    if (!canBeDayFirst && !canBeMonthFirst) return { status: "invalid", value: original }
    if (canBeDayFirst && !canBeMonthFirst) {
      order = "dmy"
    } else if (canBeMonthFirst && !canBeDayFirst) {
      order = "mdy"
    } else if (first === second) {
      order = "dmy"
    } else {
      const candidates = [formatIsoDate(year, second, first), formatIsoDate(year, first, second)].filter(
        (candidate): candidate is string => candidate !== null
      )
      return { status: "ambiguous", value: original, candidates: [...new Set(candidates)] }
    }
  }

  const iso = order === "dmy" ? formatIsoDate(year, second, first) : formatIsoDate(year, first, second)
  if (!iso) return { status: "invalid", value: original }

  return { status: iso === original ? "unchanged" : "normalized", value: iso }
}

const CURRENCY_ALIASES: Record<string, string> = {
  "₹": "INR",
  "₨": "INR",
  रु: "INR",
  RS: "INR",
  "RS.": "INR",
  INR: "INR",
  $: "USD",
  US$: "USD",
  USD: "USD",
  A$: "AUD",
  AUD: "AUD",
  C$: "CAD",
  CAD: "CAD",
  HK$: "HKD",
  HKD: "HKD",
  S$: "SGD",
  SGD: "SGD",
  NZ$: "NZD",
  NZD: "NZD",
  "€": "EUR",
  EUR: "EUR",
  "£": "GBP",
  GBP: "GBP",
  "¥": "JPY",
  JPY: "JPY",
  "￥": "CNY",
  CNY: "CNY",
  RMB: "CNY",
  "₩": "KRW",
  KRW: "KRW",
  "₽": "RUB",
  RUB: "RUB",
  CHF: "CHF",
  "₺": "TRY",
  TRY: "TRY",
  "฿": "THB",
  THB: "THB",
  "₫": "VND",
  VND: "VND",
  "₱": "PHP",
  PHP: "PHP",
  R$: "BRL",
  BRL: "BRL"
}

/**
 * Map common currency symbols, names and codes to ISO-4217 codes. Unknown
 * values are returned unchanged.
 */
export function normalizeCurrency(value: unknown): unknown {
  if (typeof value !== "string") return value

  const trimmed = value.trim()
  if (trimmed === "") return value

  const compact = trimmed.replace(/\s+/g, "").toUpperCase()
  const direct = CURRENCY_ALIASES[compact]
  if (direct) return direct

  // Accept paired forms such as "₹ INR" or "USD $".
  const prefix = /^([A-Z]{3})(.+)$/.exec(compact)
  if (prefix && CURRENCY_ALIASES[prefix[1]] === prefix[1] && CURRENCY_ALIASES[prefix[2]] === prefix[1]) {
    return prefix[1]
  }

  const suffix = /^(.+)([A-Z]{3})$/.exec(compact)
  if (suffix && CURRENCY_ALIASES[suffix[2]] === suffix[2] && CURRENCY_ALIASES[suffix[1]] === suffix[2]) {
    return suffix[2]
  }

  return value
}

const CURRENCY_TOKEN_PATTERN =
  /(?:₹|₨|रु|rs\.?|inr|usd|eur|gbp|aud|cad|jpy|cny|chf|krw|rub|try|thb|vnd|php|brl|hkd|sgd|nzd|₩|₽|₺|฿|₫|₱|\$|€|£|¥|￥)/gi

/**
 * Normalize grouped amounts to a plain decimal string.
 *
 * Indian grouping ("1,00,000.00") and Western grouping ("1,000,000.00") are
 * both accepted. Currency affixes, spaces and parentheses negatives are
 * handled. Numeric input and unrecognized strings are returned unchanged.
 */
export function normalizeRegionalAmount(value: unknown): unknown {
  if (typeof value !== "string") return value

  const original = value
  let normalized = value
    .trim()
    .replace(CURRENCY_TOKEN_PATTERN, "")
    .replace(/[\s\u00a0]/g, "")

  if (normalized === "") return original

  let negative = false
  if (normalized.startsWith("(") && normalized.endsWith(")")) {
    negative = true
    normalized = normalized.slice(1, -1)
  }
  if (normalized.startsWith("+")) {
    normalized = normalized.slice(1)
  }
  if (normalized.startsWith("-")) {
    negative = !negative
    normalized = normalized.slice(1)
  }
  if (normalized.endsWith("-")) {
    negative = !negative
    normalized = normalized.slice(0, -1)
  }

  const plain = /^\d+(?:\.\d+)?$/.test(normalized)
  const western = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(normalized)
  const indian = /^\d{1,2}(?:,\d{2})*,\d{3}(?:\.\d+)?$/.test(normalized)
  if (!plain && !western && !indian) return original

  const numeric = normalized.replace(/,/g, "")
  const result = `${negative ? "-" : ""}${numeric}`
  return result === original ? original : result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Apply opt-in regional parsing to an extraction result while preserving each
 * field's confidence wrapper. Invalid/ambiguous dates are left untouched and
 * reported as review reasons instead of throwing.
 */
export function applyRegionalParsing<T>(
  data: T,
  options: { locale?: string; dateOrder?: DateOrder } = {}
): { data: T; reviewReasons: string[] } {
  if (!isRecord(data)) return { data, reviewReasons: [] }

  let dateOrder: DateOrder = options.dateOrder ?? "auto"
  if (dateOrder === "auto" && options.locale) {
    try {
      dateOrder = dateOrderForLocale(options.locale)
    } catch {
      dateOrder = "auto"
    }
  }

  const result: Record<string, unknown> = { ...data }
  const reviewReasons: string[] = []

  for (const dateKey of ["issue_date", "due_date"] as const) {
    const field = result[dateKey]
    if (!isRecord(field) || typeof field.value !== "string" || field.value.trim() === "") continue

    const parsed = normalizeDate(field.value, { locale: options.locale, dateOrder })
    if (parsed.status === "normalized" || parsed.status === "unchanged") {
      if (parsed.value !== field.value) result[dateKey] = { ...field, value: parsed.value }
    } else {
      reviewReasons.push(`${parsed.status}_date:${dateKey}`)
    }
  }

  const currencyField = result.currency
  if (isRecord(currencyField)) {
    const normalized = normalizeCurrency(currencyField.value)
    if (normalized !== currencyField.value) result.currency = { ...currencyField, value: normalized }
  }

  const totalField = result.total_amount
  if (isRecord(totalField)) {
    const normalized = normalizeRegionalAmount(totalField.value)
    if (normalized !== totalField.value) result.total_amount = { ...totalField, value: normalized }
  }

  if (Array.isArray(result.items)) {
    let itemsChanged = false
    const items = result.items.map(item => {
      if (!isRecord(item)) return item

      let newItem: Record<string, unknown> | undefined
      for (const amountKey of ["unit_price", "total"] as const) {
        const field = item[amountKey]
        if (!isRecord(field)) continue

        const normalized = normalizeRegionalAmount(field.value)
        if (normalized !== field.value) {
          if (!newItem) newItem = { ...item }
          newItem[amountKey] = { ...field, value: normalized }
        }
      }

      if (newItem) {
        itemsChanged = true
        return newItem
      }
      return item
    })

    if (itemsChanged) result.items = items
  }

  return { data: result as T, reviewReasons }
}
