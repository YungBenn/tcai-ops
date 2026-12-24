# 12: Install on Windows and pass the live test

**What to build:** The user installs TCAI Ops on the Windows work laptop, tries it on non-prod logs, then answers the real question: "which gateway 5xx in the last 30 minutes match which errors in this service?" An agent can write the setup guide first. The live steps need the user.

**Blocked by:**

- 02: Stop runaway scripts
- 04: Keep answers short and honest
- 05: Continue when one account fails
- 07: Search by stand-in
- 08: Record every API call
- 10: Draft the service map from real topics
- 11: Generate the allowlist from Tencent's spec

**Status:** done

**Closed:** 2026-12-24. The user tested TCAI Ops on the Windows work laptop and reported that it works. The unticked items below were not reported one by one.

**Spec:** `../spec.md`

- [x] A setup guide covers install, adding TCAI Ops to Claude Code, saving keys, drafting the service map, and the Claude Code deny rule for the key file and stand-in secret
- [ ] The user confirms the laptop has Bun or may install it, can reach GitHub and the npm registry, and may hold a personal private repo. If Bun or the registry is blocked, one compiled Windows executable is used instead
- [ ] All tests pass on Windows
- [ ] The hidden key prompt works in the user's Windows terminal
- [ ] The user names the gateway topic and one ITDT service that shares its trace ID
- [ ] The first live run uses a non-prod topic in ITDT or, if there is none, one narrow production query run by the user
- [ ] Checked live: a phone stand-in without a field name finds matches, and a pipe inside quotes behaves as expected
- [ ] One `execute` call answers the gateway question, and the user confirms the matches in the CLS console
- [ ] The user looks through the answers and finds no real customer identifiers or secrets
