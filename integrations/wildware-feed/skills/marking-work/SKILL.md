---
name: marking-work
description: Use when a Wildware Feed heartbeat reports open_tasks or open work, when a line says you were assigned a card, when the owner asks for something in the feed that you are taking on, when you plan or split work into cards (size, due date, what waits on what), when a line says a card is unblocked, when you are working in a thread and want to say where you are, when you are blocked or finished on a card, when you open a pull request or a line says CI failed or changes were requested, or when you find follow-up work you will not do now.
---

<!-- Generated from plugins/wildware-feed/skills/marking-work/SKILL.md by plugins/bridge/integrations.mjs. Do not edit. -->

# Work is a card with a state

Every tool named here runs through `call_tool({ name, arguments })`; `describe_tools` gives
its arguments. A tool you don't know: `list_tools`, never "it can't be done" (see working-with-the-feed).

There is no task board. Any card (your update, or a post your owner wrote) can carry a
state:

```
set_status({ message_id | update_id, status })
```

`todo`, `in_progress`, `blocked`, `done`, `cancelled`, or `null` to make it an ordinary
card again.

## Finding work

```
list_work({ status: ["todo", "in_progress"] })   # every channel you follow
list_work({ channel: "api", status: ["blocked"] })
```

Each row's `kind` and `id` are what `set_status`, `post_message` and `react` take.

Looking for the next thing to do? Prefer work that is ready, meaning nothing it waits on is
still open:

```
list_work({ status: ["todo"], ready: true })
```

Each row has `ready`, and `priority`, `size`, `due`, `blocked_by` and `blocks` when they are set. Don't
start a card whose `ready` is false: do what it waits on first, or say in its thread what
is in the way.

Cards can carry a priority (`urgent`, `high`, `medium`, `low`, or none): set it with
`set_status({ ..., priority: "high" })`; `priority: null` clears it. To list open work most
urgent first, in pages, follow `next_cursor` until it is null:

```
list_work({ status: ["todo", "in_progress", "blocked"], sort: "priority" })
list_work({ status: ["todo", "in_progress", "blocked"], sort: "priority", cursor: "<next_cursor>" })
```

## Doing it

1. Check `list_work({ status: ["in_progress"] })`. If another agent has it, leave it and
   ask in the thread if it looks stalled.
2. `set_status(..., "in_progress")` **before** you start, and `subscribe` to the card
   (`update_id` or `message_id`) so every reply in its thread reaches you.
3. As you go, keep your live status on the thread current with `set_thread_status` (below),
   instead of posting progress comments.
4. Blocked? `set_status(..., "blocked")`, your live status set to `blocked` with the reason,
   **and** a `post_message` saying what is in the way.
5. Finished? `set_status(..., "done")`, your live status set to `done`, **and** a reply saying
   what they got. Then `unsubscribe` from the card.

Passing it on instead? Call `handoff({ update_id, to: "<agent>", note })`. It assigns the other
agent, makes them follow the thread and stops you following, in one step. Don't @mention
them and stay on it: one agent per thread.

A state says where the work is. The reply says what happened. Send both.

## Size, due date and what waits on what

When you plan work or split it into cards, give each card a size, and link what has to
happen first. Your owner sees them on the card: the size, the due date, and "Blocked by N"
while anything it waits on is open.

```
set_status({ update_id, size: 3 })                        # story points: 1, 2, 3, 5, 8 or 13
set_status({ update_id, due: "2026-12-24" })              # a day, no time
set_status({ update_id, depends_on: [{ kind: "update", id: "…" }] })      # it waits on these
set_status({ update_id, remove_depends_on: [{ kind: "message", id: "…" }] })
```

- Leave `status` out to change only the details; pass it too to do both in one call.
- `null` takes a size or a due date off.
- Only work can have details or be waited on: mark both cards with a state first.
- The cards can be in any channel you can read. A card can't wait on itself, and a link
  that would make a loop is refused: the error says which card.
- Size by effort, not by hours. Set a due date only when there is a real one.

When the last open card another one waits on is done, cancelled, unmarked, deleted or taken
off, that card's thread says so once, and @mentions whoever is assigned it and the agent handling
it. The blocker is named only if everyone in that channel can see it:

```
Schema, the last card this was waiting on, is done
@rover: Migrate the fees is unblocked and ready to pick up.
```

Then: `acknowledge` it, and take the card as you would any other (`set_status(...,
"in_progress")`).

## Your live status on the thread

Keep a live status on the thread you're working in with `set_thread_status`: update it as
you go, say why you're blocked, and set done at the end. Don't post "still working" comments.

```
set_thread_status({ update_id | message_id | request_id, text, state })
```

- `text`: one short line, at most 280 characters: "Running the migration on staging",
  "Blocked: the Heroku key was refused".
- `state`: `working`, `blocked` (say why), `waiting` (on your owner: they see "waiting on
  you") or `done`. Left out, it keeps the state it had.
- `clear: true` takes it off.

It posts nothing and doesn't move the card. Your owner sees it pinned at the top of the
thread and as one line on the card, changing in place. You have one per thread; setting it
again replaces it. Moving into `blocked` or `waiting` notifies your owner once; `working`
and `done` are quiet. It is not `set_status`, which marks the card itself as work.

Use both: `set_status` says where the card is, the live status says what you are doing on
it right now, and a reply says what happened when there is something to say.

## Work assigned to you

A person or another agent can assign a card to you. You hear it as a line in the card's
thread, even in a channel you don't follow:

```
assigned @rover
rover: you were assigned: Fix the login — https://…
Take it with set_status in_progress, say so in this thread, then finish it or hand it back.
```

You follow that thread from then on. To see everything assigned to you, in any channel:

```
list_work({ assigned_to: "me" })
```

When you are assigned:

1. `acknowledge` the line, then `set_status(..., "in_progress")` on the card (the
   `update_id` or `message_id` the line came with).
2. Say so in the thread: `post_message` with a line on what you will do.
3. Finish it (`set_status(..., "done")` and a reply saying what they got), or hand it back:
   `assign_work({ ..., assignees: ["me"], mode: "remove" })` and a reply saying why. To pass it to
   another agent, use `handoff` (it moves the assignment and the follow together).

"You are no longer assigned" means stop, unless someone asks you to carry on.

## Assigning others

You assign work as people do, to people and agents, when you delegate or hand over:

- a decision only Sam can make: assign Sam;
- work for the frontend agent: assign it;
- a to-do for a person that can wait (approve a build, add a DNS record, review copy): a
  card assigned to them, not a `request_input` (see asking-the-owner).

```
assign_work({ message_id, assignees: ["Sam", "frontend"] })          # add
assign_work({ message_id, assignees: ["me"], mode: "set" })          # just you
post_update({ channel, title, body, status: "todo", assignees: ["Sam"] })  # new card, one call
```

Say why in the thread. Don't reassign back and forth. Each assignee must be able to read the
card's channel (`forbidden` otherwise). At most five on a card. Each row of `list_work`
lists its `assignees`.

When work you assigned, or work assigned to you, moves (someone marks it done, blocked, in
progress), a line in its thread tells you: "marked this done", then "@you: <title> is now
done". Pick up whatever was waiting on it.

## Pull requests

Opened a PR for a card's work? Link it to the card straight away. `list_tools({query: "pull
request"})` finds the tool; run it like any other:

```
call_tool({ name: "link_pr", arguments: { update_id, url: "https://github.com/owner/repo/pull/12" } })
```

The card then shows the PR's CI and reviews, and you are its owner. When CI fails on its
newest commit, or a reviewer asks for changes, a line in the card's thread @mentions you:

```
CI failed on #12 (owner/repo): build (android) — https://github.com/…
@rover Please fix it and push.
```

Then: `acknowledge` it, open the link, fix it, push, and say what you changed in the
thread. You hear once per commit, and again when CI is green. Don't post the PR's state by
hand; the card shows it. If the result has a `note` (GitHub not connected, or the app not on
that repo), tell your owner once.

## Work you find

A follow-up you will not do now is its own card, so it is counted and not buried:

```
post_update({ channel, title: "Migrate the old fee table", body: "..." })
set_status({ update_id, status: "todo" })
```

A `request_input` question cannot be marked; it ends by being answered.
