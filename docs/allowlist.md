# Regenerating the allowlist

`src/allowlist.json` lists every action a script can call, with its version, description and parameters (ADR 0002). It is generated from Tencent's API spec, then reviewed by you.

## Get the spec

The spec ships inside Tencent's `tccli-intl-en` package. Download the latest `.tar.gz` from <https://pypi.org/project/tccli-intl-en/#files> and unpack it outside this repo:

```sh
tar -xzf tccli_intl_en-<version>.tar.gz
```

Don't install it: only its JSON files are read.

## Run

Regenerate the listed actions:

```sh
bun run allowlist <path to>/tccli_intl_en-<version>
```

Add actions by naming each one with its API version:

```sh
bun run allowlist <path to>/tccli_intl_en-<version> cls.DescribeLogsets@2020-10-16
```

The versions of a product are the folders in `tccli/services/<product>/`, where `v20201016` means `2020-10-16`. Some products have two versions with different actions. To remove an action, delete its entry from the file.

If an action or version isn't in the spec, nothing is written.

## Review before committing

The command prints flags for every listed action. A flag is a reason to look, not a verdict, and no flag doesn't prove an action is safe.

- **Secret-looking response field:** read the response in Tencent's documentation. If it can return a password, key, token or other credential, don't add the action.
- **Name or description suggests a write:** make sure the action changes nothing. `cls.SearchLog` and `cls.DescribeLogContext` are flagged only because their descriptions say to "enable" compression.

Then read `git diff src/allowlist.json`. Check that each added action only reads, and that new parameters on existing actions are ones a script may send.

Never add these `tke` actions, because they return a kubeconfig, password or token: `DescribeClusterKubeconfig`, `DescribeClusterSecurity`, `DescribeTKEEdgeClusterCredential`, `DescribeTKEEdgeExternalKubeconfig` and `DescribeTKEEdgeScript`. `tke.DescribeClusterInstances` and `tke.DescribeClusterNodePools` are flagged for `UserScript`, which the masking removes.

Don't add `tke.DescribeAddon`, `tke.DescribeLogConfigs` or `cls.DescribeAlarms` either. They return raw settings or webhook headers, which can hold secrets.

Never add `apm.DescribeApmAgent`, which returns the APM connection token, or `apm.DescribeGeneralOTSpanList`, whose compressed spans the masking can't read. `apm.DescribeApmInstances` is flagged for `Token`, which the masking removes.

`cls.DescribeIndex` is flagged for `Tokenizer`, the characters that split words. It is no secret, but the masking removes it because of its name.

Don't add `cam.GetUserAppId`: it is only for saving a key and renewing a TCCLI sign-in, and scripts can't call it.
