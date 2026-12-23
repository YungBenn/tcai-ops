# 04: Keep answers short and honest

**What to build:** Answers come back as compact tables within the size cap. When logs were cut off or the answer was shortened, the first lines say so.

**Blocked by:**

- 03: Match gateway and service errors by trace ID

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] Lists of rows are returned as a table with each column name written once. Other values are returned as JSON
- [ ] Line breaks and separators inside a log message don't break the table
- [ ] Answers are capped at about 6,000 tokens and cut between rows, stating how many rows are shown out of how many
- [ ] One very long value is shortened and marked, and doesn't push out every other row
- [ ] If more logs match than were read, a warning names the service and the number of rows read
- [ ] If Tencent sampled the logs for a count, a warning says the count is approximate
- [ ] Warnings appear before the answer, and a script can't remove them
