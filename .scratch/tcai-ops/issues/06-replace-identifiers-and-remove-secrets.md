# 06: Replace customer identifiers and remove secrets

**What to build:** Scripts and Claude see stand-ins instead of customer identifiers, and never see secrets. The same customer has the same stand-in in both accounts, so matching still works (ADR 0003).

**Blocked by:**

- 03: Match gateway and service errors by trace ID

**Status:** done

**Spec:** `../spec.md`

- [x] Phone numbers, NIK, IMSI, ICCID and email become stand-ins in plain text, in nested JSON and as numbers
- [x] The same phone number gets the same stand-in whether written with 0, 62, +62 or no prefix, and with spaces or dashes
- [x] Stand-ins stay the same across sessions on one laptop, using a secret created on first use
- [x] Long numbers in JSON keep every digit before masking
- [x] Passwords, tokens, keys, cookies and authorization headers are removed, both by field name and inside text
- [x] Trace IDs, span IDs and UUIDs are left intact, as is the service's trace ID field
- [x] Extra fields listed in the service map become stand-ins. This also applies to calls made with `tencent`
- [x] SQL that names a masked or secret field is refused, so renaming a field can't get around masking
- [x] Error messages and warnings are masked, including when Tencent echoes the query
- [x] The script receives data that is already masked, so it can't rebuild a real value
