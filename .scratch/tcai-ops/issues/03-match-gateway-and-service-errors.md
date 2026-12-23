# 03: Match gateway and service errors by trace ID

**What to build:** Claude names a service, and TCAI Ops finds its account and log topic in the service map. One script gets gateway errors from IT API, searches a service in ITDT for those trace IDs, and returns the matches.

**Blocked by:**

- 01: Run one allowlisted call through `execute`

**Status:** done

**Spec:** `../spec.md`

- [x] `cls` takes a service name, a query, and optional time range and row limit, and returns rows
- [x] The service map holds what the spec lists for each service. Edits apply without a restart
- [x] One `execute` call returns gateway errors matched to service errors by trace ID across both accounts
- [x] Every row shows its account and service, its time in WIB, and its trace ID, level and message under the same names for every service
- [x] Rows carry what is needed to ask for the log lines around them
- [x] Defaults are the last 30 minutes and 1,000 rows. Larger limits page up to 10,000
- [x] Relative periods and exact start and end times both work. Times without a time zone are read as WIB
- [x] Queries use CQL, and queries with SQL return the grouped rows
- [x] An unknown service returns an error listing the known services. An invalid service map returns an error saying what to fix
- [x] Querying a service that doesn't share its trace ID with the gateway adds a warning that an empty match proves nothing
