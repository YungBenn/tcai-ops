# Stand-ins, not plain masking

Customer identifiers must not reach Claude, but matching a request across accounts sometimes depends on them. The guard therefore replaces each identifier with a consistent stand-in, derived with a local secret key, before the script sees it. It swaps stand-ins back to real values in outgoing queries, using a lookup table held only in memory for the session.

## Consequences

Passwords, tokens and keys are removed completely and get no stand-in. Names and addresses in free text are not reliably caught by patterns, so the service map can list extra fields to mask.
