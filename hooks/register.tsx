import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionUsage } from 'claude-code'

import type { LimitSample, SessionRecord, Snapshot } from '../types'

const PANE = 'usage-stats'
const TITLE = 'Usage'
// Change the tag when Snapshot's fields change: it declines older stored values.
const snapshot = atom({ plugin: 'usage-stats', key: 'snapshot' } as const, null, {
  shape: 'snapshot-1',
})
// Every session's record, newest first, mirrored from $.store for drawing.
const history = atom({ plugin: 'usage-stats', key: 'history' } as const, [], {
  shape: 'history-1',
})

const KEY_PREFIX = 'session:'
const KEEP_MS = 90 * 24 * 60 * 60_000 // records older than 90 days are pruned
const MAX_SESSIONS = 300
const MAX_SAMPLES = 48 // per session
const RELOAD_OTHERS_MS = 5 * 60_000
const DAY_MS = 24 * 60 * 60_000
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Module variables start over at a hot reload; they only cache what $.store holds.
let sessionId: string | undefined
let mine: SessionRecord | undefined
let lastWritten = ''
let othersLoadedAt = 0

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  spend_limit: 'Spend limit',
}

function fromUsage(u: SessionUsage, prev: Snapshot | null, now: number): Snapshot {
  return {
    startedAt: u.startedAt,
    contextTokens: u.context.tokens,
    contextWindow: u.context.window,
    contextPercent: u.context.percent,
    limits: u.rateLimits.map(l => ({
      kind: l.kind,
      percentUsed: l.percentUsed,
      resetsAt: l.resetsAt,
    })),
    costUsd: u.cost?.usd,
    hasUnknownPrice: u.cost?.hasUnknownPrice === true,
    cacheWarm: u.promptCache?.isWarm === true,
    turns: prev?.turns ?? 0,
    toolCalls: prev?.toolCalls ?? 0,
    measuredAt: now,
  }
}

function fmtTokens(n?: number): string {
  if (n === undefined) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

function fmtDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000))
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  if (h < 48) return `${h}h ${mins % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

function fmtReset(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return undefined
  return at <= now ? 'Resets now' : `Resets in ${fmtDuration(at - now)}`
}

function levelColor(pct: number): string {
  if (pct >= 90) return 'error'
  if (pct >= 70) return 'warning'
  return 'success'
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`
}

function fmtWhen(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`
}

type Summary = { cost: number; sessions: number; peakFiveHour?: number; peakSevenDay?: number }

/** Totals over the sessions seen since `from`, peaks over the samples taken since then. */
function summarize(records: SessionRecord[], from: number, to = Infinity): Summary {
  const out: Summary = { cost: 0, sessions: 0 }
  for (const r of records) {
    if (r.lastSeenAt >= from && r.lastSeenAt < to) {
      // A session's cost counts on the day it was last seen.
      out.cost += r.costUsd ?? 0
      out.sessions += 1
    }
    for (const sample of r.samples) {
      if (sample.t < from || sample.t >= to) continue
      out.peakFiveHour = maxOf(out.peakFiveHour, sample.fiveHour)
      out.peakSevenDay = maxOf(out.peakSevenDay, sample.sevenDay)
    }
  }
  return out
}

/** The last seven calendar days, oldest first. */
function byDay(records: SessionRecord[], now: number): (Summary & { label: string })[] {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const out: (Summary & { label: string })[] = []
  for (let i = 6; i >= 0; i--) {
    const start = new Date(today)
    start.setDate(today.getDate() - i)
    const end = new Date(start)
    end.setDate(start.getDate() + 1)
    const label = i === 0 ? 'Today' : `${WEEKDAYS[start.getDay()]} ${start.getDate()}`
    out.push({ label, ...summarize(records, start.getTime(), end.getTime()) })
  }
  return out
}

type Point = { t: number; v: number }

// The pane gives its width in cells of the app's code font; this is about one
// cell's width in CSS pixels, enough to size the chart to the pane.
const CELL_PX = 7.8
// Kept free at the right, so a slightly high estimate never overflows the pane.
const SPARE_PX = 8

type ChartSize = { width: number; height: number }

/**
 * The chart's size in CSS pixels for a pane `columns` cells wide. Both are
 * handed to the Svg element: in its interactive frame (for hover tooltips) a
 * height left out falls back to the frame's default of 150px, which squeezed
 * a wide chart down to fit.
 */
function chartSize(columns: number): ChartSize {
  const width = Math.round(Math.min(900, Math.max(300, columns * CELL_PX - SPARE_PX)))
  const height = Math.round(Math.min(240, Math.max(150, width * 0.36)))
  return { width, height }
}

/** One line of the limits chart. */
type Series = { name: string; cls: 'weekly' | 'five'; unit: string; points: Point[] }

const GAP_MS = 12 * 60 * 60_000 // no reading for this long breaks the line

/** One limit's readings since `from`, oldest first, with the live one at `now`. */
function limitPoints(
  records: SessionRecord[],
  s: Snapshot,
  from: number,
  field: 'sevenDay' | 'fiveHour',
  kind: 'seven_day' | 'five_hour',
): Point[] {
  const points: Point[] = []
  for (const r of records) {
    for (const sample of r.samples) {
      const v = sample[field]
      if (sample.t >= from && v !== undefined) points.push({ t: sample.t, v })
    }
  }
  const live = limitOf(s, kind)
  // This session's latest saved sample is often the live reading itself.
  if (live !== undefined && !points.some(p => p.t === s.measuredAt)) {
    points.push({ t: s.measuredAt, v: live })
  }
  points.sort((a, b) => a.t - b.t)
  return points
}

/** Splits the readings where nothing was recorded for longer than GAP_MS. */
function runs(points: Point[]): Point[][] {
  const out: Point[][] = []
  for (const p of points) {
    const run = out[out.length - 1]
    const last = run?.[run.length - 1]
    if (run && last && p.t - last.t <= GAP_MS) run.push(p)
    else out.push([p])
  }
  return out
}

function fmtWhenShort(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}, ${hh}:${mm}`
}

/** Moves the end labels apart so none sits closer than `gap` to the next. */
function spreadLabels(ys: number[], gap: number, lo: number, hi: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  for (let k = 1; k < order.length; k++) {
    const prev = order[k - 1]
    const cur = order[k]
    if (prev && cur && cur.y - prev.y < gap) cur.y = prev.y + gap
  }
  // Pushed past the bottom: shift the whole stack back up.
  const lastLabel = order[order.length - 1]
  const over = lastLabel ? lastLabel.y - hi : 0
  if (over > 0) for (const o of order) o.y = Math.max(lo, o.y - over)
  const out = [...ys]
  for (const o of order) out[o.i] = o.y
  return out
}

/**
 * Step lines of the plan limits over the last seven days, with a legend, as
 * SVG markup. The pane draws it as an image, so the colors switch with the
 * color scheme inside the markup rather than through the app's theme.
 * Colors: the validated categorical slots 1 (blue) and 2 (orange).
 *
 * Laid out at `size`, the size it is drawn at, so its text stays 11px.
 */
function limitsChartSvg(series: Series[], now: number, size: ChartSize): string {
  const W = size.width
  const H = size.height
  const left = 30
  const right = 34 // room for the end labels
  const top = 24 // room for the legend
  const bottom = 20
  const pw = W - left - right
  const ph = H - top - bottom
  const from = now - 7 * DAY_MS
  const x = (t: number) => left + ((t - from) / (now - from)) * pw
  const y = (v: number) => top + (1 - Math.min(100, Math.max(0, v)) / 100) * ph
  const r1 = (n: number) => Math.round(n * 10) / 10
  const shown = series.filter(s => s.points.length > 0)

  // The legend, one entry a series, in the order the series come.
  let lx = left
  const legend = shown
    .map(s => {
      const entry =
        `<line class="line ${s.cls}" x1="${lx}" x2="${lx + 14}" y1="9" y2="9"/>` +
        `<text class="ink2" x="${lx + 19}" y="12.5">${s.name}</text>`
      lx += 19 + s.name.length * 6 + 16
      return entry
    })
    .join('')

  const grid = [0, 50, 100]
    .map(
      v =>
        `<line class="${v === 0 ? 'base' : 'grid'}" x1="${left}" x2="${left + pw}" y1="${r1(y(v))}" y2="${r1(y(v))}"/>` +
        `<text class="ink2" x="${left - 4}" y="${r1(y(v)) + 3}" text-anchor="end">${v}%</text>`,
    )
    .join('')

  // A hairline at each midnight, and each day's name at its noon.
  const ticks: string[] = []
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  for (let i = 0; i < 8; i++) {
    const midnight = day.getTime() - i * DAY_MS
    if (midnight > from) {
      ticks.push(
        `<line class="grid" x1="${r1(x(midnight))}" x2="${r1(x(midnight))}" y1="${r1(y(0))}" y2="${r1(y(0)) + 4}"/>`,
      )
    }
    const noon = midnight + DAY_MS / 2
    if (noon > from + 2 * 60 * 60_000 && noon < now - 2 * 60 * 60_000) {
      ticks.push(
        `<text class="ink2" x="${r1(x(noon))}" y="${H - 6}" text-anchor="middle">${WEEKDAYS[new Date(midnight).getDay()]}</text>`,
      )
    }
  }

  // Step-after: a reading holds until the next one, since one is saved only when a limit moves.
  // A reading with no neighbor within GAP_MS has no line, so it gets a dot.
  // Later series draw on top, each line over a surface-colored halo where they cross.
  const lines = [...shown]
    .reverse()
    .map(s =>
      runs(s.points)
        .map(run => {
          const only = run[0]
          if (run.length === 1 && only) {
            return `<circle class="dot ${s.cls}" cx="${r1(x(only.t))}" cy="${r1(y(only.v))}" r="4"/>`
          }
          let d = ''
          run.forEach((p, i) => {
            d += i === 0 ? `M${r1(x(p.t))},${r1(y(p.v))}` : `H${r1(x(p.t))}V${r1(y(p.v))}`
          })
          return `<path class="halo" d="${d}"/><path class="line ${s.cls}" d="${d}"/>`
        })
        .join(''),
    )
    .join('')

  // Each series' latest reading: a dot on the line and its value beside it.
  const lasts = shown.map(s => s.points[s.points.length - 1])
  const labelYs = spreadLabels(
    lasts.map(p => (p ? y(p.v) + 4 : 0)),
    11,
    top,
    top + ph + 4,
  )
  const ends = shown
    .map((s, i) => {
      const p = lasts[i]
      if (!p) return ''
      return (
        `<circle class="dot ${s.cls}" cx="${r1(x(p.t))}" cy="${r1(y(p.v))}" r="4"/>` +
        `<text class="ink1" x="${r1(x(p.t)) + 7}" y="${r1(labelYs[i] ?? 0)}">${p.v}%</text>`
      )
    })
    .join('')

  const hits = shown
    .flatMap(s =>
      s.points.map(
        p =>
          `<circle class="hit" cx="${r1(x(p.t))}" cy="${r1(y(p.v))}" r="7"><title>${fmtWhenShort(p.t)}: ${p.v}% of ${s.unit}</title></circle>`,
      ),
    )
    .join('')

  const style =
    'text{font:11px system-ui,-apple-system,"Segoe UI",sans-serif}' +
    '.ink1{fill:#191919;font-weight:600}.ink2{fill:#666666}' +
    '.grid{stroke:#e7e7e7;stroke-width:1}.base{stroke:#c2c2c2;stroke-width:1}' +
    '.line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}' +
    '.halo{fill:none;stroke:#ffffff;stroke-width:6;stroke-linejoin:round}' +
    '.line.weekly{stroke:#257de0}.line.five{stroke:#f47230}' +
    '.dot{stroke:#ffffff;stroke-width:2}.dot.weekly{fill:#257de0}.dot.five{fill:#f47230}' +
    '.hit{fill:transparent}' +
    '@media (prefers-color-scheme: dark){' +
    '.ink1{fill:#efefef}.ink2{fill:#9c9c9c}.grid{stroke:#303030}.base{stroke:#474747}' +
    '.halo{stroke:#191919}.dot{stroke:#191919}' +
    '.line.weekly{stroke:#338ced}.line.five{stroke:#e76624}' +
    '.dot.weekly{fill:#338ced}.dot.five{fill:#e76624}}'

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">` +
    `<style>${style}</style>${legend}${grid}${ticks.join('')}${lines}${ends}${hits}</svg>`
  )
}

const SPARK = '▁▂▃▄▅▆▇█'

/** The terminal's stand-in: one character per six hours, blank where nothing was recorded. */
function limitSparkline(points: Point[], now: number): string {
  const slots = 28
  const from = now - 7 * DAY_MS
  const size = (now - from) / slots
  const peaks: (number | undefined)[] = Array.from({ length: slots }, () => undefined)
  for (const p of points) {
    const i = Math.min(slots - 1, Math.max(0, Math.floor((p.t - from) / size)))
    peaks[i] = maxOf(peaks[i], p.v)
  }
  return peaks
    .map(v => (v === undefined ? ' ' : SPARK[Math.min(7, Math.floor((Math.min(100, v) / 100) * 7.999))]))
    .join('')
}

function isRecord(v: unknown): v is SessionRecord {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Partial<SessionRecord>
  return typeof r.id === 'string' && typeof r.lastSeenAt === 'number' && Array.isArray(r.samples)
}

function limitOf(s: Snapshot, kind: string): number | undefined {
  return s.limits.find(l => l.kind === kind)?.percentUsed
}

function maxOf(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

/** Folds the latest snapshot into this session's record. */
function nextRecord(id: string, prev: SessionRecord | undefined, s: Snapshot): SessionRecord {
  const fiveHour = limitOf(s, 'five_hour')
  const sevenDay = limitOf(s, 'seven_day')
  let samples = prev?.samples ?? []
  const last = samples[samples.length - 1]
  const hasReading = fiveHour !== undefined || sevenDay !== undefined
  // A sample only when a limit moved by a whole point, so idle minutes add nothing.
  const moved =
    !last ||
    Math.abs((last.fiveHour ?? -1) - (fiveHour ?? -1)) >= 1 ||
    Math.abs((last.sevenDay ?? -1) - (sevenDay ?? -1)) >= 1
  if (hasReading && moved) {
    const sample: LimitSample = { t: s.measuredAt, fiveHour, sevenDay }
    samples = [...samples, sample].slice(-MAX_SAMPLES)
  }
  return {
    id,
    startedAt: prev?.startedAt ?? s.startedAt,
    lastSeenAt: s.measuredAt,
    costUsd: s.costUsd ?? prev?.costUsd,
    prompts: Math.max(prev?.prompts ?? 0, s.turns),
    toolCalls: Math.max(prev?.toolCalls ?? 0, s.toolCalls),
    peakFiveHour: maxOf(prev?.peakFiveHour, fiveHour),
    peakSevenDay: maxOf(prev?.peakSevenDay, sevenDay),
    samples,
  }
}

/** Reads every session's record from $.store, pruning the old ones. */
async function loadAll($: EngineInterface, now: number): Promise<SessionRecord[]> {
  const keys = (await $.store.keys()).filter(k => k.startsWith(KEY_PREFIX))
  const records: SessionRecord[] = []
  for (const key of keys) {
    const value = await $.store.get(key)
    if (!isRecord(value) || now - value.lastSeenAt > KEEP_MS) {
      await $.store.delete(key)
      continue
    }
    records.push(value)
  }
  records.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  for (const old of records.slice(MAX_SESSIONS)) await $.store.delete(KEY_PREFIX + old.id)
  return records.slice(0, MAX_SESSIONS)
}

const ALERT_AT = 80 // percent of a limit that raises a toast
const ALERT_PREFIX = 'alerted:'
const ALERT_KINDS: Record<string, string> = { five_hour: '5-hour', seven_day: 'Weekly' }

/**
 * Raises a toast once per limit window when the 5-hour or weekly limit is at
 * ALERT_AT or past it. The window is told apart by when it resets, so a new
 * window can alert again. The claim is a conditional write to $.store that
 * every session shares, so two sessions open at once raise one toast between them.
 */
async function alertLimits($: EngineInterface, s: Snapshot, id: string) {
  for (const l of s.limits) {
    const name = ALERT_KINDS[l.kind]
    if (!name || l.percentUsed < ALERT_AT) continue
    // Rounded to 10 minutes, so a reset time reported a few seconds apart is the same window.
    const resetAt = l.resetsAt ? Date.parse(l.resetsAt) : NaN
    const window = Number.isNaN(resetAt)
      ? `session:${id}` // no reset time: once per session
      : String(Math.round(resetAt / 600_000))
    const key = ALERT_PREFIX + l.kind
    const held = await $.store.get(key, { isVersioned: true })
    if (held.value === window) continue
    const { isSet } = await $.store.set(key, window, { ifVersion: held.version })
    if (!isSet) continue // another session claimed it first
    const reset = fmtReset(l.resetsAt, s.measuredAt)
    $.ui.toast(
      `${name} limit is at ${l.percentUsed}%${reset ? ` · ${reset.toLowerCase()}` : ''}`,
      { timeoutMs: 10_000 },
    )
  }
}

async function refresh($: EngineInterface) {
  const u = await $.session.usage()
  const now = await $.clock.now()
  await update($, snapshot, prev => fromUsage(u, prev, now))
  const s = await read($, snapshot)
  if (!s) return

  sessionId ??= await $.session.id()
  await alertLimits($, s, sessionId)
  const key = KEY_PREFIX + sessionId
  if (!mine) {
    // After a reload or a resume, carry on from what this session stored before.
    const stored = await $.store.get(key)
    mine = isRecord(stored) ? stored : undefined
  }
  mine = nextRecord(sessionId, mine, s)

  // Save when something other than the time moved, or every five minutes.
  const { lastSeenAt: _t, ...meaningful } = mine
  const fingerprint = JSON.stringify(meaningful)
  const isStale = now - (othersLoadedAt || 0) >= RELOAD_OTHERS_MS
  if (fingerprint !== lastWritten || isStale) {
    await $.store.set(key, mine)
    lastWritten = fingerprint
  }

  const current = mine
  if (isStale) {
    othersLoadedAt = now
    const all = await loadAll($, now)
    await update($, history, () => [current, ...all.filter(r => r.id !== current.id)])
  } else {
    await update($, history, list => [current, ...list.filter(r => r.id !== current.id)])
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'usage-sidebar',
      description: 'Open the usage statistics sidebar',
    })
    void $.ui.open({ id: PANE, title: TITLE })
    const ran = await next(e)
    await refresh($)
    // Keep "Resets in" and the session clock current between turns.
    $.clock.every(60_000, () => void refresh($))
    return ran
  })

  on('command.run', { command: 'usage-sidebar' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    await refresh($)
    return { text: 'Usage sidebar opened.' }
  })

  on('session.measure', async ($, e, next) => {
    await refresh($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await update($, snapshot, s => (s ? { ...s, turns: s.turns + 1 } : s))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    await update($, snapshot, s => (s ? { ...s, toolCalls: s.toolCalls + 1 } : s))
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, snapshot)
    const isTerminal = e.surface === 'terminal'
    const trackColor = isTerminal ? 'userMessageBackground' : 'promptBorder'
    const barHeight = isTerminal ? 1 : 0.3

    if (!s) return <Text dimColor>Waiting for the first measurement…</Text>

    const records = await read($, history)
    const week = summarize(records, s.measuredAt - 7 * DAY_MS)
    const month = summarize(records, s.measuredAt - 30 * DAY_MS)
    const days = byDay(records, s.measuredAt)
    const maxDayCost = Math.max(0, ...days.map(d => d.cost))
    const chartFrom = s.measuredAt - 7 * DAY_MS
    const limitSeries: Series[] = [
      {
        name: 'Weekly',
        cls: 'weekly',
        unit: 'weekly limit',
        points: limitPoints(records, s, chartFrom, 'sevenDay', 'seven_day'),
      },
      {
        name: '5-hour',
        cls: 'five',
        unit: '5-hour limit',
        points: limitPoints(records, s, chartFrom, 'fiveHour', 'five_hour'),
      },
    ]
    const hasLimitReadings = limitSeries.some(l => l.points.length > 0)
    const chart = chartSize(e.props.bodyColumns ?? e.viewport?.columns ?? 40)
    const elements = $.ui.resolve(e)
    // The terminal draws no Svg, so it gets the text sparkline.
    const Svg = !isTerminal && 'Svg' in elements ? elements.Svg : undefined
    const limitsAlt =
      'Plan limits over the last 7 days. ' +
      limitSeries
        .filter(l => l.points.length > 0)
        .map(
          l =>
            `${l.name} limit: ${l.points.length} readings, highest ` +
            `${Math.max(...l.points.map(p => p.v))}%, now ${l.points[l.points.length - 1]?.v ?? 0}%.`,
        )
        .join(' ')

    const bar = (pct: number) => (
      <Box width="100%" height={barHeight} backgroundColor={trackColor}>
        <Box
          width={`${Math.min(100, Math.max(0, Math.round(pct)))}%`}
          height={barHeight}
          backgroundColor={levelColor(pct)}
        />
      </Box>
    )

    const meter = (label: string, pct: number | undefined, detail?: string) => (
      <Box flexDirection="column" gap={0.5}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>{label}</Text>
          <Text>{pct === undefined ? '—' : `${pct}%`}</Text>
        </Box>
        {bar(pct ?? 0)}
        {detail !== undefined && <Text dimColor>{detail}</Text>}
      </Box>
    )

    const stat = (label: string, value: string) => (
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>{label}</Text>
        <Text>{value}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1.5}>
        <Box flexDirection="column" gap={1}>
          <Text bold color="claude">Plan limits</Text>
          {s.limits.length === 0 ? (
            <Text dimColor>
              No limit reading yet. It shows after the next reply (subscription plans only).
            </Text>
          ) : (
            s.limits.map(l =>
              meter(LIMIT_NAMES[l.kind] ?? l.kind, l.percentUsed, fmtReset(l.resetsAt, s.measuredAt)),
            )
          )}
        </Box>

        <Box flexDirection="column" gap={1}>
          <Text bold color="claude">Context window</Text>
          {meter(
            'Used',
            s.contextPercent,
            `${fmtTokens(s.contextTokens)} of ${fmtTokens(s.contextWindow)} tokens`,
          )}
        </Box>

        <Box flexDirection="column" gap={0.5}>
          <Text bold color="claude">This session</Text>
          {stat('Running for', fmtDuration(s.measuredAt - s.startedAt))}
          {stat('Prompts sent', String(s.turns))}
          {stat('Tool calls', String(s.toolCalls))}
          {stat('Prompt cache', s.cacheWarm ? 'Warm' : 'Cold')}
          {s.costUsd !== undefined &&
            stat('Est. API cost', `$${s.costUsd.toFixed(2)}${s.hasUnknownPrice ? '*' : ''}`)}
          {s.costUsd !== undefined && (
            <Text dimColor>
              Cost is a local estimate at list prices, not your bill. On a subscription, usage
              inside your plan isn't charged.
            </Text>
          )}
        </Box>

        <Box flexDirection="column" gap={0.75}>
          <Text bold color="claude">History</Text>
          <Box flexDirection="column" gap={0.5}>
            <Text bold>Plan limits, 7 days</Text>
            {!hasLimitReadings ? (
              <Text dimColor>No limit readings in the last 7 days yet.</Text>
            ) : Svg ? (
              <Svg
                source={limitsChartSvg(limitSeries, s.measuredAt, chart)}
                alt={limitsAlt}
                width={chart.width}
                height={chart.height}
                isInteractive
              />
            ) : (
              <Box flexDirection="column">
                <Box mono flexDirection="column">
                  {limitSeries
                    .filter(l => l.points.length > 0)
                    .map(l => (
                      <Text>
                        <Text dimColor>{l.cls === 'weekly' ? 'Weekly ' : '5-hour '}</Text>
                        <Text color={l.cls === 'weekly' ? 'suggestion' : 'claude'}>
                          {`│${limitSparkline(l.points, s.measuredAt)}│`}
                        </Text>
                      </Text>
                    ))}
                </Box>
                <Text dimColor>7 days ago → now · one bar per 6 h · blank = no session</Text>
              </Box>
            )}
          </Box>
          {records.length <= 1 ? (
            <Text dimColor>
              History starts now. Each session saves its limits and cost here, so this fills in as
              you use Claude.
            </Text>
          ) : (
            <Box flexDirection="column" gap={0.5}>
              {stat('Est. cost, last 7 days', fmtUsd(week.cost))}
              {stat('Est. cost, last 30 days', fmtUsd(month.cost))}
              {stat('Sessions, last 7 days', String(week.sessions))}
              {week.peakSevenDay !== undefined &&
                stat('Highest weekly limit, 7 days', `${week.peakSevenDay}%`)}
              {week.peakFiveHour !== undefined &&
                stat('Highest 5-hour limit, 7 days', `${week.peakFiveHour}%`)}
            </Box>
          )}
        </Box>

        {records.length > 1 && (
          <Box flexDirection="column" gap={0.5}>
            <Box flexDirection="row" justifyContent="space-between">
              <Text bold>By day</Text>
              <Text dimColor>est. cost · top weekly %</Text>
            </Box>
            {days.map(d => (
              <Box flexDirection="row" gap={1} alignItems="center">
                <Box width={isTerminal ? 10 : '24%'}>
                  <Text dimColor={d.sessions === 0}>{d.label}</Text>
                </Box>
                <Box flexGrow={1} height={barHeight} backgroundColor={trackColor}>
                  <Box
                    width={`${maxDayCost > 0 ? Math.round((d.cost / maxDayCost) * 100) : 0}%`}
                    height={barHeight}
                    backgroundColor="claude"
                  />
                </Box>
                <Text dimColor={d.sessions === 0}>
                  {d.sessions === 0
                    ? '—'
                    : `${fmtUsd(d.cost)}${d.peakSevenDay === undefined ? '' : ` · ${d.peakSevenDay}%`}`}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        {records.length > 1 && (
          <Box flexDirection="column" gap={0.5}>
            <Text bold>Recent sessions</Text>
            {records.slice(0, 6).map(r => (
              <Box flexDirection="row" justifyContent="space-between">
                <Text dimColor={r.id !== records[0]?.id}>
                  {r.id === records[0]?.id ? 'This session' : fmtWhen(r.startedAt)} ·{' '}
                  {fmtDuration(r.lastSeenAt - r.startedAt)}
                </Text>
                <Text>
                  {fmtUsd(r.costUsd ?? 0)}
                  {r.peakFiveHour === undefined ? '' : ` · 5h ${r.peakFiveHour}%`}
                </Text>
              </Box>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
