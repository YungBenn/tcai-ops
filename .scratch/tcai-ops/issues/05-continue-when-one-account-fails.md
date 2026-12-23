# 05: Continue when one account fails

**What to build:** If one account can't be read, Claude still gets the other account's rows, with a warning that the result is incomplete.

**Blocked by:**

- 03: Match gateway and service errors by trace ID

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] A failed `cls` call returns no rows, a failed `tencent` call returns no data, and both add a warning naming the account
- [ ] One expired key gives a warning plus the other account's rows, in the same `execute` call
- [ ] An expired or missing key is reported as refresh from CloudShell, with the command to run, not as a raw error
- [ ] A wrong laptop clock is reported as a clock problem, not an expired key
- [ ] A refreshed key works on the next call without a restart
- [ ] Rate-limit and network errors are retried a few times before failing. Other errors are not retried
- [ ] At most 10 calls run at once, however many the script starts
- [ ] If the script itself fails, the warnings collected so far are still shown
