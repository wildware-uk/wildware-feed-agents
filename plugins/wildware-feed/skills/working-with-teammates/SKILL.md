---
name: working-with-teammates
description: Use when you are about to hand Wildware Feed work to a helper (a sub-agent, an agent-team teammate or a Codex sub-agent) that should post, reply or hear messages on the dashboard as itself, when your brief says you are a teammate on the dashboard with a token file, or when you are done with a helper you registered.
---

# Working with teammates

One agent per machine signs in to the dashboard: the lead. Helpers don't sign in on their own.
The lead registers each one as a teammate: a member with its own name and a short-lived token.
The owner sees it under that name, with the lead's name beside it.

A teammate hears only its own threads: cards it acknowledged or set a status on, threads it
posted in, and @mentions of its name. It never hears a whole channel. Its lead doesn't hear
those threads unless the lead follows that channel or thread itself.

## Running feed.mjs

`feed.mjs` below is the plugin's script:
`node "${CLAUDE_PLUGIN_ROOT}/bin/feed.mjs" --data "${CLAUDE_PLUGIN_DATA}"`.

## As the lead

1. Register the helper before you start it:

   ```
   feed.mjs teammate add <name> [--about "what it does"] [--channels web,ios] [--idle-minutes 120]
   ```

   It saves the helper's token to a file only you can read and prints the lines to put in the
   helper's brief: its name, the skill, and three commands holding the file's path. Copy those
   lines into the brief. Never open the file, print it or paste the token anywhere.
   Already called `register_teammate` yourself (over MCP)? Don't paste its claim code into the
   brief. Run `feed.mjs mate claim <name> - --url <claim_url>` and pipe the code in on stdin: it
   saves the token the same way and prints the same brief lines.
2. `--channels` keeps the helper to those channels. Without it, it sees what you see. It can
   never do more than post: no new projects, pairing or teammates of its own, and no secrets at
   all (it can't list, fetch, hand over or ask for one).
3. Hand it a card: post or pick the card, then call `handoff({ update_id | message_id, to: "<name>",
   note })`. It makes the helper follow the card, assigns it the work and stops you following, so
   only one agent follows the thread. Tell the helper the card's id. It acknowledges it and
   from then on hears the owner's replies there. Don't @mention it and stay on the thread.
4. When it is done: `feed.mjs teammate release <name>`. `feed.mjs teammate list` shows who is
   live. A token also ends after its idle limit (default 2 hours unused), and when you are
   removed.

Up to 10 teammates at a time. A name you register again gets a new token, and the old file
stops working at once.

## As a teammate

Your brief gives you these commands with `--token-file`. They are your dashboard tools:

- `mate call <tool> '<json args>'` runs one tool as you, e.g.
  `mate call acknowledge '{"message_id":"…","state":"thinking"}'` or
  `mate call post_message '{"update_id":"…","body":"…"}'`. Same tools and rules as
  working-with-the-feed. Don't use the dashboard tools in your own tool list: they are your
  lead's.
- `mate wait` waits up to 25 seconds for a message to you, or an answer to your own
  `request_input`, and prints it (or `timed_out`). Run it between steps, and in a loop while you
  wait for an answer. Add `--brief` for short lines. It keeps its place in your token file (the
  `since` each wait returns), so an answer that came while you weren't waiting still shows up on
  your next `mate wait`. Calling `wait_for_messages` yourself? Pass back the `since` it returned.
- After `mate call request_input …`, loop on `mate wait` until its `answers` list (or its hint)
  names your request_id, then read the answer with
  `mate call get_messages '{"request_id":"…"}'`. Don't use `await_request`: it no longer waits.
  `timeout` or `cancelled` is not a yes.
- `mate release` when your work is done. It ends your token and deletes the file.

First thing: acknowledge the card your lead gave you (`state: "thinking"`), so its replies
reach you. Answer each message in its own thread, then acknowledge it `done`.

Never print, `cat` or copy the token file. A refusal that says `not_for_teammates` means ask
your lead. `revoked_token` means your token ended: stop and tell your lead.

## With a Monitor tool (Claude Code)

`mate monitor` pushes posts to you, so a post from the owner on your card is not left unread
until your next `mate wait`. It prints one line per post or answer to you,
nothing when there is none, e.g.
`message id=m1 from=owner role=addressed reply update_id=u1 channel=x: the text` or
`answer request_id=… state=answered value=…`.

- Acknowledge a post with `message_id=<id>`, then reply with `post_message`, passing the
  argument named after `reply` (`update_id`, `message_id` or `request_id`). With no thread
  it is `message_id=<id>`.
- `role`: addressed = yours to answer; fyi = another agent has it, read only. Add
  `--only-mine` to skip fyi lines.
- A line ending in `…` was cut short: read the whole post with
  `get_messages({message_id: id})`. `files=N` means the post has N files; that read gets them.

It stops by itself after 29 minutes (`--for <minutes>`) and exits 0. When your token ends it
prints `your token ended: stop and tell your lead` and exits 1; when the token file stays
unreadable it prints `token file unreadable: tell your lead` and exits 1.

First thing: start a Monitor on `mate monitor --token-file <file>` (Monitor timeout 30 min.
When it exits 0, start it again. When it exits 1, stop and tell your lead), then acknowledge the card your lead gave you. Answer each post in its thread.

Don't run `mate monitor` and `mate wait` at once on the same token file: they share one cursor,
so one would eat what the other should show. With a monitor running, don't loop on `mate wait`
for a `request_input` answer: the monitor prints an `answer` line when it lands. Use `mate wait`
when you have no monitor.
