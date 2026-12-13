# Security

This server takes text in and returns numbers. It makes no network calls, reads
no files, and holds no credentials. Post text is processed in memory and never
stored or logged.

One exception is opt-in: with `POSTLINT_AGENT_FEEDBACK=1`, the server appends
each tool call's name, optional `intent`, outcome and duration, and any
`send_feedback` report, to owner-only files in `~/.postlint-mcp/feedback/`.
Post text, other arguments and results are never written, and nothing is sent
over the network. See [docs/agent-feedback.md](docs/agent-feedback.md).

The realistic risk surface is the regular-expression matching in `src/count.ts`.
If you find an input that makes it hang or consume unbounded memory, that is a
bug worth reporting.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: open the **Security** tab on this
repo and click **Report a vulnerability**. Do not open a public issue for
security problems.

I aim to respond within a week. Credit goes to the reporter in the fix notes
unless you prefer otherwise.
