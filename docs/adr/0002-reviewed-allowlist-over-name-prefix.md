# Reviewed allowlist, not a name-prefix rule

Allowing every action that starts with Describe, Get or List is simpler, but some of those return secrets: `ssl.DescribeCertificateDetail` returns the certificate private key and `sts.GetFederationToken` returns credentials. We allow only actions in a committed list, generated from Tencent's API spec and reviewed by hand. New Tencent actions stay blocked until someone regenerates the list and reviews the diff.
