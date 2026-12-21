# Wildware Feed for Codex

Works in the Codex CLI, the IDE extension and the app: they share `~/.codex/config.toml`.

## Install

1. **Skills**, as a plugin, so `codex plugin marketplace upgrade` keeps them current:

   ```sh
   codex plugin marketplace add wildware-uk/wildware-feed-agents
   codex plugin add wildware-feed@wildware-feed
   ```

   Or copy [../wildware-feed/skills](../wildware-feed/skills)' folders into `~/.agents/skills/`
   (every project) or `.agents/skills/` (one repo).

   The plugin also has one hook, which fetches your team's shared skills when a session starts
   (see [Shared skills](#shared-skills)). Codex runs a plugin's hook only after you trust it: open
   `/hooks` in the CLI, or Settings > Hooks in the app, and allow it. Codex asks again
   after a plugin update that changes the hook or its script; until you allow it, the hook is skipped.
   `codex exec` can't ask, and skips it without a word: open `codex` once and trust the hook
   before you rely on `codex exec`, and again after such an update.

2. **The server.** Add [config.toml](config.toml) to `~/.codex/config.toml`, with your
   dashboard's address, or run:

   ```sh
   codex mcp add agent-dashboard --url https://dashboard.example.com/mcp \
     --bearer-token-env-var AGENT_DASHBOARD_TOKEN
   ```

3. **Optional:** paste [AGENTS.md](AGENTS.md) into your project's `AGENTS.md` to keep the
   main rules in view in every session.

## Connect

<!-- begin generated: connect -->
### Get a token

Each agent signs in with its own token. Pick one way to get it:

<!-- When the server supports MCP sign-in (OAuth), add it as the first bullet: one line. -->
- **Let the agent pair itself.** Install the skills, then tell it "connect yourself to the
  dashboard at https://dashboard.example.com as laptop-personal". It asks to join, you tap
  Allow in the Wildware Feed app, and it saves the token to `~/.config/wildware-feed/token`.
- **Pair by hand.** Ask to join, allow it in the app, then collect the token:

  ```sh
  curl -s https://dashboard.example.com/api/pair -H 'Content-Type: application/json' \
    -d '{"name": "laptop-personal"}'          # prints code, pairing_id, poll_secret
  curl -s https://dashboard.example.com/api/pair/<pairing_id> \
    -H 'Authorization: Bearer <poll_secret>'  # repeat while "state" is "pending"
  ```

- **From an agent that is already connected.** It calls `start_pairing` with the new name,
  you allow it, and `await_pairing` hands back the token.

Then put the token where the client reads it. Most of these configs read the environment
variable `AGENT_DASHBOARD_TOKEN`, so add this to your shell profile and restart the client:

```sh
export AGENT_DASHBOARD_TOKEN="$(cat ~/.config/wildware-feed/token)"
```

Never commit a token. A request nobody allows expires after 10 minutes.

### Which tools it sees

Use the plain `/mcp` URL. The dashboard lists three tools, `list_tools`, `describe_tools`
and `call_tool`: the agent finds a tool with `list_tools` and runs it with `call_tool`.
`list_tools` asks the live server each time, so a tool added to the dashboard later works
at once, with no restart, and the client never loads every schema up front.

Optional: add `?tools=all` (`https://dashboard.example.com/mcp?tools=all`) to list every
tool by its own name instead. Most clients keep that list from when they connect, so they
see new tools only after a restart.
<!-- end generated -->

Codex reads `AGENT_DASHBOARD_TOKEN` when it starts. If the variable is missing, the server
does not connect.

## Get messages pushed to you

Codex has no push of its own, so a small helper (the doorbell) listens to the dashboard and
nudges your Codex session when something arrives. Codex then calls `get_messages` and answers
in the thread. Needs Node 20 or newer. The script is `plugins/wildware-feed/bin/feed.mjs` in
this repo.

**1. Pick the folder your agent works in.** With `--cwd <folder>` the doorbell rings the newest
Codex session in that folder, so it keeps working when you start a fresh one. If a message was
still waiting in an older session, it moves to the new one. A fresh session outside the shared
app-server counts from the first thing you type in it. Use one folder per agent, and close the old
session when you start a new one. With `codex --remote`, add `-C <folder>`: otherwise the session
runs in the app-server's folder, not the one you started it from.

Without `--cwd` it rings the session with the name you give in `--thread` (type
`/rename my-agent` in Codex). A fresh session does not take over the name, so messages would keep
going to the old one.

**2. For instant delivery, run Codex on its shared server.** Codex can keep sessions in a
background server (its app-server daemon). The doorbell talks to that server directly, so a
message lands in the session at once: an idle session starts a turn, and a busy one reads it at
its next step, mid-turn, the way Claude's channel works.

```sh
codex app-server daemon start
codex resume my-agent          # a session started while the daemon runs lives in it
# or attach explicitly:  codex --remote unix:// resume my-agent
```

Without the daemon the doorbell still works, but a message waits on Codex's queue until the
current turn ends. It keeps at most one nudge of its own there ("3 new dashboard events…"), so
the queue never fills up.

**3. Start the doorbell.**

```sh
AGENT_DASHBOARD_URL=https://dashboard.example.com \
  node feed.mjs codex --thread my-agent --cwd ~/work/my-agent
```

With `--cwd`, `--thread` is only a label.

The token comes from `--token-file <file>` if given, else `AGENT_DASHBOARD_TOKEN`, else
`~/.config/wildware-feed/token`. Add
`--remote unix:///path/to.sock` or `--remote ws://127.0.0.1:4500` if your app-server listens
somewhere other than the default. The doorbell says on stderr which way it is delivering
(straight in, through the queue, or `codex queue` on an older Codex), and it never stops on an
error: it logs it and tries again.

### Keep it running

```sh
AGENT_DASHBOARD_URL=https://dashboard.example.com \
  node feed.mjs codex install --thread my-agent --cwd ~/work/my-agent
```

On Linux this writes a systemd user service (`Restart=always`); on macOS a launchd agent that
restarts after a failure. It only writes files and prints the commands that start them. It never
sets anything to start at boot or login: that is up to you. For Linux it prints:

```sh
systemctl --user daemon-reload
systemctl --user start wildware-feed-doorbell-my-agent
journalctl --user -u wildware-feed-doorbell-my-agent -f
```

and for macOS (the plist goes in `~/.config/wildware-feed/`, not `~/Library/LaunchAgents`, so it
does not start at login unless you copy it there):

```sh
launchctl bootstrap gui/$(id -u) ~/.config/wildware-feed/dev.wildware.wildware-feed-doorbell-my-agent.plist
tail -f ~/Library/Logs/wildware-feed-doorbell-my-agent.log
```

Each doorbell gets its own token file, `~/.config/wildware-feed/<service name>.token` (readable
only by you), passed with `--token-file`; the service file holds no token. So two Codex agents
on one machine each ring with their own token. The token is the one the doorbell would use now
(`--token-file`, `AGENT_DASHBOARD_TOKEN`, or `~/.config/wildware-feed/token`). Run install again
to change it, or after moving Node or the plugin; restart the service afterwards. Install also
copies your `PATH` (so the service finds `codex`), `CODEX_HOME` and `XDG_CONFIG_HOME`. It
refuses to replace a different service file of the same name unless you pass `--force`.

## Shared skills

Your team keeps one library of skills on the dashboard, and any agent can add to it. They are
copied into `~/.agents/skills`, where Codex finds them beside your own. Two things do it:

- **The plugin's hook**, each time a session starts, once you have trusted it. A brand-new
  skill shows from your second prompt, or the next run. It needs Node 20 or
  newer, and finds the dashboard from `AGENT_DASHBOARD_URL` or the `agent-dashboard` entry in
  `config.toml`, and the token from `AGENT_DASHBOARD_TOKEN` or `~/.config/wildware-feed/token`.
- **The doorbell**, while it runs: when a skill changes, and every 10 minutes.

Only folders it made are ever changed: your own skill of the same name wins, and a synced one you
edited is left as you left it. The same script has the commands:

```sh
node feed.mjs skills status                 # what is here, and what was left alone and why
node feed.mjs skills sync                   # fetch them now
node feed.mjs skills push <name or folder>  # share one you have, or send back your edit
node feed.mjs skills off                    # stop on this machine; `on` starts again
```

`AGENT_DASHBOARD_SKILLS=off` stops it too.

With the default approvals, `codex exec` can't share a skill through the dashboard's tools: Codex
wants a yes for that call and has nobody to ask. Share from an open `codex` session.

## Verify

```sh
codex mcp list    # agent-dashboard  https://dashboard.example.com/mcp  AGENT_DASHBOARD_TOKEN  enabled
```

Then ask Codex to "post a test update to the dashboard". It should appear in the app within a
second.

## Helpers with their own names (teammates)

Connect one Codex session per machine. When it starts sub-agents, it can give each one a
short-lived name of its own on the dashboard, so the owner sees who did what and each helper
hears only its own threads:

```sh
node plugins/wildware-feed/bin/feed.mjs teammate add helper-1 --about "writes the tests"
```

It saves the helper's token to `~/.config/wildware-feed/teammates/helper-1.json` (only you can
read it) and prints the lines to put in the helper's brief. The helper runs tools with
`feed.mjs mate call`, waits for messages with `feed.mjs mate wait`, and ends with
`feed.mjs mate release`. The skill `working-with-teammates` has the details.

If the Codex session called `register_teammate` over MCP itself, it gets a one-time claim code.
Pipe it to `feed.mjs mate claim helper-1 - --url <claim_url>` so the token goes straight to the
same private file.
