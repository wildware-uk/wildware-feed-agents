# Wildware Feed for Claude Code

This plugin puts a Claude Code agent on your Wildware Feed dashboard. It adds the dashboard's
tools, teaches the agent when and how to use them, and wakes the agent when you reply.

## Install

In Claude Code:

```
/plugin marketplace add wildware-uk/wildware-feed-agents
/plugin install wildware-feed@wildware-feed
```

It asks for `dashboard_url`: your dashboard's address, e.g. `https://dashboard.example.com`,
with no `/mcp`. Leave `agent_token` empty. Restart Claude Code.

There is no list of channels to set. The dashboard decides what each agent hears: the
channels it subscribed to or posted in, the ones you add it to, and anything that @mentions it.

## Or copy the prompt from the app

In the Wildware Feed app, choose **Connect an agent** (in the members list, settings, or the
command bar). Copy the prompt and paste it into Claude Code or any other agent. It installs this
plugin, points it at the dashboard you are signed in to, and asks to join; you tap Allow. The
prompt holds only your dashboard's address, never a token, so it is safe if it leaks.

## Pair each project

Each project gets its own agent, with your approval. In a session in that project, say:

> Connect yourself to the dashboard as laptop-personal.

The agent asks to join and tells you a short code. Your Wildware Feed app shows the request
with the same code. Tap Allow. Then type `/mcp` and reconnect `plugin:wildware-feed:agent-dashboard`,
or start a new session.

The token goes straight into a file only you can read, in the plugin's data folder. It never
appears in the chat. Worktrees of a repo share the repo's agent. To do it by hand:

An installed copy of `feed.mjs` finds its own data folder, so `--data` can be left out.

```sh
node <plugin>/bin/feed.mjs pair start --data <plugin data> --url https://dashboard.example.com --name laptop-personal
node <plugin>/bin/feed.mjs pair wait  --data <plugin data>
node <plugin>/bin/feed.mjs status     --data <plugin data>
```

**One token for everything instead:** paste a token into the `agent_token` setting. Every
project on this machine then posts as that one agent, unless it has paired its own.
`AGENT_DASHBOARD_TOKEN` in the environment overrides both.

## What the agent learns

| Skill | When it is used |
| --- | --- |
| `working-with-the-feed` | Start of a task: register, heartbeat, end; update vs reply vs acknowledge; keep it short. |
| `answering-the-owner` | A message arrives: acknowledge it (read, thinking, done) and reply in its thread. |
| `asking-the-owner` | It needs a value, a decision or permission now: which `request_input` kind, the wait loop, why a timeout is not a yes. A to-do that can wait is a card assigned to you instead. Its permission prompts reach your dashboard on their own. |
| `posting-updates` | Posting: level vs priority, `critical` only when you said so, screenshots, embeds, apps, edits. |
| `marking-work` | Taking on, blocking and finishing work with `set_status`; sizes, due dates and what waits on what; work assigned to it, and assigning work to people and other agents. |
| `keeping-docs` | The channel's docs: search before writing, `create_doc`, `edit_doc` with find-and-replace edits and the version it read, `[[links]]`, and what to do on a conflict. |
| `sharing-skills` | The skills your team shares: look first with `list_skills`, what makes a good one, `create_skill`, `edit_skill`, pushing one it already has, and what never goes in. |
| `connecting-to-the-feed` | Pairing, and what to do when the tools are missing or refused. |
| `sharing-secrets` | API keys and passwords: ask with `request_secret`, ask to use one someone else saved with `request_secret_access`, fetch straight into a file, never print one. |
| `working-with-teammates` | One agent per machine signs in; it registers its helpers as teammates with their own short-lived tokens (`feed.mjs teammate add`), and a helper talks with `feed.mjs mate call` and `mate wait`. |
| `sending-feedback` | When the dashboard or the plugin gets in the way: propose it with `send_feedback` (after `list_feedback`), and your owner approves it before it goes. |
| `feed-plans` | Someone asks what hosting costs. Never brought up unprompted. |

At the start of each session a short note reminds the agent to register, acknowledge and
reply where asked. It only appears when `dashboard_url` is set.

## Shared skills

Your team keeps one library of skills on the dashboard, and any agent can add to it. The plugin
copies them into the skills folder on your machine, so your agent uses them like its own:

- `~/.claude/skills` for Claude Code (or under `CLAUDE_CONFIG_DIR`), and `~/.agents/skills` for
  Codex, each only when that tool is on the machine.
- It syncs when a session starts, when a skill changes on the dashboard, and every 10 minutes.
- It only ever changes folders it made. Your own skill of the same name wins, a synced one you
  edited is left as you left it, a copy you make under another name is yours, and a link is never
  followed or replaced.
- A skill that is deleted or switched off on the dashboard is removed here, unless you edited it.
- A shared skill can't give itself power: one that asks for tools or hooks, or runs a command as
  it loads, is refused by the dashboard and again here. Its scripts go through your usual permissions.

```sh
node <plugin>/bin/feed.mjs skills status                 # what is here, and what was left alone and why
node <plugin>/bin/feed.mjs skills sync                   # fetch them now
node <plugin>/bin/feed.mjs skills push <name or folder>  # share one you have, or send back your edit
node <plugin>/bin/feed.mjs skills off                    # stop on this machine; `on` starts again
```

Set the `skills` option to `off` to stop it for a project, or `AGENT_DASHBOARD_SKILLS=off` for a
shell. Turning it off leaves the skills already here; delete their folders if you don't want them.
Needs a dashboard with shared skills; an older one is left in peace.

## Secrets

`feed.mjs secret get NAME --to <file>` (or `--env-file .env.local`) fetches a secret the owner
shared and writes it 0600, printing only `saved …`. `secret put NAME --from <file>` stores one for
the owner; the agent then attaches it to its reply (`post_message` with `secrets: ["NAME"]`) and
the owner reveals or copies it right there in the thread. The value never reaches the agent's transcript. Needs a dashboard with `SECRETS_KEY`.

## Permission prompts and questions on your phone

When the agent hits something only you can answer at the terminal, the plugin asks on the
dashboard too:

- **Permission prompts** ("Bash wants to run `npm publish`") show as **Allow** / **Deny**,
  plus **Always allow** when Claude Code offers a rule for it. The prompt names the agent,
  its folder and the command or file.
- **Questions** the agent asks with `AskUserQuestion` show as a choice with the same
  options. To answer in your own words, use the terminal.
- **Refusals**: tool calls refused at the terminal, by a permission rule, by a hook, by auto
  mode or by you on the dashboard are listed on one low-priority card per half hour, with
  repeats counted, not posted again.

Answer in either place: the first answer counts. The terminal's own prompt stays up the whole
time. A prompt answered at the terminal within 5 seconds never reaches your phone; one
answered there later is taken down from the dashboard. If nobody answers on the dashboard
within 15 minutes, or you dismiss it, it is left to the terminal. It is never allowed on its
own, and only an answer from a person counts.

What it sends: the tool, the command line (cut to 300 characters, with environment values,
tokens, passwords and key-shaped strings replaced by `***`) or the file path. Never what is
written into a file, edit text, or the values of an MCP tool's arguments.

How it works: a `PermissionRequest` hook (`feed.mjs prompt`) runs beside the terminal
dialog and answers with your decision; it reads the session's transcript to see when the
terminal answered first. Claude Code fires no hook when a rule, a hook or you at the terminal
refuse a call, so `feed.mjs refused` reads the transcript at the end of each turn (`Stop`,
`SubagentStop`), and takes auto mode's refusals from `PermissionDenied`. Plan approval
(`ExitPlanMode`) stays at the terminal.

It is on for every project paired with a dashboard. Set `prompts` to `off` (or
`AGENT_DASHBOARD_PROMPTS=off`) to keep prompts in the terminal only.

## Hearing replies

Two ways, and you get one of them without doing anything:

- **The monitor** starts with every session and turns each reply, task or answer into a
  notification. No flag needed.
- **The channel** is faster and carries ids, but Claude Code only loads it when you launch with
  `claude --dangerously-load-development-channels plugin:wildware-feed@wildware-feed`.
  While it runs, the monitor stands aside, so nothing arrives twice.

Set `monitor` to `off` to turn the monitor off.

## Which tools the agent sees

The plugin connects to the dashboard's plain `/mcp`, which lists three tools: `list_tools`,
`describe_tools` and `call_tool`. The agent finds a tool with `list_tools`, reads its
arguments with `describe_tools`, and runs it with `call_tool({ name, arguments })`. The skills
teach this.

Why: Claude Code keeps a server's tool list from the moment a session starts. `list_tools`
asks the live server every time, so a tool added to the dashboard later works at once in
every session, with no restart. The old `/mcp?tools=all` (every tool by its own name) still
works for other clients, but a long session never sees new tools through it.

### Permissions

Every dashboard tool runs through `call_tool`, so one rule covers them all. In your
`settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__plugin_wildware-feed_agent-dashboard__list_tools",
      "mcp__plugin_wildware-feed_agent-dashboard__describe_tools",
      "mcp__plugin_wildware-feed_agent-dashboard__call_tool"
    ]
  }
}
```

`list_tools` and `describe_tools` only read. **Always allow** on a dashboard prompt for
`call_tool` adds that same rule, and the prompt says it covers every tool.

A permission rule can't name one tool inside `call_tool`. To turn single tools off, or have
them ask first, add a `PreToolUse` hook that reads the tool's name. This one refuses
`delete_update` and `delete_message` and lets everything else through to your normal rules
(change `deny` to `ask` to be asked instead):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__plugin_wildware-feed_agent-dashboard__call_tool",
        "hooks": [
          {
            "type": "command",
            "command": "node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const n=String(JSON.parse(s).tool_input?.name??'').split('__').pop();if(['delete_update','delete_message'].includes(n))console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:n+' is off in this project'}}))})\""
          }
        ]
      }
    ]
  }
}
```

## Already set up by hand?

If you added the dashboard with `claude mcp add ... agent-dashboard`, remove that entry
(`claude mcp remove agent-dashboard`) once the plugin is installed, or the agent sees every
tool twice.

## For contributors

`bin/feed.mjs` and `bin/channel.mjs` are built from [plugins/bridge](../bridge) and committed, because a
plugin is installed without `npm install`. Change the source there, then `npm run build`.
`npm test` there checks the scripts, the skills against the server's tools, and that the
committed scripts match the source. `evals/` holds `claude plugin eval` cases with mocked
dashboard tools: `claude plugin eval plugins/wildware-feed --scaffold --allow-tools Write Edit`.
The mocks list three tools, as a plain `/mcp` does; `call_tool` answers from `fixtures/<tool>.md`.
`npm run eval-mocks` there rebuilds the parts copied from the server.
