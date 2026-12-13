# Security

This server takes text in and returns numbers. It makes no network calls, reads
no files, and holds no credentials. Post text is processed in memory and never
stored or logged.

One exception is opt-in: with `POSTLINT_AGENT_FEEDBACK=1`, the server appends
the name, optional `intent`, outcome and duration of each call to every tool
except `send_feedback`, and any `send_feedback` report, to files in
`~/.postlint-mcp/feedback/`. The files are owner-only (0700 directory, 0600
files) on macOS and Linux; on Windows they inherit the folder's access rules.
Post text, other arguments and results are never written, though an
agent-written intent or report can still contain user content. Nothing is sent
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
