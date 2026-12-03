/**
 * Host half of the sidebar usage plugin.
 *
 * Folds provider-reported token usage for the current local day across every
 * Session (live events plus a cached backfill of stored logs) and serves one
 * JSON snapshot to the browser half through an owner-only exact Fetch route on
 * the shared `/api` channel. The account wallet is read through the Host
 * `deepseekAccount` service so the browser never handles the account token.
 *
 * @module @local/dsh-sidebar-usage
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Exact Fetch route the browser half polls. */
const ROUTE = '/api/sidebar-usage/state'

/** Owner-only route accepting a Platform web session token from the card. */
const TOKEN_ROUTE = '/api/sidebar-usage/token'

/** Upper bound for one pasted Platform token. */
const MAX_TOKEN_BYTES = 4096

/** Upper bound of live events buffered while one Session log is being scanned. */
const MAX_QUEUED_EVENTS = 5000

/** Coarse window: no event older than this can belong to the current local day. */
const LOOKBACK_MS = 26 * 60 * 60 * 1000

/** Defaults for every deployment option; a patch may override any of them. */
const DEFAULTS = {
  timezone: 'Asia/Shanghai',
  refreshIntervalMs: 20_000,
  balanceCacheMs: 25_000,
  peakMultiplier: 2,
  peakHours: [[9, 12], [14, 18]],
  pricing: {
    'deepseek-flash': { cacheHit: 0.02, cacheMiss: 1, output: 4 },
    'deepseek-v4-pro': { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
  },
  fallbackPricing: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  /** `auto` asks the Platform web usage endpoints first; `off` keeps the local estimate only. */
  official: 'auto',
  /** Reuse window for a successful official read. */
  officialCacheMs: 60_000,
  /** Reuse window for a failed official read, so a broken endpoint is not retried every poll. */
  officialRetryMs: 60_000,
  /** Optional Platform web session token; empty reuses the signed-in account grant. */
  userToken: '',
}

/** Deadline for one Platform usage request. */
const OFFICIAL_TIMEOUT_MS = 8_000

/** Platform usage error carrying a stable reason code. */
class UsageSourceError extends Error {
  /**
   * @param {string} code - stable reason: network, unauthorized, http-<status>, envelope-<code>.
   * @param {string} message - human-readable detail.
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Services the plugin cannot work without. */
export const inject = ['connection']

/**
 * Merge one row config over the defaults, keeping the price tables per model.
 * @param {Record<string, unknown> | undefined} config - row config from the patch layer.
 * @returns {typeof DEFAULTS} resolved options.
 */
function resolveOptions(config) {
  const input = config !== null && typeof config === 'object' ? config : {}
  const pricing = { ...DEFAULTS.pricing }
  if (input.pricing !== null && typeof input.pricing === 'object') {
    for (const [model, price] of Object.entries(input.pricing)) {
      if (price === null || typeof price !== 'object') continue
      const base = pricing[model] ?? DEFAULTS.fallbackPricing
      pricing[model] = {
        cacheHit: numberOr(price.cacheHit, base.cacheHit),
        cacheMiss: numberOr(price.cacheMiss, base.cacheMiss),
        output: numberOr(price.output, base.output),
      }
    }
  }
  const fallbackPricing = {
    cacheHit: numberOr(input.fallbackPricing?.cacheHit, DEFAULTS.fallbackPricing.cacheHit),
    cacheMiss: numberOr(input.fallbackPricing?.cacheMiss, DEFAULTS.fallbackPricing.cacheMiss),
    output: numberOr(input.fallbackPricing?.output, DEFAULTS.fallbackPricing.output),
  }
  return {
    timezone: typeof input.timezone === 'string' && input.timezone !== '' ? input.timezone : DEFAULTS.timezone,
    refreshIntervalMs: numberOr(input.refreshIntervalMs, DEFAULTS.refreshIntervalMs),
    balanceCacheMs: numberOr(input.balanceCacheMs, DEFAULTS.balanceCacheMs),
    peakMultiplier: numberOr(input.peakMultiplier, DEFAULTS.peakMultiplier),
    peakHours: parsePeakHours(input.peakHours, DEFAULTS.peakHours),
    pricing,
    fallbackPricing,
    official: input.official === 'off' ? 'off' : 'auto',
    officialCacheMs: numberOr(input.officialCacheMs, DEFAULTS.officialCacheMs),
    officialRetryMs: numberOr(input.officialRetryMs, DEFAULTS.officialRetryMs),
    userToken: typeof input.userToken === 'string' ? input.userToken.trim() : '',
  }
}

/**
 * Read one finite number, falling back to a default.
 * @param {unknown} value - candidate from the row config.
 * @param {number} fallback - default to use when the candidate is unusable.
 * @returns {number} the accepted value.
 */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Normalize `[[9, 12], [14, 18]]`-style half-open hour ranges.
 * @param {unknown} value - candidate from the row config.
 * @param {number[][]} fallback - default ranges.
 * @returns {number[][]} validated ranges.
 */
function parsePeakHours(value, fallback) {
  if (!Array.isArray(value)) return fallback
  const ranges = value
    .filter(range => Array.isArray(range) && range.length === 2)
    .map(range => [numberOr(range[0], 0), numberOr(range[1], 0)])
    .filter(range => range[0] >= 0 && range[0] < 24 && range[1] > range[0] && range[1] <= 24)
  return ranges.length > 0 ? ranges : fallback
}

/**
 * Convert an unknown count into a non-negative integer.
 * @param {unknown} value - reported token count.
 * @returns {number} accepted count.
 */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Build wall-clock parts for one instant in one IANA time zone.
 * @param {string} timeZone - IANA zone id.
 * @param {number} at - epoch milliseconds.
 * @returns {{year: number, month: number, day: number, hour: number, minute: number, second: number}} parts.
 */
function zoneParts(timeZone, at) {
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  }
  const parts = formatter.formatToParts(new Date(at))
  const pick = type => {
    const found = parts.find(part => part.type === type)
    return found === undefined ? 0 : Number(found.value)
  }
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  }
}

/**
 * Offset of one IANA zone from UTC at one instant, in milliseconds east.
 * @param {string} timeZone - IANA zone id.
 * @param {number} at - epoch milliseconds.
 * @returns {number} offset milliseconds east of UTC.
 */
function zoneOffsetMs(timeZone, at) {
  const parts = zoneParts(timeZone, at)
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return wall - Math.floor(at / 1000) * 1000
}

/**
 * Host half: one plugin row serving the sidebar snapshot.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {Record<string, unknown>} [config] - row config.
 */
export function apply(ctx, config = {}) {
  const options = resolveOptions(config)

  /** Per-Session ingestion state keyed by Session id. */
  const sessions = new Map()
  /** Current local day key, e.g. `2026-11-27`. */
  let day = ''
  /** Milliseconds east of UTC for `options.timezone` at the last refresh. */
  let offset = 0
  /** Today's token buckets. */
  let totals = emptyUsage()
  /** Today's cost in CNY and per-model rows. */
  const byModel = new Map()
  /** Local usage before the Platform UTC day begins (local midnight to the UTC boundary). */
  let earlyTotals = emptyUsage()
  /** Local per-model rows for that early slice. */
  const earlyByModel = new Map()
  /** Start of today in local time, epoch ms. */
  let dayStart = 0
  /** End of the early slice: the instant the Platform UTC day starts locally. */
  let earlyCutoff = 0
  /** Cached wallet read. */
  let balanceCache = { at: 0, value: undefined }
  /** Last completed log backfill. */
  let lastSync = 0
  /** In-flight backfill, shared by concurrent readers. */
  let syncing = null
  /** Last printed backfill diagnosis, to keep a broken log from spamming stderr. */
  let lastScanWarning = 0

  const now = () => Date.now()
  const computeOffset = () => {
    offset = zoneOffsetMs(options.timezone, now())
  }
  const localDate = at => new Date(at + offset)
  const dayKey = at => localDate(at).toISOString().slice(0, 10)
  const hourOf = at => localDate(at).getUTCHours()
  const weekdayOf = at => localDate(at).getUTCDay()
  /**
   * Whether one instant falls in a configured peak window on a weekday.
   * @param {number} at - epoch milliseconds.
   * @returns {boolean} true for peak pricing.
   */
  const isPeak = at => {
    const weekday = weekdayOf(at)
    if (weekday === 0 || weekday === 6) return false
    const hour = hourOf(at)
    return options.peakHours.some(([start, end]) => hour >= start && hour < end)
  }

  /**
   * Reset the day's aggregates when the local date moved on.
   * @returns {void}
   */
  const ensureDay = () => {
    const next = dayKey(now())
    if (next === day) return
    day = next
    totals = emptyUsage()
    byModel.clear()
    earlyTotals = emptyUsage()
    earlyByModel.clear()
    const localMidnight = Date.parse(`${next}T00:00:00Z`) - offset
    dayStart = localMidnight
    // The Platform exposes UTC-day buckets only; east of UTC that day starts
    // mid-morning locally (08:00 for Asia/Shanghai), leaving a local early slice
    // the official buckets cannot see.
    earlyCutoff = offset > 0 ? localMidnight + offset : localMidnight
  }

  /**
   * Session state record for one id, created on first sight.
   * @param {string} id - Session id.
   * @returns {{watermark: number, model: string|undefined, scanned: boolean, scanning: boolean, queue: object[], revision: unknown}} record.
   */
  const sessionState = id => {
    let entry = sessions.get(id)
    if (entry === undefined) {
      entry = {
        watermark: -1,
        model: undefined,
        scanned: false,
        scanning: false,
        queue: [],
        revision: undefined,
      }
      sessions.set(id, entry)
    }
    return entry
  }

  /**
   * Attribute one usage sample to the current day and one model.
   * @param {string} model - provider-owned model id.
   * @param {{inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number}} usage - reported buckets.
   * @param {number} at - commit time in epoch milliseconds.
   * @returns {void}
   */
  const record = (model, usage, at) => {
    if (dayKey(at) !== day) return
    const input = count(usage.inputTokens)
    const cacheRead = count(usage.cacheReadTokens)
    const cacheWrite = count(usage.cacheWriteTokens)
    const output = count(usage.outputTokens)
    if (input + cacheRead + cacheWrite + output === 0) return
    totals.input += input
    totals.cacheRead += cacheRead
    totals.cacheWrite += cacheWrite
    totals.output += output
    const price = options.pricing[model] ?? options.fallbackPricing
    const factor = isPeak(at) ? options.peakMultiplier : 1
    const cost = (((input + cacheWrite) * price.cacheMiss + cacheRead * price.cacheHit + output * price.output) / 1_000_000) * factor
    totals.cost += cost
    let row = byModel.get(model)
    if (row === undefined) {
      row = { model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }
      byModel.set(model, row)
    }
    row.input += input
    row.cacheRead += cacheRead
    row.cacheWrite += cacheWrite
    row.output += output
    row.cost += cost
    // Keep the slice the Platform UTC-day buckets cannot see (local midnight to
    // the zone's UTC boundary) so the card can report a whole local day.
    if (at < earlyCutoff) {
      earlyTotals.input += input
      earlyTotals.cacheRead += cacheRead
      earlyTotals.cacheWrite += cacheWrite
      earlyTotals.output += output
      earlyTotals.cost += cost
      let earlyRow = earlyByModel.get(model)
      if (earlyRow === undefined) {
        earlyRow = { model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }
        earlyByModel.set(model, earlyRow)
      }
      earlyRow.input += input
      earlyRow.cacheRead += cacheRead
      earlyRow.cacheWrite += cacheWrite
      earlyRow.output += output
      earlyRow.cost += cost
    }
  }

  /**
   * Fold one committed Session event into the day's aggregates.
   * @param {string} id - owning Session id.
   * @param {{seq: number, type: string, time: number, data?: object}} event - committed event.
   * @returns {void}
   */
  const ingest = (id, event) => {
    const entry = sessionState(id)
    if (typeof event?.seq !== 'number' || event.seq <= entry.watermark) return
    entry.watermark = event.seq
    // Stored rows may carry `usage`/`source` at the top level, live events under `data`.
    const data = event.data ?? event
    if (event.type === 'request/header') {
      const model = data.header?.config?.model
      if (typeof model === 'string') entry.model = model
      return
    }
    if (event.type === 'request/context') {
      if (typeof data.model === 'string') entry.model = data.model
      return
    }
    if (event.type !== 'assistant/message') return
    const usage = data.usage ?? event.usage
    if (usage === undefined || usage === null) return
    const source = data.message?.source ?? data.source ?? event.source
    const model = typeof source?.model === 'string' ? source.model : entry.model ?? 'unknown'
    entry.model = model
    record(model, usage, event.time)
  }

  /**
   * Scan one stored Session log and fold its own (non-inherited) events.
   * @param {object} query - `ctx.sessionQuery` service.
   * @param {string} id - Session id.
   * @param {object} entry - Session state record.
   * @returns {Promise<void>} resolution after the scan and any buffered live events.
   */
  const scan = async (query, id, entry) => {
    if (entry.scanning) return
    entry.scanning = true
    try {
      const snapshot = await query.readSession(id)
      const inherited = Number(snapshot.inheritedEventCount) || 0
      if (!entry.scanned) entry.watermark = Math.min(entry.watermark, inherited - 1)
      for (const event of snapshot.events) {
        if (typeof event?.seq === 'number' && event.seq < inherited) continue
        if (typeof event?.time === 'number' && now() - event.time > LOOKBACK_MS) continue
        ingest(id, event)
      }
      entry.scanned = true
      const persistence = ctx.get('sessionPersistence')
      const stat = await persistence?.stat?.(id)
      entry.revision = stat?.revision
    } catch (error) {
      if (now() - lastScanWarning > 60_000) {
        lastScanWarning = now()
        console.warn('[sidebar-usage] session scan failed', { sessionId: id, reason: String(error?.message ?? error) })
      }
    } finally {
      entry.scanning = false
      const pending = entry.queue
      entry.queue = []
      for (const event of pending) ingest(id, event)
    }
  }

  /**
   * Backfill stored logs, skipping Sessions already covered by the live stream.
   * @param {boolean} force - ignore the refresh interval.
   * @returns {Promise<void>} resolution after the pass.
   */
  const sync = async force => {
    if (syncing !== null) return syncing
    if (!force && now() - lastSync < options.refreshIntervalMs) return undefined
    syncing = (async () => {
      const query = ctx.get('sessionQuery')
      if (query?.listSessions === undefined || query?.readSession === undefined) return
      let records = []
      try {
        records = await query.listSessions()
      } catch {
        return
      }
      const persistence = ctx.get('sessionPersistence')
      for (const record of records) {
        const id = record?.header?.id
        if (typeof id !== 'string') continue
        const entry = sessionState(id)
        if (entry.scanned && record.live === true) continue
        if (entry.scanned && persistence?.stat !== undefined) {
          try {
            const stat = await persistence.stat(id)
            if (stat !== undefined && entry.revision !== undefined && stat.revision === entry.revision) continue
          } catch {
            // A failing stat is not a reason to skip the log read.
          }
        }
        await scan(query, id, entry)
      }
      lastSync = now()
    })().finally(() => {
      syncing = null
    })
    return syncing
  }

  /**
   * Release label this Host serves; the Platform client headers carry it.
   * @returns {string} version text, never empty.
   */
  const releaseVersion = (() => {
    let fromPackage = ''
    try {
      const installDir = process.env.DSH_INSTALL_DIR ?? ''
      if (installDir !== '') {
        fromPackage = String(JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8')).version ?? '')
      }
    } catch {
      fromPackage = ''
    }
    return fromPackage
  })()

  /**
   * Read the account wallet through the Host account service.
   * @param {string} locale - active UI language.
   * @param {string} version - browser build version reported by the caller.
   * @returns {Promise<object>} wallet snapshot for the browser half.
   */
  const readBalance = async (locale, version) => {
    const account = ctx.get('deepseekAccount')
    if (account?.getBalance === undefined) return { status: 'unavailable' }
    if (balanceCache.value !== undefined && now() - balanceCache.at < options.balanceCacheMs) {
      return balanceCache.value
    }
    const reported = typeof version === 'string' && version !== '' ? version : ''
    const clientVersion = reported !== '' ? reported : (process.env.DSH_CLIENT_VERSION ?? releaseVersion)
    /** @type {object} */
    let value
    try {
      const details = await account.getBalance({
        version: clientVersion,
        locale: typeof locale === 'string' && locale !== '' ? locale : 'en',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (details === null || details === undefined) value = { status: 'signed-out' }
      else if (details.status === 'ready') {
        value = { status: 'ready', wallets: details.value, bonusWallets: details.bonusWallets }
      } else value = { status: 'failed' }
    } catch {
      value = { status: 'failed' }
    }
    balanceCache = { at: now(), value }
    return value
  }

  /** Cached outcome of the Platform web usage read. */
  let officialCache = { at: 0, value: undefined }

  /** Source that answered last: `by_api_key` or `monthly`; tried first next time. */
  let officialPreferred = 'by_api_key'

  /** Small plugin state file beside the harness home. */
  const statePath = (() => {
    try {
      const home = ctx.get('dshHomePath')
      if (typeof home === 'function') return home('sidebar-usage.json')
    } catch {
      // Fall through to the environment.
    }
    return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sidebar-usage.json')
  })()

  /** Platform web session token pasted through the card, when one was saved. */
  let storedToken = (() => {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      return typeof parsed?.userToken === 'string' ? parsed.userToken.trim() : ''
    } catch {
      return ''
    }
  })()

  /**
   * Persist one Platform web session token for later starts.
   * @param {string} token - pasted token.
   * @returns {boolean} whether the file was written.
   */
  const saveStoredToken = token => {
    try {
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, `${JSON.stringify({ version: 1, userToken: token }, null, 2)}\n`, { mode: 0o600 })
      storedToken = token
      return true
    } catch (error) {
      console.warn('[sidebar-usage] could not persist the platform token', { reason: String(error?.message ?? error) })
      return false
    }
  }

  /**
   * Read the signed-in account session the usage endpoints share an origin with.
   * @returns {Promise<{token: string, origin: string, headers: Record<string, string>}>} session facts.
   */
  const accountSession = async () => {
    const empty = { token: '', origin: 'https://platform.deepseek.com', headers: {} }
    const account = ctx.get('deepseekAccount')
    if (account?.getPlatformSession === undefined) return empty
    try {
      const session = await account.getPlatformSession()
      return {
        token: typeof session?.token === 'string' ? session.token : '',
        origin: typeof session?.origin === 'string' ? session.origin : empty.origin,
        headers: session?.requestHeaders ?? {},
      }
    } catch {
      return empty
    }
  }

  /**
   * The token the official read should use, and where it came from.
   * @param {object} session - account session facts.
   * @returns {{token: string, source: 'config'|'stored'|'account'|'none'}} chosen token.
   */
  const usageToken = session => {
    if (options.userToken !== '') return { token: options.userToken, source: 'config' }
    if (storedToken !== '') return { token: storedToken, source: 'stored' }
    if (session.token !== '') return { token: session.token, source: 'account' }
    return { token: '', source: 'none' }
  }

  /**
   * Build the request headers one Platform usage call carries.
   * @param {string} token - bearer token.
   * @param {string} locale - active UI language.
   * @param {string} version - browser build version.
   * @param {Record<string, string>} extra - deployment headers from the account session.
   * @returns {Record<string, string>} request headers.
   */
  const usageHeaders = (token, locale, version, extra) => {
    const headers = {
      // The Platform web endpoints reject a bare Node client: the browser UA,
      // permissive Accept, and x-app-version are what the reference monitor sends.
      accept: '*/*',
      authorization: `Bearer ${token}`,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
      'x-app-version': '1.0.0',
      'x-client-platform': 'web',
      'x-client-version': typeof version === 'string' && version !== '' ? version : releaseVersion,
      'x-client-locale': String(locale).toLowerCase().startsWith('zh') ? 'zh_CN' : 'en_US',
      'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
    }
    for (const [name, header] of Object.entries(extra ?? {})) {
      if (typeof header === 'string' && !Object.hasOwn(headers, name.toLowerCase())) headers[name] = header
    }
    return headers
  }

  /**
   * Day-aligned hourly window the Platform expects: the browser rounds the zone
   * offset to whole hours and shifts the bounds by the remainder (its own `pi`).
   * @returns {{startSec: number, endSec: number, tzSec: number, nowSec: number}} aligned window.
   */
  const platformWindow = () => {
    const offsetSec = Math.round(offset / 1000)
    const tzSec = 3600 * Math.floor(offsetSec / 3600)
    const remainder = offsetSec - tzSec
    const startSec = Math.floor((Date.parse(`${dayKey(now())}T00:00:00Z`) - offset) / 1000) + remainder
    return { startSec, endSec: startSec + 86_400, tzSec, nowSec: Math.floor(now() / 1000) }
  }

  /**
   * Validate one pasted token against either Platform usage surface.
   * @param {string} token - candidate token.
   * @param {string} locale - active UI language.
   * @returns {Promise<void>} resolution when the token authorizes a usage read.
   */
  const probeToken = async (token, locale) => {
    const headers = usageHeaders(token, locale, releaseVersion, {})
    const window = platformWindow()
    const windowQuery = `start=${window.startSec}&end=${window.endSec}&tz=${window.tzSec}`
    let firstError
    try {
      const payload = await requestUsageJson(
        `https://platform.deepseek.com/api/v0/usage/by_api_key/amount?${windowQuery}`, headers)
      if (Array.isArray(payload?.data?.biz_data?.series)) return
      firstError = new UsageSourceError('protocol', `unexpected payload shape (${describeShape(payload)})`)
    } catch (error) {
      firstError = error
    }
    const local = new Date(now() + offset)
    const monthQuery = `month=${local.getUTCMonth() + 1}&year=${local.getUTCFullYear()}`
    try {
      const payload = await requestUsageJson(
        `https://platform.deepseek.com/api/v0/usage/amount?${monthQuery}`, headers)
      if (Array.isArray(payload?.data?.biz_data?.days)) return
      throw new UsageSourceError('protocol', `unexpected payload shape (${describeShape(payload)})`)
    } catch (error) {
      throw error instanceof UsageSourceError && error.code !== 'protocol' ? error : firstError
    }
  }

  /**
   * Read the Platform usage window for the current local day from the private
   * web endpoints the Platform usage page itself loads, falling back to the
   * signed-in account grant when no explicit token is configured.
   * @param {string} locale - active UI language.
   * @param {string} version - browser build version reported by the caller.
   * @returns {Promise<object>} `{status:'ready', ...}` or an unavailable reason.
   */
  const readOfficial = async (locale, version) => {
    if (options.official === 'off') return { status: 'off' }
    const ttl = officialCache.value?.status === 'ready' ? options.officialCacheMs : options.officialRetryMs
    if (officialCache.value !== undefined && now() - officialCache.at < ttl) return officialCache.value
    /** @type {object} */
    let value
    try {
      value = await fetchOfficial(locale, version)
    } catch (error) {
      value = {
        status: error instanceof UsageSourceError && error.code === 'unauthorized' ? 'unauthorized' : 'unavailable',
        detail: String(error?.message ?? error),
      }
    }
    officialCache = { at: now(), value }
    return value
  }

  /**
   * Read today from the platform's hourly per-key series.
   *
   * The Platform only answers a day-aligned range: `start` is local midnight in
   * the zone's whole-hour frame and `end` is one day later. Buckets are hourly,
   * so the elapsed hours up to now are exactly the local day so far.
   * @param {object} session - account session facts.
   * @param {{token: string, source: string}} chosen - resolved token.
   * @param {Record<string, string>} headers - request headers.
   * @returns {Promise<object>} ready result.
   */
  const officialByKey = async (session, chosen, headers) => {
    const window = platformWindow()
    const query = `start=${window.startSec}&end=${window.endSec}&tz=${window.tzSec}`
    const endpoint = `${session.origin}/api/v0/usage/by_api_key`
    const amount = await requestUsageJson(`${endpoint}/amount?${query}`, headers)
    const cost = await requestUsageJson(`${endpoint}/cost?${query}`, headers)
    const series = amount?.data?.biz_data?.series
    if (!Array.isArray(series)) {
      throw new UsageSourceError('protocol', `by-key payload shape (${describeShape(amount)})`)
    }
    const amounts = foldOfficialAmount(amount, window.startSec, window.nowSec)
    const costs = foldOfficialCost(cost, window.startSec, window.nowSec)
    if (amounts === null && costs === null) {
      throw new UsageSourceError('empty', `no buckets in window (series=${series.length})`)
    }
    const totals = amounts?.totals ?? { cacheMiss: 0, cacheHit: 0, output: 0, requests: 0 }
    const models = [...(amounts?.models.values() ?? [])]
    for (const row of models) row.cost = costs?.rows.get(row.model) ?? 0
    return {
      status: 'ready',
      totals: {
        cacheMiss: totals.cacheMiss,
        cacheHit: totals.cacheHit,
        output: totals.output,
        requests: totals.requests,
        tokens: totals.cacheMiss + totals.cacheHit + totals.output,
      },
      cost: costs?.cost ?? 0,
      currency: costs?.currency ?? 'CNY',
      models,
      source: 'by_api_key',
      approximate: false,
      configured: true,
      tokenSource: chosen.source,
    }
  }

  /**
   * Read today from the monthly dashboard payloads the reference monitor uses.
   * Their day buckets are UTC dates, so a Shanghai morning maps to the previous
   * UTC day; the result is flagged approximate.
   * @param {object} session - account session facts.
   * @param {{token: string, source: string}} chosen - resolved token.
   * @param {Record<string, string>} headers - request headers.
   * @returns {Promise<object>} ready result.
   */
  const officialMonthly = async (session, chosen, headers) => {
    const local = new Date(now() + offset)
    const dateKey = dayKey(now())
    const query = `month=${local.getUTCMonth() + 1}&year=${local.getUTCFullYear()}`
    const endpoint = `${session.origin}/api/v0/usage`
    const amount = await requestUsageJson(`${endpoint}/amount?${query}`, headers)
    const cost = await requestUsageJson(`${endpoint}/cost?${query}`, headers)
    const days = amount?.data?.biz_data?.days
    if (!Array.isArray(days)) {
      throw new UsageSourceError('protocol', `monthly payload shape (${describeShape(amount)})`)
    }
    const amounts = foldMonthlyAmount(amount, dateKey)
    const costs = foldMonthlyCost(cost, dateKey)
    if (amounts === null && costs === null) {
      throw new UsageSourceError('empty', `no buckets for ${dateKey} (days=${days.length})`)
    }
    const totals = amounts?.totals ?? { cacheMiss: 0, cacheHit: 0, output: 0, requests: 0 }
    const models = [...(amounts?.models.values() ?? [])]
    for (const row of models) row.cost = costs?.rows.get(row.model) ?? 0
    return {
      status: 'ready',
      totals: {
        cacheMiss: totals.cacheMiss,
        cacheHit: totals.cacheHit,
        output: totals.output,
        requests: totals.requests,
        tokens: totals.cacheMiss + totals.cacheHit + totals.output,
      },
      cost: costs?.cost ?? 0,
      currency: costs?.currency ?? 'CNY',
      models,
      source: 'monthly',
      approximate: true,
      configured: true,
      tokenSource: chosen.source,
    }
  }

  /**
   * Query the Platform web usage endpoints for the current local day, trying
   * the precise per-key window first and the monthly dashboard payloads after.
   * @param {string} locale - active UI language.
   * @param {string} version - browser build version reported by the caller.
   * @returns {Promise<object>} normalized official usage.
   */
  const fetchOfficial = async (locale, version) => {
    const session = await accountSession()
    const chosen = usageToken(session)
    if (chosen.token === '') {
      return { status: 'signed-out', tokenSource: chosen.source, configured: false }
    }
    const headers = usageHeaders(chosen.token, locale, version, session.headers)
    const attempts = officialPreferred === 'monthly'
      ? [() => officialMonthly(session, chosen, headers), () => officialByKey(session, chosen, headers)]
      : [() => officialByKey(session, chosen, headers), () => officialMonthly(session, chosen, headers)]
    const failures = []
    for (const attempt of attempts) {
      try {
        const result = await attempt()
        officialPreferred = result.source
        return result
      } catch (error) {
        failures.push(error)
      }
    }
    const first = failures[0] instanceof UsageSourceError ? failures[0] : failures[0]
    const second = failures[1] instanceof UsageSourceError ? failures[1] : failures[1]
    throw new UsageSourceError(
      first?.code ?? 'unavailable',
      `${first?.message ?? 'failed'} · ${second?.message ?? 'failed'}`,
    )
  }

  /**
   * Assemble the browser snapshot.
   * @param {string} locale - active UI language.
   * @param {string} version - browser build version reported by the caller.
   * @returns {Promise<object>} snapshot payload.
   */
  const snapshot = async (locale, version) => {
    computeOffset()
    ensureDay()
    await sync(false)
    const at = now()
    let official = await readOfficial(locale, version)
    const earlyTokens = earlyTotals.input + earlyTotals.cacheRead + earlyTotals.cacheWrite + earlyTotals.output
    let composition = 'none'
    // The Platform only publishes UTC-day buckets. East of UTC that day starts
    // mid-morning locally, so fold the local pre-boundary slice in to report a
    // whole local day; before the boundary the bucket still holds yesterday, so
    // the local figures stand alone.
    if (official.status === 'before-boundary') {
      composition = 'local-day'
    } else if (official.status === 'ready' && official.source === 'monthly' && offset > 0 && earlyTokens > 0) {
      official = {
        ...official,
        composition: 'official+local-early',
        earlyTokens,
        earlyCost: round(earlyTotals.cost, 6),
        totals: {
          cacheMiss: official.totals.cacheMiss + earlyTotals.input,
          cacheHit: official.totals.cacheHit + earlyTotals.cacheRead,
          output: official.totals.output + earlyTotals.output,
          requests: official.totals.requests,
          tokens: official.totals.tokens + earlyTokens,
        },
        cost: official.cost + earlyTotals.cost,
        models: mergeEarlyModels(official.models, earlyByModel),
      }
      composition = 'official+local-early'
    } else if (official.status === 'ready') {
      composition = 'official'
    }
    const localModels = [...byModel.values()]
      .sort((left, right) => right.cost - left.cost || right.input + right.output - (left.input + left.output))
      .map(row => ({
        model: row.model,
        input: row.input,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        cost: round(row.cost, 6),
      }))
    const officialReady = official.status === 'ready'
    const models = officialReady
      ? official.models.map(row => ({
        model: row.model,
        input: row.cacheMiss,
        cacheRead: row.cacheHit,
        cacheWrite: 0,
        output: row.output,
        cost: round(row.cost, 6),
      }))
      : localModels
    return {
      ok: true,
      day,
      timezone: options.timezone,
      generatedAt: at,
      peak: officialReady ? null : isPeak(at),
      source: officialReady ? 'official' : 'estimate',
      official: {
        status: official.status,
        detail: official.detail ?? null,
        configured: official.configured ?? (options.userToken !== '' || storedToken !== ''),
        tokenSource: official.tokenSource ?? null,
        source: official.source ?? null,
        approximate: official.approximate === true,
        composition,
        boundaryHour: offset > 0 ? offset / 3_600_000 : 0,
        earlyTokens: official.earlyTokens ?? 0,
        earlyCost: official.earlyCost ?? 0,
      },
      totals: officialReady
        ? {
          input: official.totals.cacheMiss,
          cacheRead: official.totals.cacheHit,
          cacheWrite: 0,
          output: official.totals.output,
          tokens: official.totals.tokens,
          cost: round(official.cost, 6),
        }
        : {
          input: totals.input,
          cacheRead: totals.cacheRead,
          cacheWrite: totals.cacheWrite,
          output: totals.output,
          tokens: totals.input + totals.cacheRead + totals.cacheWrite + totals.output,
          cost: round(totals.cost, 6),
        },
      models,
      balance: await readBalance(locale, version),
      currency: officialReady ? official.currency : 'CNY',
      estimated: !officialReady || composition === 'official+local-early',
    }
  }

  // Live usage arrives as committed Session events; every untagged listener sees
  // all Sessions, including subagents.
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (typeof id !== 'string') return
    const entry = sessionState(id)
    if (!entry.scanned || entry.scanning) {
      if (entry.queue.length < MAX_QUEUED_EVENTS) entry.queue.push(event)
      return
    }
    ingest(id, event)
  })

  // A Session created after activation owns no history yet, so its live events
  // are authoritative from the first one.
  ctx.on('session/created', session => {
    const id = session?.id
    if (typeof id !== 'string') return
    const entry = sessionState(id)
    if (entry.scanned) return
    entry.scanned = true
    entry.watermark = Math.max(entry.watermark, (Number(session.inheritedEventCount) || 0) - 1)
  })

  /**
   * One JSON response for the exact routes.
   * @param {object} payload - response body.
   * @param {number} status - HTTP status.
   * @returns {Response} fetch response.
   */
  const respond = (payload, status = 200) => new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async request => {
      try {
        const url = new URL(request.url)
        return respond(await snapshot(url.searchParams.get('locale') ?? 'en', url.searchParams.get('version') ?? ''))
      } catch (error) {
        return respond({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    },
  }), 'sidebar-usage: today snapshot route')

  // Owner-only token entry: validate the pasted Platform session token against
  // the usage endpoint, persist it, and answer with the refreshed snapshot.
  ctx.effect(() => ctx.connection.fetch.register({
    path: TOKEN_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async request => {
      let body
      try {
        body = await request.json()
      } catch {
        return respond({ ok: false, error: 'invalid JSON body' }, 400)
      }
      const token = normalizeToken(body?.token)
      if (token === '' || token.length > MAX_TOKEN_BYTES) {
        return respond({ ok: false, error: 'token must be a non-empty string' }, 400)
      }
      const locale = typeof body?.locale === 'string' ? body.locale : 'zh'
      computeOffset()
      try {
        await probeToken(token, locale)
      } catch (error) {
        return respond({
          ok: false,
          error: error instanceof UsageSourceError ? error.code : 'probe-failed',
          detail: String(error?.message ?? error),
        }, 400)
      }
      const persisted = saveStoredToken(token)
      officialCache = { at: 0, value: undefined }
      const official = await readOfficial(locale, '')
      return respond({ ok: true, persisted, official })
    },
  }), 'sidebar-usage: platform token route')

  // Warm the aggregates so the first browser read does not wait for a full scan.
  computeOffset()
  ensureDay()
  void sync(true).catch(() => {})
}

/**
 * Merge the local pre-boundary rows into the official per-model rows.
 * @param {Array<{model: string, cacheMiss: number, cacheHit: number, output: number, cost: number}>} official - official rows.
 * @param {Map<string, {model: string, input: number, cacheRead: number, cacheWrite: number, output: number, cost: number}>} early - local rows for the pre-boundary slice.
 * @returns {Array<object>} merged rows in official order, then extra local models.
 */
function mergeEarlyModels(official, early) {
  const merged = new Map()
  for (const row of official ?? []) merged.set(row.model, { ...row })
  for (const row of early.values()) {
    const existing = merged.get(row.model)
    if (existing === undefined) {
      merged.set(row.model, {
        model: row.model,
        cacheMiss: row.input,
        cacheHit: row.cacheRead,
        output: row.output,
        cost: row.cost,
      })
    } else {
      existing.cacheMiss += row.input
      existing.cacheHit += row.cacheRead
      existing.output += row.output
      existing.cost += row.cost
    }
  }
  return [...merged.values()]
}

/**
 * Empty token bucket record.
 * @returns {{input: number, cacheRead: number, cacheWrite: number, output: number, cost: number}} buckets.
 */
function emptyUsage() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }
}

/**
 * Round one number to a fixed number of decimals.
 * @param {number} value - raw value.
 * @param {number} digits - decimal places.
 * @returns {number} rounded value.
 */
function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Convert one Platform scalar envelope value into a usable number.
 * @param {unknown} value - string, number, or `{value}` wrapper.
 * @returns {number} finite value or 0.
 */
function scalar(value) {
  const raw = value !== null && typeof value === 'object' && 'value' in value ? value.value : value
  const parsed = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Fold the monthly dashboard amount payload for one UTC date.
 * @param {object} payload - `/api/v0/usage/amount` response.
 * @param {string} dateKey - `YYYY-MM-DD` bucket to read.
 * @returns {{totals: {cacheMiss: number, cacheHit: number, output: number, requests: number}, models: Map<string, object>}|null} folded usage.
 */
function foldMonthlyAmount(payload, dateKey) {
  const days = payload?.data?.biz_data?.days
  if (!Array.isArray(days)) return null
  const totals = { cacheMiss: 0, cacheHit: 0, output: 0, requests: 0 }
  const models = new Map()
  let matched = false
  for (const day of days) {
    if (day === null || typeof day !== 'object' || day.date !== dateKey) continue
    matched = true
    for (const entry of day.data ?? []) {
      const model = typeof entry?.model === 'string' && entry.model !== '' ? entry.model : 'unknown'
      let row = models.get(model)
      if (row === undefined) {
        row = { model, cacheMiss: 0, cacheHit: 0, output: 0, requests: 0, cost: 0 }
        models.set(model, row)
      }
      for (const item of entry?.usage ?? []) {
        const type = String(item?.type ?? '').toUpperCase()
        const amount = scalar(item?.amount)
        switch (type) {
          case 'PROMPT_CACHE_MISS_TOKEN':
            totals.cacheMiss += amount
            row.cacheMiss += amount
            break
          case 'PROMPT_CACHE_HIT_TOKEN':
            totals.cacheHit += amount
            row.cacheHit += amount
            break
          case 'RESPONSE_TOKEN':
            totals.output += amount
            row.output += amount
            break
          case 'REQUEST':
            totals.requests += amount
            row.requests += amount
            break
          default:
            break
        }
      }
    }
  }
  return matched ? { totals, models } : null
}

/**
 * Fold the monthly dashboard cost payload for one UTC date.
 * @param {object} payload - `/api/v0/usage/cost` response.
 * @param {string} dateKey - `YYYY-MM-DD` bucket to read.
 * @returns {{cost: number, currency: string, rows: Map<string, number>}|null} folded cost.
 */
function foldMonthlyCost(payload, dateKey) {
  const blocks = payload?.data?.biz_data
  const list = Array.isArray(blocks) ? blocks : []
  const chosen = list.find(block => block?.currency === 'CNY') ?? list[0]
  if (chosen === null || chosen === undefined) return null
  let cost = 0
  const rows = new Map()
  let matched = false
  for (const day of chosen.days ?? []) {
    if (day === null || typeof day !== 'object' || day.date !== dateKey) continue
    matched = true
    for (const entry of day.data ?? []) {
      const model = typeof entry?.model === 'string' && entry.model !== '' ? entry.model : 'unknown'
      for (const item of entry?.usage ?? []) {
        if (String(item?.type ?? '').toUpperCase() === 'REQUEST') continue
        const amount = scalar(item?.amount)
        cost += amount
        rows.set(model, (rows.get(model) ?? 0) + amount)
      }
    }
  }
  if (!matched) return null
  return {
    cost,
    currency: typeof chosen.currency === 'string' && chosen.currency !== '' ? chosen.currency : 'CNY',
    rows,
  }
}

/**
 * Read the Platform error codes of one usage envelope.
 * @param {unknown} payload - parsed response body.
 * @returns {{code: number, bizCode: number}} envelope codes, 0 when absent.
 */
function envelopeCodes(payload) {
  const code = Number(payload?.code)
  const bizCode = Number(payload?.data?.biz_code)
  return {
    code: Number.isFinite(code) ? code : 0,
    bizCode: Number.isFinite(bizCode) ? bizCode : 0,
  }
}

/**
 * Accept the shapes a user copies out of the Platform console: the bare token,
 * the quoted string, or the whole `localStorage` JSON envelope.
 * @param {unknown} raw - pasted value.
 * @returns {string} bare token, or an empty string when nothing usable remains.
 */
function normalizeToken(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      text = text.slice(1, -1).trim()
    }
  }
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.value === 'string') text = parsed.value.trim()
      else if (typeof parsed?.userToken === 'string') text = parsed.userToken.trim()
      else if (typeof parsed?.token === 'string') text = parsed.token.trim()
    } catch {
      // Not JSON after all; keep the pasted text.
    }
  }
  return text
}

/**
 * Describe one Platform payload without carrying tokens or bodies into the UI.
 * @param {unknown} payload - parsed response body.
 * @returns {string} short shape description for diagnostics.
 */
function describeShape(payload) {
  if (payload === null || typeof payload !== 'object') return `type=${typeof payload}`
  const keys = Object.keys(payload).slice(0, 4).join(',') || '-'
  const code = Number.isFinite(Number(payload.code)) ? Number(payload.code) : '?'
  const data = payload.data
  const dataKeys = data !== null && typeof data === 'object' ? Object.keys(data).slice(0, 4).join(',') : ''
  return `code=${code}, keys=${keys}${dataKeys ? `, data=${dataKeys}` : ''}`
}

/**
 * Fetch and validate one Platform usage endpoint.
 * @param {string} url - absolute endpoint URL.
 * @param {Record<string, string>} headers - request headers including the bearer token.
 * @returns {Promise<object>} parsed JSON payload.
 */
async function requestUsageJson(url, headers) {
  let response
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(OFFICIAL_TIMEOUT_MS) })
  } catch (error) {
    throw new UsageSourceError('network', `network: ${String(error?.message ?? error)}`)
  }
  if (response.status === 401 || response.status === 403) {
    throw new UsageSourceError('unauthorized', `HTTP ${response.status}`)
  }
  if (!response.ok) throw new UsageSourceError(`http-${response.status}`, `HTTP ${response.status}`)
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new UsageSourceError('protocol', 'response is not JSON')
  }
  const { code, bizCode } = envelopeCodes(payload)
  for (const value of [code, bizCode]) {
    if (value === 40002 || value === 40003) throw new UsageSourceError('unauthorized', `envelope ${value}`)
    if (value !== 0) throw new UsageSourceError(`envelope-${value}`, `envelope ${value}`)
  }
  return payload
}

/**
 * Fold the by-key amount series into the requested window.
 * @param {object} payload - `/api/v0/usage/by_api_key/amount` response.
 * @param {number} startSec - inclusive window start in unix seconds.
 * @param {number} endSec - exclusive window end in unix seconds.
 * @returns {{totals: {cacheMiss: number, cacheHit: number, output: number, requests: number}, models: Map<string, object>}|null} folded usage.
 */
function foldOfficialAmount(payload, startSec, endSec) {
  const series = payload?.data?.biz_data?.series
  if (!Array.isArray(series)) return null
  const totals = { cacheMiss: 0, cacheHit: 0, output: 0, requests: 0 }
  const models = new Map()
  let matched = false
  for (const entry of series) {
    if (entry === null || typeof entry !== 'object') continue
    const model = typeof entry.model === 'string' && entry.model !== '' ? entry.model : 'unknown'
    for (const bucket of entry.buckets ?? []) {
      const time = Number(bucket?.time)
      if (!Number.isFinite(time) || time < startSec || time >= endSec) continue
      matched = true
      let row = models.get(model)
      if (row === undefined) {
        row = { model, cacheMiss: 0, cacheHit: 0, output: 0, requests: 0, cost: 0 }
        models.set(model, row)
      }
      for (const [type, value] of Object.entries(bucket?.usage ?? {})) {
        const amount = scalar(value)
        switch (String(type).toUpperCase()) {
          case 'PROMPT_CACHE_MISS_TOKEN':
            totals.cacheMiss += amount
            row.cacheMiss += amount
            break
          case 'PROMPT_CACHE_HIT_TOKEN':
            totals.cacheHit += amount
            row.cacheHit += amount
            break
          case 'RESPONSE_TOKEN':
            totals.output += amount
            row.output += amount
            break
          case 'REQUEST':
            totals.requests += amount
            row.requests += amount
            break
          default:
            break
        }
      }
    }
  }
  return matched ? { totals, models } : null
}

/**
 * Fold the by-key cost series into the requested window, preferring the
 * currency block that actually carries spend.
 * @param {object} payload - `/api/v0/usage/by_api_key/cost` response.
 * @param {number} startSec - inclusive window start in unix seconds.
 * @param {number} endSec - exclusive window end in unix seconds.
 * @returns {{cost: number, currency: string, rows: Map<string, number>}|null} folded cost.
 */
function foldOfficialCost(payload, startSec, endSec) {
  const biz = payload?.data?.biz_data
  // The monthly surfaces answer an array of currency blocks; the hourly per-key
  // surface nests the same blocks under `data`.
  const blocks = Array.isArray(biz) ? biz : (Array.isArray(biz?.data) ? biz.data : null)
  if (blocks === null) return null
  const windowSpend = block => {
    let spend = 0
    for (const entry of block?.series ?? []) {
      for (const bucket of entry?.buckets ?? []) {
        const time = Number(bucket?.time)
        if (Number.isFinite(time) && time >= startSec && time < endSec) spend += scalar(bucket?.cost)
      }
    }
    return spend
  }
  let chosen = null
  let chosenSpend = -1
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const spend = windowSpend(block)
    if (spend > 0 && (block.currency === 'CNY' || chosen === null || chosenSpend <= 0)) {
      chosen = block
      chosenSpend = spend
      if (block.currency === 'CNY') break
    } else if (chosen === null) {
      chosen = block
      chosenSpend = spend
    }
  }
  if (chosen === null) return null
  const rows = new Map()
  let total = 0
  for (const entry of chosen.series ?? []) {
    const model = typeof entry?.model === 'string' && entry.model !== '' ? entry.model : 'unknown'
    for (const bucket of entry?.buckets ?? []) {
      const time = Number(bucket?.time)
      if (!Number.isFinite(time) || time < startSec || time >= endSec) continue
      const amount = scalar(bucket?.cost)
      total += amount
      rows.set(model, (rows.get(model) ?? 0) + amount)
    }
  }
  return {
    cost: total,
    currency: typeof chosen.currency === 'string' && chosen.currency !== '' ? chosen.currency : 'CNY',
    rows,
  }
}
