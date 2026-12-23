# 08: Record every API call

**What to build:** Each call to Tencent is recorded locally, so the user can show what was read and when.

**Blocked by:**

- 06: Replace customer identifiers and remove secrets

**Status:** done

**Spec:** `../spec.md`

- [x] Each record holds time, account, action, masked parameters, request ID, status and duration
- [x] Failed calls are recorded too
- [x] Records never contain returned data, keys, or real customer identifiers, including when the query used one
- [x] Records older than 30 days are deleted automatically
- [x] Records are stored in the private folder, outside the repo
