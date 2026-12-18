export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

export type Snapshot = {
  startedAt: number
  contextTokens?: number
  contextWindow: number
  contextPercent?: number
  limits: Limit[]
  costUsd?: number
  hasUnknownPrice: boolean
  cacheWarm: boolean
  turns: number
  toolCalls: number
  measuredAt: number
}

/** One limit reading: the 5-hour and weekly percentages at a moment. */
export type LimitSample = { t: number; fiveHour?: number; sevenDay?: number }

/** One session's line in the history, kept in $.store under `session:<id>`. */
export type SessionRecord = {
  id: string
  startedAt: number
  lastSeenAt: number
  costUsd?: number
  prompts: number
  toolCalls: number
  peakFiveHour?: number
  peakSevenDay?: number
  samples: LimitSample[]
}

declare module 'claude-code' {
  interface PluginState {
    'usage-stats': {
      snapshot: Shaped<Snapshot | null>
      history: Shaped<SessionRecord[]>
    }
  }
}
