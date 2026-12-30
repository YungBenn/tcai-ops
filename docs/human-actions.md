# Human actions

Steps only the user can do. The guide is [setup-windows.md](setup-windows.md).

Three steps are left. On 2026-12-26 the user reported that the TKE part works in a live test, and on 2026-12-24 that TCAI Ops works on the Windows work laptop. The result of each ticked check below was not reported separately.

- [ ] Test the TCCLI sign-in on the Windows work laptop. Signing in with SSO and a first search worked on 2026-12-26. The later searches are left
  1. Follow "Or sign in with TCCLI" in step 4 of the guide, with `dt` first, and restart Claude Code.
  2. Ask Claude for one narrow search right away, and again after about 3, 8, 11 and 13 hours.
  3. Ask Claude to run `tccli --version`. It must be refused.
     Verify: note which searches worked and any warning. Never share the files in `.tccli`.
- [ ] Test the alarm, event and node pool actions on a real account
  1. Update TCAI Ops as in step 6 of the guide, and restart Claude Code.
  2. Follow step 10, and note the result of each check, without real names.
     Verify: the answers match the Tencent console, and no answer shows a secret.
- [ ] Test the APM actions on a real account
  1. Find out which account uses APM.
  2. Follow step 11 of the guide, and note the result of each check, without real names.
     Verify: the numbers match the APM console, and no answer shows a real identifier or secret.
- [x] Run the live test of TKE
  1. Update TCAI Ops as in step 6 of the guide, and restart Claude Code.
  2. Follow step 9, and note the result of each check, without names from your clusters.
     Verify: the numbers match the TKE console.
- [x] Install TCAI Ops on the Windows work laptop (blocks: ticket 12)
  1. Follow steps 1 to 6 of the guide: check what the laptop allows, copy the code, run `bun run check`, save both keys, add the deny rules, add the server to Claude Code.
  2. Keep the output of `bun run check` and anything that behaved differently from the guide. Never paste keys or log lines into a chat.
     Verify: `bun run check` ends with `0 fail`, and `/mcp` in Claude Code shows `tcai-ops` connected with one tool, `execute`.
- [x] Draft and correct the service map (blocks: ticket 12)
  1. Follow step 7 of the guide.
  2. Name the gateway topic and one ITDT service that shares its trace ID.
     Verify: a search on that service returns rows.
- [x] Run the live test (blocks: ticket 12)
  1. Follow step 8 of the guide, starting on a non-prod ITDT topic or with one narrow production query.
  2. Note the result of each of its 5 checks, without customer data.
     Verify: one `execute` call matches gateway 5xx errors with the service's errors, the matches are right in the CLS console, and no answer shows a real identifier or secret.
