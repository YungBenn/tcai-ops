# 10: Draft the service map from real topics

**What to build:** One command lists the log topics in each saved account and writes a draft service map, so the user only corrects it instead of starting from nothing. It waits for ticket 06 because it reads real logs.

**Blocked by:**

- 03: Match gateway and service errors by trace ID
- 06: Replace customer identifiers and remove secrets
- 09: Save a CloudShell key safely

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] The draft lists every searchable log topic in each saved account, with its account and topic ID
- [ ] Accounts with more topics than fit on one page are listed completely
- [ ] Field names for trace ID, level and message are guessed from a sample row and left empty when unclear
- [ ] The draft is a valid service map that works after the user corrects it
- [ ] An existing service map is never overwritten. The draft goes to a separate file
- [ ] Topics with the same name in both accounts are both kept
- [ ] The command prints no log content
- [ ] One account failing doesn't stop the other
