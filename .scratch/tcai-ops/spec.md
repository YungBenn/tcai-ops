# TCAI Ops: first version

Status: ready-for-agent

Terms follow `GLOSSARY.md`. Decisions marked (ADR) are explained in `docs/adr/`. Background is in the research doc at the project root.

## Problem Statement

As an L2 support engineer, I investigate production incidents whose evidence is spread over several Tencent Cloud accounts. The gateway logs are in IT API and the application logs are in ITDT. Today each account needs its own log MCP, and Claude has to read raw results from both before it can match them. That costs many tokens, puts customer data in front of Claude, and leaves me checking by hand which gateway error belongs to which application error.

The keys I can get are CloudShell session keys, or the keys of a TCCLI sign-in. They normally carry my full rights, including writes, so nothing outside my own tooling stops an accidental change to production.

## Solution

TCAI Ops is one local MCP server that Claude Code uses on my work laptop. Claude writes a short script, TCAI Ops runs it in a sandbox, and only the final answer comes back.

The first version proves one path end to end: find gateway errors in IT API, find the matching errors of a service in ITDT by trace ID, and return the matched list. Every call passes a guard that allows only reviewed read actions, replaces customer identifiers with stand-ins, removes secrets, and says clearly when a result is incomplete.

## User Stories

### Investigating

1. As an L2 engineer, I want to ask which gateway 5xx errors in the last 30 minutes match which errors in a service, so that I can find the failing component quickly.
2. As an L2 engineer, I want one script to query ITDT and IT API together, so that Claude doesn't have to read and match two raw results.
3. As an L2 engineer, I want to name a service and have its account and log topic found for me, so that I don't have to remember topic IDs.
4. As an L2 engineer, I want every row labelled with its account and service, so that evidence is never ambiguous.
5. As an L2 engineer, I want results matched only by the same trace ID, so that every match can be used as proof in an RCA.
6. As an L2 engineer, I want to be told when a service doesn't share its trace ID with the gateway, so that an empty match isn't read as "no related error".
7. As an L2 engineer, I want to search a relative period such as the last 30 minutes, or an exact start and end time, so that I can investigate both live and past incidents.
8. As an L2 engineer, I want times shown in WIB, so that they line up with incident reports.
9. As an L2 engineer, I want to count and group errors inside the log query, so that large volumes are summarised without downloading them.
10. As an L2 engineer, I want to see the log lines around an error, so that I can understand what led to it.
11. As an L2 engineer, I want to see how log volume changes over time, so that I can tell when an incident started.
12. As an L2 engineer, I want rows to keep their trace ID when the log has one, so that I can look up the original in the CLS console.

### Trusting the answer

13. As an L2 engineer, I want a warning at the top of the answer when an account couldn't be read, so that missing data never looks like "no errors".
14. As an L2 engineer, I want results from the other account even when one key has expired, so that I can keep working.
15. As an L2 engineer, I want to be told when only part of the matching logs was read, so that I don't treat a partial count as a total.
16. As an L2 engineer, I want to be told when an answer was shortened to fit, so that I know to narrow the question.
17. As an L2 engineer, I want an unknown service or missing account to return an error listing the valid choices, so that TCAI Ops never guesses.
18. As an L2 engineer, I want a clear message when my laptop's clock is wrong, so that I don't refresh a key that is still good.

### Staying read-only

19. As an L2 engineer, I want every action outside a reviewed allowlist refused before it reaches Tencent, so that an investigation can't change production.
20. As an L2 engineer, I want no setting or prompt that enables writes, so that nobody can switch the protection off by accident.
21. As an L2 engineer, I want actions that return secrets kept off the allowlist, so that private keys and passwords never reach Claude.
22. As the maintainer, I want the allowlist generated from Tencent's API spec with risky actions flagged, so that I can review each addition properly.
23. As the maintainer, I want new Tencent actions to stay blocked until reviewed, so that a spec update can't widen access silently.

### Protecting customers

24. As an L2 engineer, I want phone numbers, NIK, IMSI, ICCID and email replaced with stand-ins, so that customer data never reaches Claude.
25. As an L2 engineer, I want the same customer to have the same stand-in in every account, so that I can still follow them.
26. As an L2 engineer, I want to search by a stand-in Claude has seen, so that I can follow a customer without revealing the real number.
27. As an L2 engineer, I want that search to work however each service writes phone numbers, so that a different prefix doesn't hide matches.
28. As an L2 engineer, I want passwords, tokens and keys in logs removed completely, so that they can't leak.
29. As an L2 engineer, I want to list extra fields to mask for a service, so that names and addresses are covered where patterns can't find them.
30. As an L2 engineer, I want error messages masked too, so that Tencent echoing my query doesn't expose a number.
31. As an L2 engineer, I want trace IDs left intact, so that masking doesn't break matching.

### Managing keys and services

32. As an L2 engineer, I want to save a CloudShell session key by pasting its three values at a hidden prompt, so that it never passes through Claude or my shell history.
33. As an L2 engineer, I want to confirm the account ID the first time I save a key, so that I know it belongs to the right account.
34. As an L2 engineer, I want a key from another account rejected later, so that an ITDT key can't be saved as IT API.
35. As an L2 engineer, I want a refreshed key to work without a restart, so that an expired key costs me little time.
36. As an L2 engineer, I want an expired key reported as "refresh from CloudShell", or as "sign in again" for a TCCLI sign-in, so that I know what to do.
37. As an L2 engineer, I want a draft service map generated from the topics in my accounts, so that I only have to correct it.
38. As an L2 engineer, I want my existing service map never overwritten, so that my corrections are safe.
39. As an L2 engineer, I want mistakes in the service map explained clearly, so that I can fix them myself.

### Running it

40. As an L2 engineer, I want to install it on my Windows work laptop with a few commands, so that setup is quick.
41. As an L2 engineer, I want a script that never ends to be stopped, so that it can't hang my session.
42. As an L2 engineer, I want scripts to have no file or network access, so that they can only reach Tencent through the guard.
43. As an L2 engineer, I want each API call recorded locally, so that I can show what was read and when.
44. As an L2 engineer, I want call records deleted after 30 days, so that they don't pile up.
45. As the maintainer, I want no company names, topic IDs or secrets in the repo, so that it is safe to move between machines.

### Checking the infrastructure

46. As an L2 engineer, I want to see which workloads, pods and nodes use the most memory and CPU, so that I can tell an infrastructure problem from an application error.
47. As an L2 engineer, I want to see restarts and node health, so that I can explain gaps and timeouts in the logs.

### Signing in once a shift

48. As an L2 engineer, I want to sign in with TCCLI instead of pasting a key, so that the key renews itself during a shift.

## Implementation Decisions

### Shape

- TypeScript on Bun, run as a local stdio MCP server for one user. Bun is also the package manager and test runner, so Node and npm are not needed. No hosting, login or multi-user support.
- An MCP server with a sandbox, not a CLI (ADR 0001).
- The server gives Claude a short guide on how to investigate an incident, as MCP instructions. It works from any folder, unlike a skill in this repo.
- Two tools. `execute` runs a script. `search`, added on 2026-12-30, finds an allowed action and its parameters, because the description of `execute` has no room to list them all. It searches the allowlist only, not logs, and sends nothing to Tencent.
- Main parts: the MCP server, the sandbox, the guard, the masker, configuration, and a small command line for saving keys and drafting the service map.
- Libraries: the official MCP TypeScript SDK v2, QuickJS compiled to WebAssembly for the sandbox, and only the common package of the Tencent SDK. Use the QuickJS variant that embeds its WebAssembly, because the default one fails inside a compiled Bun executable.
- Bun loads `.env` and `bunfig.toml` from the folder it starts in, and a `bunfig.toml` can run code. Claude Code may start TCAI Ops from any project, so both must be turned off, when run from source and when compiled.

### What a script can do

- `cls`: takes a service name, a query and optional time range and row limit. It finds the account and topic from the service map, handles paging, and returns rows.
  - `fields` names more fields of the log to return. They are masked like the rest.
  - `group` counts rows with the same message instead, and leaves out the numbers and IDs that differ each time.
- `services`: lists the services with their account and field names, but not their topic IDs.
- `trend`: counts the matching logs over time.
- `trace`: finds one trace ID in every service that shares it with the gateway.
- `around`: returns the lines logged just before and after a row.
- `tke`: gives peak memory and CPU, and restarts, for each workload, pod or node of the clusters in an account. The metrics come from Tencent's monitoring API, not from Kubernetes itself.
- `tencent`: takes an allowlisted action, its parameters and an account. The account is required.
- Nothing else is available: no files, no network, no environment variables.
- A script is stopped after 60 seconds, including time spent waiting, or at 256 MB of memory.
- A call that fails at Tencent returns no data and adds a warning. `cls` makes several calls for a large search, and keeps the rows of the calls that worked. A mistake in the script itself, such as a blocked action or unknown service, raises an error.
- Warnings are added by TCAI Ops outside the script, so a script can't hide them.

### Accounts and services

- There are three accounts: `dt` (ITDT), `api` (IT API) and `ess` (IT ESS, added on 2026-12-28). There is no default account.
- The service map lists each service with its account, log topic, whether it shares its trace ID with the gateway, the field names for trace ID, level and message, and any extra fields to mask.
- The region is `ap-jakarta` and the international Tencent endpoints are used.

### Log queries

- Defaults: the last 30 minutes and 1,000 rows. CLS returns at most 1,000 raw rows per call and 10,000 per query, so a larger limit pages up to 10,000.
- Queries use CQL, the syntax Tencent recommends. This goes for `tencent` too, unless a script asks for Lucene.
- A relative period counts back from the start of the script, so every search in it covers the same time.
- To match requests, a script gets the gateway errors first, then searches the service only for those trace IDs. That search looks 5 minutes further on both sides, because a service can log a request earlier or later than the gateway.
- At most 10 calls run at once. CLS allows 15 concurrent queries per topic. Rate-limit and network errors are retried a few times.

### Guard

- The allowlist is a committed file, generated from Tencent's API spec and reviewed by hand (ADR 0002). It also holds each action's description and parameters. The parameters are checked before sending.
- The first allowlist: `cls.SearchLog`, `cls.DescribeLogContext`, `cls.DescribeLogHistogram`, `cls.DescribeTopics`.
- Added for TKE on 2026-12-25: `monitor.DescribeStatisticData`, `tke.DescribeClusters`, `tke.DescribeClusterStatus`, `tke.DescribeClusterInstances`, `tke.DescribeLogSwitches`. The TKE actions that return a kubeconfig, password or token stay off the list.
- Added on 2026-12-30, to see alarms, events and gaps in the logs: `cls.DescribeAlertRecordHistory`, `cls.DescribeIndex`, `cls.DescribeMachineGroups`, `cls.DescribeMachines`, `monitor.DescribeAlarmHistories`, `monitor.DescribeProductEventList`, `monitor.DescribeBaseMetrics`, `tke.DescribeClusterNodePools`.
- Added for APM on 2026-12-30: `apm.DescribeApmInstances`, `apm.DescribeApmServiceMetric`, `apm.DescribeGeneralMetricData`, `apm.DescribeGeneralSpanList`, `apm.DescribeTopologyNew`. A script reads them with `tencent`.
- `apm.DescribeApmAgent` stays off the list, because it returns the connection token. So does `apm.DescribeGeneralOTSpanList`, because its spans are compressed and the masking can't read them.
- `tke.DescribeAddon`, `tke.DescribeLogConfigs` and `cls.DescribeAlarms` stay off the list, because their raw settings or webhook headers can hold secrets.
- `cam.GetUserAppId` is used only when saving a key, to get its account ID, and to renew a TCCLI sign-in. `sts.GetCallerIdentity` refuses the type of key CloudShell gives. Scripts can't call it.
- Keys stay in the guard and are re-read on every call. The sandbox never sees them.

### TCCLI sign-in

- Added on 2026-12-26, as a second way to get a key. Pasting a CloudShell key still works.
- `save-key` starts TCCLI, Tencent's own command line tool, for a browser login (`--tccli`) or a company SSO login (`--sso <login URL>`). The key file then only marks the account as signed in with TCCLI.
- TCCLI runs with the private folder as its home, so its sign-in is not in `~/.tccli`. A `tccli` command that Claude runs finds no login there.
- TCCLI renews a key only while it runs a command, and only in the last 5 minutes. TCAI Ops then runs `tccli cam GetUserAppId`, which only reads. It starts no other TCCLI command after the sign-in, and scripts can't choose one.
- A new sign-in replaces the old one only after its account ID is checked. Pasting a CloudShell key deletes the sign-in.
- The sign-in can renew itself, so a leaked file is worse than a leaked CloudShell key. A read-only SSO role removes the risk of writes.

### Masking

- Stand-ins replace customer identifiers before the script sees a response (ADR 0003).
- The startup scripts of a node are removed, because they can hold passwords and Tencent returns them in base64.
- When unsure, mask. A 16-digit order ID may show as a stand-in, but still matches across accounts.
- The table from stand-in to real value lives in memory for the session only. There is no command to reveal a real value; the trace ID leads to the original in the CLS console.
- Using a stand-in from an earlier session returns an error that says so, rather than an empty result.

### Output

- Rows are returned as a compact table, not repeated JSON keys. From three rows on, a value that is the same in every row is written once, above the table.
- An answer is capped at about 6,000 tokens. A shortened answer states how many rows are shown out of how many.

### Private data

- Keys, the TCCLI sign-in, the service map, the stand-in secret and call records live in one folder in the user's home directory, outside the repo.
- Call records hold time, account, action, masked parameters, request ID, status and duration. They never hold returned data.
- Setup instructions include a Claude Code deny rule for the key file, the TCCLI sign-in and the stand-in secret.

## Testing Decisions

- **One seam:** tests act as Claude Code. They connect to the MCP server, call `execute` with a script, and a fake Tencent API answers over HTTP. No internal module is tested directly.
- **A good test** checks only what is visible from outside: what the fake API received, what Claude got back, and what was written to the call record. It doesn't depend on how the code is organised.
- The fake API address is set only by test code, never by a user setting, so real keys can't be sent elsewhere.
- Each test uses its own temporary configuration folder with fake keys and made-up customer data.
- Tests run with `bun test`.

Cases to cover through the seam:

1. Gateway errors match service errors by trace ID across both accounts in one call.
2. Blocked actions, unknown actions and wrong parameters are refused, and the fake API receives nothing.
3. Identifiers in plain text, in nested JSON and as numbers are replaced, and match across accounts despite different phone formats.
4. Searching by a stand-in sends the real value to the fake API, and the answer still shows only the stand-in.
5. Secrets are removed, trace IDs survive, and an error message that echoes a phone number is masked.
6. One expired key gives a warning plus the other account's rows. A refreshed key then works without a restart.
7. Cut-off results and shortened answers say so.
8. A script that loops forever, waits forever or fills memory is stopped, and the next call still works.
9. A script can't reach files, the network, environment variables or keys.
10. Unknown services and missing accounts list the valid choices.
11. Call records contain masked parameters and no returned data.

**The first version is done when:**

1. All tests pass against the fake API.
2. It works on the Windows work laptop against a non-prod topic in ITDT. If there isn't one, the first live test is one narrow production query run by the user.
3. One `execute` call on the work laptop answers "which gateway 5xx in the last 30 minutes match which errors in this service?", and the user confirms the matches in the CLS console.

## Out of Scope

- Any write action, permanently.
- `kubectl`. Its login and permissions work differently, so it needs its own design round. Until then, a pod's spec and the reason of its last restart can't be read, except from cluster events that are saved to CLS.
- Metrics other than those of TKE and APM, changing or listing alarm policies, databases and all other products.
- "Likely" matching by customer or order ID, and "Possible" matching by path and time.
- Ready-made scripts for RCA, SVA checks and shift handover.
- A command that reveals the real value behind a stand-in.
- Protection against a deliberately hostile agent. That needs a read-only key from the cloud admin.

Planned order after this version: metrics (those of TKE and APM are done), `kubectl`, then the remaining products.

## Further Notes

**Found while researching, not yet tested against a real account:**

- CQL documents grouped values after a field name, but not without one. Searching several phone formats as plain text therefore needs a live check.
- Tencent's page doesn't say whether a pipe inside quotes counts as the start of the SQL part.
- 16-digit microsecond timestamps look like a NIK and will be masked.
- The current Tencent common package depends on a `uuid` version with a moderate advisory. Overriding it to 11.1.1 or newer cleared the audit, and signed requests to a fake API still worked on Bun.
