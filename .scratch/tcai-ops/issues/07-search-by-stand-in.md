# 07: Search by stand-in

**What to build:** Claude sees a stand-in in the gateway logs and uses it to search a service. TCAI Ops puts the real value into the outgoing query, and the answer still shows only the stand-in.

**Blocked by:**

- 06: Replace customer identifiers and remove secrets

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] A stand-in works in a `cls` query, in the SQL part of a query, and in `tencent` parameters
- [ ] A phone stand-in finds the customer whichever prefix the service uses, in both the search part and SQL comparisons
- [ ] Quotes and special characters in the real value can't break or change the query
- [ ] The real value never appears in the answer, a warning or an error
- [ ] A stand-in from an earlier session gives an error saying to rerun the query that showed it, not an empty result
- [ ] The table from stand-in to real value is never written to disk
