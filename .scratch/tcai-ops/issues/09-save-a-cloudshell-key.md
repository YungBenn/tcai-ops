# 09: Save a CloudShell key safely

**What to build:** The user runs one command per account in their own terminal and pastes the SecretId, SecretKey and session token at a hidden prompt. TCAI Ops checks with Tencent which account the key belongs to before saving it.

**Blocked by:**

- 01: Run one allowlisted call through `execute`

**Status:** done

**Spec:** `../spec.md`

- [x] Pasted values are never shown on screen and never passed as command arguments
- [x] The first save for an account shows the account ID and saves only after the user confirms
- [x] Later, a key from a different account ID is rejected and the saved key stays unchanged
- [x] The same account ID can't be saved under both `dt` and `api`
- [x] An invalid or expired key is rejected with a clear message and nothing is saved
- [x] The command refuses to run without an interactive terminal, so Claude can't run it
- [x] The key file is readable only by the user. On Windows this relies on the user profile's permissions
- [x] The prompt is checked by hand on macOS, as the spec allows. Windows is checked in ticket 12. (Done with `expect` in a real zsh terminal session and a fake API, not by a person)
