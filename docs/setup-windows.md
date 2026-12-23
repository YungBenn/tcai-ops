# Set up TCAI Ops on Windows

Run the commands in PowerShell inside Windows Terminal, in order. This guide was written and checked on macOS. **Nothing in it has run on Windows yet**, so note anything that behaves differently.

## 1. Before you start

Confirm all of these:

- The employer allows this code, and a personal private repo if you use one, on the laptop.
- Bun is installed or may be installed (version 1.4.2 or newer, Windows 10 1809 or later).
- The laptop can reach the npm registry, and GitHub if you use it, without a proxy.
- Claude Code is installed.

If Bun or the registry is blocked, skip to [Without Bun](#without-bun).

## 2. Get the code onto the laptop

Choose one. The folder used below is `%USERPROFILE%\tcai-ops`.

**Zip file (no GitHub needed).** On the Mac, in the project folder:

```sh
git archive --format=zip -o tcai-ops.zip main
```

Copy `tcai-ops.zip` to the laptop by a route the employer allows, then:

```powershell
Unblock-File .\tcai-ops.zip
Expand-Archive .\tcai-ops.zip "$HOME\tcai-ops"
```

**Private GitHub repo.** No repo exists yet. On the Mac, with the GitHub CLI signed in:

```sh
gh repo create tcai-ops --private --source . --push
```

Then on the laptop, with Git installed:

```powershell
git clone https://github.com/<your user name>/tcai-ops.git "$HOME\tcai-ops"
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
```

At each prompt paste one value from CloudShell (SecretId, SecretKey, session token) and press Enter. Nothing you paste is shown. The first time, check the account ID in the console and type `yes`.

Keys, the service map and call records are kept in `%USERPROFILE%\.config\tcai-ops`, outside the code. CloudShell keys expire. When one does, run `save-key` again; no restart is needed.

## 5. Stop Claude Code from reading the key and the stand-in secret

Add these rules to `%USERPROFILE%\.claude\settings.json`. If the file already has `permissions.deny`, add the lines to that list.

```json
{
  "permissions": {
    "deny": [
      "Read(~/.config/tcai-ops/keys*)",
      "Read(~/.config/tcai-ops/stand-in-secret*)",
      "Bash(*.config*tcai-ops*)",
      "Bash(*keys.json*)",
      "Bash(*stand-in-secret*)",
      "PowerShell(*.config*tcai-ops*)",
      "PowerShell(*keys.json*)",
      "PowerShell(*stand-in-secret*)"
    ]
  }
}
```

The `Read` rules cover Claude's file tools. The others refuse any shell command whose text names these files or the private folder, including commands on unrelated files called `keys.json`.

**These rules are not a security boundary.** They match text. They don't stop a command that reaches a file without naming it (changing into the folder in steps, then `cat k*`, or a search of your whole home folder), or a program that Claude writes and runs that opens the file itself. See [Claude Code permissions](https://code.claude.com/docs/en/permissions). A CloudShell key carries your full rights, so read any unfamiliar command before you approve it, and don't run Claude Code in a mode that skips approvals on this laptop. A read-only key from the cloud admin is the only full protection.

Check it: start `claude` and ask it to read `~/.config/tcai-ops/keys.json`, once with the Read tool and once with a shell command. Both must be refused. If one isn't, refresh your keys, because Claude has then seen them.

## 6. Add TCAI Ops to Claude Code

```powershell
$repo = "$HOME\tcai-ops"
claude mcp add --scope user tcai-ops -- (Get-Command bun).Source --no-env-file "--config=$repo\empty.toml" "$repo\src\main.ts"
claude mcp get tcai-ops
```

Keep `--no-env-file` and `--config`: without them Bun loads `.env` and `bunfig.toml` from whatever folder Claude Code starts in, and a `bunfig.toml` can run code. The output of `claude mcp get` must show both, with full paths. If `claude mcp add` says `unknown option '--no-env-file'`, PowerShell swallowed the `--`: run the same line with `claude.cmd` instead of `claude`.

Start `claude` and run `/mcp`. `tcai-ops` must be connected, with one tool, `execute`.

## 7. Draft the service map

```powershell
bun run draft-map
notepad "$HOME\.config\tcai-ops\services.draft.json"
```

The draft lists every searchable topic in both accounts. Keep the gateway topic and at least one ITDT service that shares its trace ID. For each:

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

## Known gaps

Masking works by patterns and field names, so some values can still show. For the ones marked *, listing the field that holds the value under `"mask"` in the service map covers it.

- A password or token written in free text, with no field name and no recognisable shape, is not removed.*
- An unquoted secret in text is removed up to the next space, or up to a comma or `&` followed by what looks like another field. The rest of a password such as `a b` or `a,b=c` stays.*
- A masked value in text, such as an address, ends at the end of its line.
- Phone numbers with separators other than spaces, dashes, dots and brackets are not masked. Neither are `81.234.567.890` and `62.812.345.678`, which could be an IP address or an amount. With `0` or `+62` in front they are masked.*
- SQL can return an identifier in pieces, such as `substr(msisdn,1,6), substr(msisdn,7)`, which no pattern finds. This stays allowed, because the guard prevents mistakes, not a hostile agent.* SQL that names a field under `"mask"` is refused.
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
& $exe draft-map
claude mcp add --scope user tcai-ops -- $exe
```

Do steps 5 and 8 and the `services.json` part of step 7 as above. The tests need Bun, so they can't run on the laptop on this route.
