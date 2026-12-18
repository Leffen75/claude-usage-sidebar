import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 18, 15, 0)
const HOUR = 60 * 60_000

const PANE = {
  plugin: 'usage-stats',
  component: 'Pane',
  requestId: 'usage-stats',
  props: {
    title: 'Usage',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const usage = {
  startedAt: NOW - HOUR,
  context: { tokens: 40_000, window: 200_000, percent: 20 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 30 },
    { kind: 'seven_day', percentUsed: 55 },
  ],
  cost: { usd: 0.25 },
}

const earlier = {
  id: 'older-session',
  startedAt: NOW - 50 * HOUR,
  lastSeenAt: NOW - 48 * HOUR,
  costUsd: 1.5,
  prompts: 4,
  toolCalls: 9,
  peakFiveHour: 80,
  peakSevenDay: 70,
  samples: [{ t: NOW - 48 * HOUR, fiveHour: 80, sevenDay: 70 }],
}

/** A store in memory the test can look into, answering $.store's calls, versions included. */
function memoryStore(on: On, entries: Record<string, unknown> = {}) {
  const map = new Map(Object.entries(entries))
  const versions = new Map<string, number>([...map.keys()].map(k => [k, 1]))
  on('store.get', (_, e) =>
    e.isVersioned
      ? { value: map.get(e.key), version: versions.get(e.key) ?? 0 }
      : { value: map.get(e.key) },
  )
  on('store.set', (_, e) => {
    const at = versions.get(e.key) ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== at) return { value: { isSet: false, version: at } }
    map.set(e.key, e.value)
    versions.set(e.key, at + 1)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: at + 1 } }
  })
  on('store.delete', (_, e) => (map.delete(e.key), versions.delete(e.key), { value: undefined }))
  on('store.keys', () => ({ value: [...map.keys()] }))
  return map
}

function engine(on: On, live: typeof usage = usage) {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'usage-sidebar' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: live }))
  on('session.id', () => ({ value: 'this-session' }))
  return clock
}

test('history adds up this session and an earlier one from the store', async ($, on) => {
  engine(on)
  const store = memoryStore(on, {
    'session:older-session': earlier,
    'session:ancient': { ...earlier, id: 'ancient', lastSeenAt: NOW - 200 * 24 * HOUR },
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // This session saved its own record next to the earlier one.
  const saved = store.get('session:this-session') as { costUsd: number; peakSevenDay: number }
  expect(saved.costUsd).toBe(0.25)
  expect(saved.peakSevenDay).toBe(55)
  // The 200-day-old record was pruned.
  expect(store.has('session:ancient')).toBe(false)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: 'History' }))?.text).toBe('History')
    expect((await ui.find({ type: 'Text', text: '$1.75' }))?.text).toBe('$1.75')
    expect((await ui.find({ type: 'Text', text: '70%' }))?.text).toBe('70%')
    expect((await ui.find({ type: 'Text', text: /This session/ }))?.text).toMatch(/This session/)
    await ui.unmount()
  }
})

test('with no earlier sessions the history says it is starting', async ($, on) => {
  engine(on)
  memoryStore(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /History starts now/ }))?.text).toMatch(/History starts now/)
  await ui.unmount()
})

test('the limits chart draws both limits with a legend: an Svg in the app, sparklines in the terminal', async ($, on) => {
  engine(on)
  memoryStore(on, {
    'session:older-session': {
      ...earlier,
      samples: [
        { t: NOW - 50 * HOUR, fiveHour: 40, sevenDay: 60 },
        { t: NOW - 49 * HOUR, fiveHour: 60, sevenDay: 65 },
        { t: NOW - 48 * HOUR, fiveHour: 80, sevenDay: 70 },
      ],
    },
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const app = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = await app.find({ type: 'Svg' })
  // The earlier session's three readings and this session's live 55% and 30%.
  expect(svg?.props.alt).toBe(
    'Plan limits over the last 7 days. ' +
      'Weekly limit: 4 readings, highest 70%, now 55%. ' +
      '5-hour limit: 4 readings, highest 80%, now 30%.',
  )
  const source = String(svg?.props.source)
  // The legend names both lines.
  expect(source).toContain('>Weekly</text>')
  expect(source).toContain('>5-hour</text>')
  expect(source).toContain('<line class="line weekly"')
  expect(source).toContain('<line class="line five"')
  // Each limit: the earlier readings make one line; 48 hours on, past the
  // 12-hour gap, the live reading stands alone as a dot, with the end dot on it.
  expect(source.split('<path class="line weekly"').length - 1).toBe(1)
  expect(source.split('<path class="line five"').length - 1).toBe(1)
  expect(source.split('<circle class="dot weekly"').length - 1).toBe(2)
  expect(source.split('<circle class="dot five"').length - 1).toBe(2)
  expect(source).toContain('70% of weekly limit')
  expect(source).toContain('80% of 5-hour limit')
  for (const day of ['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu']) expect(source).toContain(`>${day}</text>`)
  await app.unmount()

  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await term.find({ type: 'Svg' })).toBe(undefined)
  const sparks = await term.findAll({ type: 'Text', text: /^│.*│$/ })
  expect(sparks.length).toBe(2)
  for (const spark of sparks) expect(spark.text.length).toBe(30)
  expect(sparks[0]?.text).toContain('▆') // weekly: 70% and 55% fall on the sixth and fifth steps
  expect(sparks[1]?.text).toContain('▇') // 5-hour: 80% falls on the seventh
  expect((await term.find({ type: 'Text', text: /^Weekly/ }))?.text).toMatch(/^Weekly/)
  expect((await term.find({ type: 'Text', text: /^5-hour/ }))?.text).toMatch(/^5-hour/)
  await term.unmount()
})

const RESET_5H = new Date(NOW + 2 * HOUR).toISOString()

function usageAt(fiveHour: number, sevenDay: number, resetsAt = RESET_5H): typeof usage {
  return {
    ...usage,
    rateLimits: [
      { kind: 'five_hour', percentUsed: fiveHour, resetsAt } as (typeof usage.rateLimits)[number],
      { kind: 'seven_day', percentUsed: sevenDay },
    ],
  }
}

function toasts(on: On): string[] {
  const shown: string[] = []
  on('ui.toast', (_, e) => (shown.push(e.text), { value: undefined }))
  return shown
}

test('a limit past 80% raises one toast, not one a minute', async ($, on) => {
  const clock = engine(on, usageAt(85, 55))
  const store = memoryStore(on)
  const shown = toasts(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(shown).toEqual(['5-hour limit is at 85% · resets in 2h 0m'])
  expect(store.has('alerted:five_hour')).toBe(true)
  expect(store.has('alerted:seven_day')).toBe(false) // 55% stays quiet

  await clock.advance(3 * 60_000) // three more refreshes
  expect(shown.length).toBe(1)
})

test('both limits past 80% raise a toast each', async ($, on) => {
  engine(on, usageAt(90, 81))
  memoryStore(on)
  const shown = toasts(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(shown).toEqual(['5-hour limit is at 90% · resets in 2h 0m', 'Weekly limit is at 81%'])
})

test('a window another session already alerted for raises nothing', async ($, on) => {
  engine(on, usageAt(85, 55))
  const windowId = String(Math.round(Date.parse(RESET_5H) / 600_000))
  memoryStore(on, { 'alerted:five_hour': windowId })
  const shown = toasts(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(shown).toEqual([])
})

test('the next 5-hour window alerts again', async ($, on) => {
  engine(on, usageAt(85, 55, new Date(NOW + 4 * HOUR).toISOString()))
  // Alerted for the window before, which reset earlier.
  memoryStore(on, { 'alerted:five_hour': String(Math.round((NOW - HOUR) / 600_000)) })
  const shown = toasts(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(shown).toEqual(['5-hour limit is at 85% · resets in 4h 0m'])
})

test('the limits chart is sized to the pane, in its drawing and on the element', async ($, on) => {
  engine(on)
  memoryStore(on, { 'session:older-session': earlier })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // 40 cells of about 7.8px, less 8px spare: 304 wide, at the 150px floor of height.
  const narrow = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const small = await narrow.find({ type: 'Svg' })
  expect(String(small?.props.source)).toContain('viewBox="0 0 304 150" width="304" height="150"')
  // The element carries the size too, so its interactive frame is not left at 150px tall.
  expect(small?.props.width).toBe(304)
  expect(small?.props.height).toBe(150)
  await narrow.unmount()

  // 80 cells: 616 wide, its height following at 0.36 of that.
  const wide = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: 80 } })
  const big = await wide.find({ type: 'Svg' })
  expect(String(big?.props.source)).toContain('viewBox="0 0 616 222" width="616" height="222"')
  expect(big?.props.width).toBe(616)
  expect(big?.props.height).toBe(222)
  await wide.unmount()
})
