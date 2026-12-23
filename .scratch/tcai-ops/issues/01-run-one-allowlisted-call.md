# 01: Run one allowlisted call through `execute`

**What to build:** Claude sends a script to the `execute` tool, the script calls `tencent` with an action, parameters and an account, and Claude gets the answer. Anything not on the allowlist is refused before it reaches Tencent. This ticket also sets up the project and the single test seam: tests connect as an MCP client, call `execute`, and a fake Tencent API answers over HTTP.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] An MCP client can connect over stdio and sees exactly one tool, `execute`, whose description explains what a script can use
- [ ] A script calling an allowlisted action gets the fake API's answer, and several calls can run in parallel
- [ ] The allowlist is a committed file with the four `cls` actions in the spec and each action's parameters (ADR 0002)
- [ ] Actions not on the allowlist are refused with a clear error, including `sts.GetCallerIdentity`, and the fake API receives nothing
- [ ] Unknown parameters, missing required parameters and wrong types are refused before sending
- [ ] A missing or unknown account is refused with the list of valid accounts (`dt`, `api`)
- [ ] Requests are signed with the named account's key, including its session token, and use the international endpoint and `ap-jakarta`
- [ ] A script can't reach files, the network, environment variables or keys
- [ ] Private data lives in one folder in the user's home directory. Tests use a temporary folder instead
- [ ] The fake API address can be set only by test code, never by a user setting
- [ ] It runs on Bun, with `bun test` for tests and a committed Bun lockfile
- [ ] Started from a folder with its own `.env` and `bunfig.toml`, the server loads neither
- [ ] Requests still work with the `uuid` override described in the spec, and the dependency audit is clean
