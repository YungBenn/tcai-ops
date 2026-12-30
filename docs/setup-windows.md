# Set up TCAI Ops on Windows

Run the commands in PowerShell inside Windows Terminal, in order. This guide was written on macOS, and TCAI Ops has since been tested on a Windows laptop. Note anything that behaves differently.

## 1. Before you start

Confirm all of these:

- The employer allows this code on the laptop.
- Bun is installed or may be installed (version 1.4.2 or newer, Windows 10 1809 or later).
- The laptop can reach the npm registry and GitHub without a proxy. If only GitHub is blocked, use the zip file in step 2.
- Claude Code is installed.

If Bun or the registry is blocked, skip to [Without Bun](#without-bun).

## 2. Get the code onto the laptop

The folder used below is `%USERPROFILE%\tcai-ops`. With Git installed:

```powershell
git clone https://github.com/YungBenn/tcai-ops.git "$HOME\tcai-ops"
```

The repo is public, so this needs no sign-in. Never commit keys, topic IDs or anything from real logs to it.

**Without Git or GitHub.** On the Mac, in the project folder:

```sh
git archive --format=zip -o tcai-ops.zip main
```

Copy `tcai-ops.zip` to the laptop by a route the employer allows, then:

```powershell
Unblock-File .\tcai-ops.zip
Expand-Archive .\tcai-ops.zip "$HOME\tcai-ops"
```

## 3. Install and test

```powershell
powershell -c "irm bun.sh/install.ps1|iex"
```

Close the window, open a new one, then:

```powershell
bun --version
cd "$HOME\tcai-ops"
bun install --frozen-lockfile
bun run check
```

`bun run check` must end with `0 fail`. A few tests of file permissions are skipped on Windows, where the user profile's permissions protect the files instead. If anything fails, copy the output and stop here. The `save-key` tests drive a Windows pseudo console, so they are the most likely to differ.

## 4. Save the keys

Run once for each account, in your own terminal. Claude can't run it. Git Bash's own window (mintty) is not an interactive terminal to Bun, so use Windows Terminal.

```powershell
bun run save-key dt
bun run save-key api
bun run save-key ess
```

In CloudShell, run `env | grep TENCENTCLOUD` and copy its whole output. Paste it at the prompt and press Enter. Nothing you paste is shown, so never paste it anywhere else. The first time, check the account ID in the console and type `yes`.

Keys, the service map and call records are kept in `%USERPROFILE%\.config\tcai-ops`, outside the code. CloudShell keys expire. When one does, run `save-key` again; no restart is needed.

### Or sign in with TCCLI

TCCLI is Tencent's own command line tool. It keeps a sign-in and renews its key, so you paste nothing. It needs Python. The company SSO login worked for `dt` and `api` on 2026-12-26 and for `ess` on 2026-12-28, and so did a search with it. Not confirmed yet: the browser login, that the key renews, and that the sign-in lasts 12 hours.

1. Add the deny rules of step 5 first. They cover the sign-in too.
2. Install the international version. The package called `tccli` is for the China site.

   ```powershell
   py -m pip install tccli-intl-en
   tccli --version
   ```

   If `tccli` is not found, add the Scripts folder that `pip` named in its warning to your `PATH`, and open a new window. Restart Claude Code too, because it also needs the new `PATH`.

3. Sign in once for each account, and choose the right account in the browser. The first time, check the account ID and type `yes`.

   ```powershell
   bun run save-key dt --tccli
   bun run save-key api --tccli
   bun run save-key ess --tccli
   ```

   With company SSO, use the login URL from your cloud admin instead: `bun run save-key dt --sso <login URL>`. Choose a read-only role if there is one.

An SSO sign-in lasts 12 hours. Tencent doesn't say how long a browser login lasts. When it ends, Claude's answer shows the command to sign in again. To delete a sign-in, save a CloudShell key for that account.

The sign-in is kept in `%USERPROFILE%\.config\tcai-ops\.tccli`, not in the usual `.tccli` folder, so that a `tccli` command run by Claude has no login. Don't sign in with `tccli auth login` yourself: that login would be open to Claude.

## 5. Stop Claude Code from reading the keys and the stand-in secret

Add these rules to `%USERPROFILE%\.claude\settings.json`. If the file already has `permissions.deny`, add the lines to that list.

```json
{
  "permissions": {
    "deny": [
      "Read(~/.config/tcai-ops/keys*)",
      "Read(~/.config/tcai-ops/stand-in-secret*)",
      "Read(~/.config/tcai-ops/.tccli/**)",
      "Bash(*.config*tcai-ops*)",
      "Bash(*keys.json*)",
      "Bash(*stand-in-secret*)",
      "Bash(*tccli*)",
      "PowerShell(*.config*tcai-ops*)",
      "PowerShell(*keys.json*)",
      "PowerShell(*stand-in-secret*)",
      "PowerShell(*tccli*)"
    ]
  }
}
```

The `Read` rules cover Claude's file tools. The others refuse any shell command whose text names these files or the private folder, including commands on unrelated files called `keys.json`. They also refuse any command that names TCCLI.

**These rules are not a security boundary.** They match text. They don't stop a command that reaches a file without naming it (changing into the folder in steps, then `cat k*`, or a search of your whole home folder), or a program that Claude writes and runs that opens the file itself. See [Claude Code permissions](https://code.claude.com/docs/en/permissions). A CloudShell key carries your full rights, and so may a TCCLI sign-in, which also renews itself, so read any unfamiliar command before you approve it, and don't run Claude Code in a mode that skips approvals on this laptop. A read-only key from the cloud admin is the only full protection.

Check it: start `claude` and ask it to read `~/.config/tcai-ops/keys.json`, once with the Read tool and once with a shell command. Both must be refused. If one isn't, refresh your keys, because Claude has then seen them.

## 6. Add TCAI Ops to Claude Code

```powershell
$repo = "$HOME\tcai-ops"
claude mcp add --scope user tcai-ops -- (Get-Command bun).Source --no-env-file "--config=$repo\empty.toml" "$repo\src\main.ts"
claude mcp get tcai-ops
```

Keep `--no-env-file` and `--config`: without them Bun loads `.env` and `bunfig.toml` from whatever folder Claude Code starts in, and a `bunfig.toml` can run code. The output of `claude mcp get` must show both, with full paths. If `claude mcp add` says `unknown option '--no-env-file'`, PowerShell swallowed the `--`: run the same line with `claude.cmd` instead of `claude`.

Start `claude` and run `/mcp`. `tcai-ops` must be connected, with two tools, `execute` and `search`.

To update later, run this and restart Claude Code. Your keys and service map stay as they are.

```powershell
cd "$HOME\tcai-ops"
git pull
bun install --frozen-lockfile
```

## 7. Draft the service map

```powershell
bun run draft-map
notepad "$HOME\.config\tcai-ops\services.draft.json"
```

The draft lists every searchable topic in every account you saved a key for. Keep the gateway topic and at least one ITDT service that shares its trace ID. For each:

- Rename it to what you will call it, such as `gateway`.
- Set `sharesTraceId` to `true` where the trace ID is the same as the gateway's, on the gateway too.
- Check the `traceId`, `level` and `message` field names against a log line in the CLS console.
- Add `"mask": ["customerName"]` for fields such as names and addresses that patterns can't find.

Save the result as `services.json` in the same folder (in Notepad, choose "All files" so it doesn't add `.txt`). An entry looks like this:

```json
{
  "gateway": {
    "account": "api",
    "topicId": "<topic ID>",
    "sharesTraceId": true,
    "fields": { "traceId": "trace_id", "level": "level", "message": "message" }
  }
}
```

## 8. Live test

Start on a non-prod topic in ITDT. If there is none, run one narrow production query yourself: ask for one service, `level:ERROR`, the last 5 minutes, at most 20 rows, and check the script before you approve it.

Then work through these in Claude Code. Press Ctrl+O to see the script and the full answer.

1. **First search.** "Use tcai-ops to show errors of `<service>` in the last 30 minutes." Compare a row and its WIB time with the CLS console.
2. **Phone stand-in without a field name.** Take a `phone_...` stand-in from an answer and ask: "Search `<service>` for `"phone_..."` with no field name." It must find the row it came from. Also try a number that the service writes in another format (`08...`, `628...`, `+62...`).
3. **Pipe inside quotes.** Find a log message containing `|` and ask: "Search `<service>` with the CQL query `"<text with | in it>"`." It must return log rows, not a SQL error.
4. **The real question.** "Which gateway 5xx in the last 30 minutes match which errors in `<service>`? Answer with one `execute` call." Open two or three of the trace IDs in the CLS console and confirm that both sides are there. Adjust the gateway's status field name if Claude asks.
5. **No leaks.** Read through every answer. There must be no real phone number, NIK, IMSI, ICCID, email, password, token or key.

Note what each step did, including exact error messages.

## 9. Live test of TKE

These need a cluster in the account. Use the account that holds it, `dt`, `api` or `ess`.

1. **Workloads.** "Use tcai-ops to show the memory, CPU and restarts of all workloads in `<account>` in the last 30 minutes." Compare the top one with its monitoring page in the TKE console: memory without cache, CPU, and the restart count.
2. **Pods.** "Now show the pods of `<workload>`." Compare one pod with the console.
3. **Nodes.** "Show the nodes of cluster `<cluster>`." Compare one. Note what `ready` shows for a healthy node, and `abnormal` for a healthy workload: Tencent doesn't document the values.
4. **Node scripts.** "Call `tke.DescribeClusterInstances` for `<cluster>`." `UserScript` and `PreStartUserScript` must be empty, missing or `[removed]`.
5. **Events.** "Is event storage on for `<cluster>`? Call `tke.DescribeLogSwitches`." Why a pod restarted, such as OOMKilled, is only in the cluster events.

If event storage is on, add its topic to `services.json`, so that Claude can search the events. Check the field names against a line in the CLS console:

```json
"cluster-events": {
  "account": "dt",
  "topicId": "<topic ID>",
  "sharesTraceId": false,
  "fields": { "traceId": "", "level": "event.type", "message": "event.message" }
}
```

If it is off, ask a cluster admin. TCAI Ops can't turn it on. Without it, Kubernetes keeps events for about an hour.

## 10. Live test of alarms, events and node pools

1. **Search tool.** "Use the tcai-ops search tool to find actions for alarms." It must name `cls.DescribeAlertRecordHistory` and `monitor.DescribeAlarmHistories`.
2. **Alarms.** "Which alarms fired in `<account>` in the last 24 hours?" Compare one from CLS and one from monitoring with the console.
3. **Log machines.** "Which machines in `<account>` stopped sending logs?" Compare with the machine groups in the CLS console.
4. **Log fields.** "Which fields of the topic of `<service>` can be searched?" Compare with the index settings in the CLS console. `Tokenizer` shows as `[removed]`, which is expected.
5. **Events and metrics.** "Which product events did `<account>` have in the last 7 days, and which metrics does the `QCE/TKE2` namespace have?"
6. **Node pools.** "Is a node pool of `<cluster>` at its maximum size?" `UserScript` and `PreStartUserScript` must be empty, missing or `[removed]`.

## 11. Live test of APM

These need an account whose services report to APM.

1. **APM systems.** "Which APM systems does `<account>` have?" `Token` must be empty, missing or `[removed]`. No systems means that the account doesn't use APM, or has it in another region.
2. **Services.** "Which services in APM are slowest in the last 30 minutes?" Compare one with the APM console.
3. **One request.** Take a trace ID from the APM console and ask: "Show the spans of trace `<trace ID>`." Then ask Claude to search the same ID in the logs. If the logs don't have it, APM and the logs use different trace IDs.
4. **No leaks.** Read the span tags, such as `db.statement` and the URLs. There must be no real identifier, password, token or key.

## Known gaps

Masking works by patterns and field names, so some values can still show. For the ones marked *, listing the field that holds the value under `"mask"` in the service map covers it.

- A password or token written in free text, with no field name and no recognisable shape, is not removed.*
- An unquoted secret in text is removed up to the next space, or up to a comma or `&` followed by what looks like another field. It also ends where the log's own layout ends it: at a tab, at the closing bracket around the field, and at `|` or `;` when the line uses them for columns. The rest of a password such as `a b`, `a,b=c` or `a|b|c` stays.*
- When the layout isn't clear, more is removed than the value. `token=abc,POST,500` loses `POST,500`, because the comma could be part of the secret. So does a single `|` or `;` without spaces.
- A masked value in text, such as a name or address, ends at the end of its line, at a tab or `|`, at the closing bracket around the field, or before the next field. It also ends at `-` or `;` before a log level or a word in lower case. Before a capital letter it goes on, because addresses are written as `Jl. Mawar 5 - Jakarta`, so in `customerName=Budi - Order failed` the message goes too.
- A dotted field under `"mask"`, such as `customer.name`, is also found in `Customer(name=...)`, but not in `CustomerDto(name=...)`. List `CustomerDto.name` as well.
- Phone numbers with separators other than spaces, dashes, dots and brackets are not masked. Neither are `81.234.567.890` and `62.812.345.678`, which could be an IP address or an amount. With `0` or `+62` in front they are masked.*
- Some phone numbers look like log columns and are not masked: with spaces and no `0` or `+62` in front, those with unusual groups (`81234567 890`, `6221 1234 5678`) or right after a number from 100 to 599, such as an HTTP status. Neither are landlines starting with `62` that end in `000`, landlines of 9 digits, and numbers after a date that could be the time (`20261223 081234 567890`).*
- Some ordinary numbers are masked, because they could be a phone number or NIK: those of 9 to 12 digits starting with `8`, of 10 to 12 digits starting with `02` to `09`, and amounts such as `62475350125`. So are columns such as `8123 456 120` or four numbers of four digits, and 16-digit timestamps. In the service's own trace ID field, only a value that is a phone number as a whole is masked.
- SQL can return an identifier in pieces, such as `substr(msisdn,1,6), substr(msisdn,7)`, which no pattern finds. This stays allowed, because the guard prevents mistakes, not a hostile agent.* SQL that names a field under `"mask"` is refused.
- SQL that returns a whole object under another name can show a secret inside it: after `select api as x`, the secret `api.key` is only `x.key`.* With `api.key` under `"mask"`, SQL that names `api` is refused.
- In text, the last field name before a bracket counts as the one it belongs to. `calling api: timeout {"key":"order-1"}` loses `order-1`, as if it were `api.key`.
- In text that isn't valid JSON, a field written as `{name=password, value=x}` is only recognised when the name comes before the value.*
- A name or address in an APM span is not hidden, and `"mask"` can't cover it, because the service map lists log topics only.
- A script stuck inside one built-in call on a huge sparse array can't be stopped at 60 seconds. Restart Claude Code.
- Stand-ins from an earlier Claude Code session are refused. Rerun the query that showed them.

## Without Bun

One executable does everything, if the laptop allows unsigned programs. On the Mac:

```sh
bun run build-exe --target=bun-windows-x64
```

Copy `dist/tcai-ops.exe` to `%USERPROFILE%\tcai-ops\` on the laptop, then:

```powershell
$exe = "$HOME\tcai-ops\tcai-ops.exe"
Unblock-File $exe
& $exe save-key dt
& $exe save-key api
& $exe save-key ess
& $exe draft-map
claude mcp add --scope user tcai-ops -- $exe
```

Do steps 5, 8 and 9 and the `services.json` part of step 7 as above. The tests need Bun, so they can't run on the laptop on this route.
