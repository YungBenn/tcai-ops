# 11: Generate the allowlist from Tencent's spec

**What to build:** The maintainer runs one command against Tencent's published API spec to regenerate the allowlist or add actions, then reviews the flags and the diff before committing (ADR 0002).

**Blocked by:**

- 01: Run one allowlisted call through `execute`

**Status:** ready-for-agent

**Spec:** `../spec.md`

- [ ] Regenerating with no additions reproduces the committed allowlist, apart from real spec changes
- [ ] New actions are added only when named explicitly, with a chosen API version
- [ ] Actions whose response contains secret-looking fields at any depth are flagged. `ssl.DescribeCertificateDetail` is a good check
- [ ] Actions whose name or description suggests a write are flagged
- [ ] An action or version missing from the spec gives an error and leaves the allowlist unchanged
- [ ] Short instructions explain how to get the spec and what to review
