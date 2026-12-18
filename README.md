# Usage stats sidebar

A Claude Code plugin that opens a **Usage** pane beside the chat.

<img src="docs/usage-sidebar.png" alt="The Usage pane in the Claude desktop app, showing the 5-hour and weekly limits, the context window, this session's stats and the 7-day limits chart" width="420">

It shows:

- **Plan limits**: your 5-hour and weekly limits, with bars and reset times.
- **Context window**: how full the current conversation is.
- **This session**: running time, prompts, tool calls, prompt cache, and estimated API cost.
- **History**: a chart of both limits over the last 7 days, estimated cost by day, and recent sessions. History is saved across sessions.

It also shows a toast once per limit window when the 5-hour or weekly limit passes 80%.

The cost figures are a local estimate at list prices, not your bill. On a subscription, usage inside your plan isn't charged.

## Open it

The pane opens by itself when a session starts. If you close it, type `/usage-sidebar`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-stats --marketplace Leffen75/claude-usage-sidebar
```

Or from a shell:

```
claude plugin install usage-stats --marketplace Leffen75/claude-usage-sidebar
```

In the Claude desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `Leffen75/claude-usage-sidebar`, then **Add plugin**.

Answer `y` to add the marketplace, then choose the user scope. The pane opens in each session started after that.

## Develop

```
claude plugin validate .
claude plugin test .
```

## License

MIT. See [LICENSE](LICENSE).
