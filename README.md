# TCAI Ops

A read-only MCP server that lets Claude Code investigate production incidents across several Tencent Cloud accounts.

Claude writes a short script, TCAI Ops runs it in a sandbox, and only the answer comes back. One script can read the gateway logs in one account and the application logs in another, and match them by trace ID.

**Status:** it covers logs (CLS), Kubernetes metrics (TKE), alarms and application performance (APM) in three accounts: `dt`, `api` and `ess`. The alarm and APM actions are not tested on a real account yet. Its tests run against a fake Tencent API. It has also read real logs on macOS, and the user has tested it on a Windows laptop and tested the TKE part on a real account. Signing in with company SSO through TCCLI works for all three accounts, but that its key renews is not confirmed yet. Matching by trace ID on real logs is not separately confirmed.

## What it does

- **Reads only.** Only actions on a reviewed allowlist reach Tencent, and no setting turns writes on.
- **Hides customer data.** Phone numbers, NIK, IMSI, ICCID and email become stand-ins such as `phone_...`. The same customer has the same stand-in in every account, and Claude can search by it.
- **Removes secrets** such as passwords, tokens and keys.
- **Says when a result is incomplete**, for example when a key has expired or only part of the logs was read.
- **Records every API call** locally for 30 days, without the returned data.

Masking works by patterns and field names, so it has [known gaps](docs/setup-windows.md#known-gaps). Read them before using real logs.

## Set up

On the Windows work laptop, follow [docs/setup-windows.md](docs/setup-windows.md). It covers installing, saving keys or signing in with TCCLI, stopping Claude from reading them, and the first live test.

## Use

Ask Claude Code in plain language:

> Which gateway 5xx in the last 30 minutes match which errors in order-service?

Claude then sends a script like this to the `execute` tool:

```js
const gateway = await cls({ service: "gateway", query: "status:>=500" });
const errors = await cls({
  service: "order-service",
  query: "level:ERROR",
  traceIds: gateway.map((row) => row.traceId),
});
return errors;
```

Service names come from your service map. A script can also use:

| Function     | What it returns                                       |
| ------------ | ----------------------------------------------------- |
| `services()` | Your services and their field names                   |
| `trend()`    | Counts over time, to see when an incident started     |
| `trace()`    | One request in every service that shares the trace ID |
| `around()`   | The lines just before and after a row                 |
| `tke()`      | Peak memory and CPU, and restarts, in Kubernetes      |
| `tencent()`  | Tencent's own response to one of the allowed actions  |

A second tool, `search`, lets Claude find an allowed action and its parameters. It doesn't search logs.

The server also gives Claude a short guide for incidents: find the start time, group the errors, follow one request, read the lines around it, then check the memory, CPU and restarts.

`cls` can group equal errors with `group: true`, and return more fields with `fields: ["status"]`.

## Commands

| Command                                             | What it does                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `bun run save-key <dt\|api\|ess>`                   | Saves a CloudShell key at a hidden prompt. Run it yourself, in your own terminal |
| `bun run save-key <dt\|api\|ess> --sso <login URL>` | Signs in with company SSO through TCCLI instead, so the key renews itself        |
| `bun run save-key <dt\|api\|ess> --tccli`           | The same, with the normal browser login                                          |
| `bun run draft-map`                                 | Drafts the service map from the log topics in each account                       |
| `bun run check`                                     | Runs the typecheck, lint and tests                                               |
| `bun run allowlist <spec folder>`                   | Regenerates the allowlist. See [docs/allowlist.md](docs/allowlist.md)            |
| `bun run build-exe`                                 | Builds one executable, for a laptop without Bun                                  |

Keys, the TCCLI sign-in, the service map and call records are kept in `~/.config/tcai-ops`, outside this repo. Never commit them.

## Develop

Needs [Bun](https://bun.sh).

```sh
bun install
bun run check
```

Tests start the real server and call `execute` against a fake Tencent API, so they need no keys.

- [GLOSSARY.md](GLOSSARY.md): the terms used here
- [docs/adr](docs/adr): why it is built this way
- [docs/human-actions.md](docs/human-actions.md): steps still to do by hand
