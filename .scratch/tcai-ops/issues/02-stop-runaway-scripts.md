# 02: Stop runaway scripts

**What to build:** A script that never finishes or uses too much memory is stopped with a clear message, and the session keeps working.

**Blocked by:**

- 01: Run one allowlisted call through `execute`

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] A script that loops forever is stopped at the time limit
- [ ] A script that waits forever, or waits on a call that never answers, is stopped at the time limit
- [ ] A script that fills memory is stopped at the memory limit
- [ ] The limits are 60 seconds, including waiting, and 256 MB. Tests can use a shorter time limit
- [ ] After each of these, the next `execute` call works normally
- [ ] A late answer to a stopped script causes no error or crash
