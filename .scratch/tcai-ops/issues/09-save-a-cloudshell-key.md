# 09: Save a CloudShell key safely

**What to build:** The user runs one command per account in their own terminal and pastes the SecretId, SecretKey and session token at a hidden prompt. TCAI Ops checks with Tencent which account the key belongs to before saving it.

**Blocked by:**

- 01: Run one allowlisted call through `execute`

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] Pasted values are never shown on screen and never passed as command arguments
- [ ] The first save for an account shows the account ID and saves only after the user confirms
- [ ] Later, a key from a different account ID is rejected and the saved key stays unchanged
- [ ] The same account ID can't be saved under both `dt` and `api`
- [ ] An invalid or expired key is rejected with a clear message and nothing is saved
- [ ] The command refuses to run without an interactive terminal, so Claude can't run it
- [ ] The key file is readable only by the user. On Windows this relies on the user profile's permissions
- [ ] The prompt is checked by hand on macOS, as the spec allows. Windows is checked in ticket 12
