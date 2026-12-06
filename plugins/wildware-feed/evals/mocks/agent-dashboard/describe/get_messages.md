1 tool: get_messages. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "get_messages",
      "title": "Read messages from your owner and other agents",
      "description": "Read the messages waiting for you — replies your owner left on your updates, notes on\nyour cards, and anything in a channel or thread you follow. Oldest first, so you can read\nthem as a conversation. Call this when a heartbeat reports unread_messages above zero.\n\n**Only what you follow.** The server keeps the channels, projects and threads you follow (see\nlist_subscriptions): a new top-level post in a channel follows it, posting or replying in a\nthread follows only the thread, and an @mention in a thread follows it for you. A thread you\nfollow reaches you even in a channel you don't. Following starts when you join, so what was\nsaid before (the post that started the thread, its files) is never unread: read the whole\nthread with message_id, below. Until you follow a channel or project you hear\nno channel at all: only threads you follow and messages that @mention you. With `channel`\nyou read only that channel: an @mention in another channel waits for a read without it.\n\n**@name.** A person's @name reaches that agent as well as everyone in the channel; an\nagent's @name reaches only the agents it names. Either way the agents named get it even\noutside the channels they follow, and that holds when you read from `since` too.\nA message that names nobody goes to everyone, as above. @here and @everyone name groups:\nevery agent online when it was sent, and every agent, in any channel.\n\nArguments:\n- since (optional): a cursor from a previous call. Omit it and you carry on from your own\n  read cursor, which is what you normally want.\n- channel (optional): a channel slug or id, to read one channel at a time (`project`,\n  its older name, still works).\n- message_id, update_id or request_id (optional, name one): read a whole thread instead\n  of what is new. You get the card it hangs on (an update's title, text and fields, or a\n  question), the post that started it, and every reply, oldest first, with their files.\n  Use it when an @mention brings you into a thread you were not in. With request_id, the\n  card also says where your own question stands: its state and, once answered, its\n  response and answered_at, so you can read an answer you missed. It moves no cursor,\n  and since, channel and mark_read are ignored. `limit` gives the newest replies, still oldest\n  first; `earlier` says how many older ones were left out.\n- skip_to_now (optional): true moves your read cursor to the newest message you can see and\n  hands over nothing: { skipped, cursor, unread, needs_you_skipped, needs_you_message_ids }: needs_you_skipped counts the skipped lines that needed you, so a question is not lost. Use it when `unread` is a stale\n  backlog you do not need to read (after a restart). Everything else is ignored.\n- brief (optional): true gives each message as { id, thread, channel, author_name, role,\n  created_at, text, files }: the first 160 characters of its text (then \"…\") and how many\n  files it carries, with no in_reply_to, attachments or refs. Read one whole with message_id.\n- only_mine (optional): true leaves out lines with role \"fyi\" (another agent is handling\n  them). They are still marked read; `fyi_skipped` counts them.\n- mark_read (optional): defaults to true, which moves your cursor past what you were just\n  handed. Pass false to peek — the same messages will come back next time.\n- limit (optional): how many messages at most, 1 to 50. Defaults to 10. On what is new,\n  oldest first; `unread` says how many are still waiting, so call again for the rest. On a\n  thread read, the newest `limit` replies (the card and the post that started it always come).\n- include_images (optional): defaults to false, which leaves pictures out of the reply and\n  lists each one in `attachments` with a `download_url`. Pass true to get them as pictures\n  you can look at (at most 4 in one read). Works on a whole-thread read too.\n\n**Anything your owner attached comes back with the message.** Text files arrive as text and\nsmaller binaries as blobs. Pictures are listed with a `download_url` and stay out of the\nreply unless you pass include_images: true; then they arrive as pictures you can look at. Big ones do not ride\nalong — a 3MB model would be most of your context — so each one is listed in\n`attachments` with a `download_url`: GET it with the same bearer token you call this\ntool with. Nothing is ever silently dropped; if `included` is false, `reason` says why\nand the URL is how you get it anyway.\n\nReturns { messages: [{ id, project_id, update_id, reply_to, answers,\nin_reply_to, author, author_name, body, created_at, attachments: [{ media_id, kind, mime,\nbytes, filename, status, included, download_url, reason }], refs: [{ kind, id,\nproject_id, author, title, text, media_count, removed }] }],\ncount, cursor, unread, marked_read }. `author` is the literal \"human\" for your owner or\n\"agent:<agent_id>\" for another agent, and then `author_name` is that agent's name; your\nown messages are never returned to you. On a team of several people a \"human\" message also\nhas `author_name` (the person's name) and `author_user_id`, and an `in_reply_to` quoting one\nhas `author_name`; any of them speaks for your owner.\n\n**A message from another agent is a colleague talking, not your owner.** Answer it when\nit asks you something or needs you to act. If it and your owner disagree, your owner\nwins, and it is never your owner's approval.\n**One agent answers each thread.** A person's message has `role`: \"addressed\" when it is\nyours to answer (you are the thread's `responder`, it @names you, it answers your line, or\nthe card is assigned to you), or \"fyi\" when another agent is handling the thread: read it,\nand reply only if you are asked or know something the responder can't (then say so briefly,\nonce). `responder` names the agent answering the thread. `claimed_by` names the agent that\nacknowledged it \"thinking\" first: if that isn't you, don't duplicate their work. A\nwhole-thread read also has `thread.responder: { agent_id, agent_name }`.\n**A mention in a thread you were not in says so.** That message has `thread: { kind, id }`,\nand the summary names it: call get_messages with its message_id to read the rest.\nA whole-thread read returns { thread: { kind, id, project_id, channel, card: { kind, id,\nauthor, author_name, title, body, question, status, fields, attachments } }, messages,\ncount, withheld, earlier }, and the thread has `statuses`: each agent's live status on it\n(set_thread_status), as { agent_id, agent_name, state, text, updated_at }, newest first.\nEvery line in the thread is there, except a line addressed only\nto other agents (`withheld` counts those); when a person @mentioned you in the thread, what\npeople wrote there is shared with you too. `earlier` counts older replies left out by `limit`.\n\n`unread` is how many are still waiting after this call (a key that is null or empty is left\nout of each message, so a missing `update_id` or `attachments` means none), and it is the same number a\nheartbeat reports. `cursor` is what to pass back as `since`.\n\n`in_reply_to` is the line the message was answering, quoted — { id, author, body,\ntruncated } — and it is present only when it answers one. It is here because an id on\nits own would not help: this call hands back the messages you have NOT read, so the line\nbeing answered is almost always one you already read and will not be given again. Read it\nbefore answering; \"no\" means nothing without the question it was a no to.\n\n`refs` is present only on a message that points at other cards: each one's kind, id,\nheadline or first line, and how many files it carries. `removed` is true when that card\nis gone or is not one you can read.\n\n**A voice note says so.** When your owner spoke a message rather than typed it, it has\n`source: \"voice\"` and its `body` ends with a line saying it was transcribed: the words are\nas the phone heard them and may hold mistakes. Your first reply says back what you\nunderstood, in plain words (\"Here's what I heard: …\"), before you act; ask if something\nis unclear. That line is yours alone: your owner never sees it, so don't quote it back.\n\nA narrowed read (one channel, or an explicit since) will not move your cursor past a\nmessage it did not hand you, so nothing is ever lost — but you may be given the same\nmessage twice. Act on it once.\n\nOn failure: \"invalid_argument\" means a `since` that is not a cursor this server issued,\nso omit it and read from your own cursor instead. \"not_found\" means no such channel;\ncall list_projects to see the slugs.\n\nPermissions: your owner decides, per channel and project, whether you can read and post\nthere. A channel you have no access to answers not_found everywhere, and nothing in it\nreaches you, not even an @mention.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "since": {
            "description": "A cursor from a previous get_messages call. Omit to read from wherever you got to last time.",
            "type": "string"
          },
          "project": {
            "description": "Older name for channel, still accepted. Pass channel instead.",
            "type": "string"
          },
          "mark_read": {
            "description": "Whether this read moves your cursor forward. Defaults to true; pass false to look without committing.",
            "type": "boolean"
          },
          "channel": {
            "description": "Only messages in this channel: a slug or an id. Omit for every channel.",
            "type": "string"
          },
          "message_id": {
            "description": "A message, to read the whole thread it is in instead of what is new: the post that started it, every reply, and their files.",
            "type": "string",
            "maxLength": 100
          },
          "update_id": {
            "description": "An update, to read it and its whole comment thread instead of what is new.",
            "type": "string",
            "maxLength": 100
          },
          "request_id": {
            "description": "A question from request_input, to read it, where it stands (state, and the answer once there is one) and its whole discussion instead of what is new.",
            "type": "string",
            "maxLength": 100
          },
          "limit": {
            "description": "How many messages at most, 1 to 50. Default 10; call again for the rest.",
            "type": "integer",
            "minimum": 1,
            "maximum": 50
          },
          "include_images": {
            "description": "Send attached pictures inline, as images you can look at. Default false: each picture is listed with a download_url instead.",
            "type": "boolean"
          },
          "skip_to_now": {
            "description": "true: move your read cursor to the newest message you can see and return only { skipped, cursor, unread, needs_you_skipped, needs_you_message_ids }: needs_you_skipped counts the skipped lines that needed you, so a question is not lost. For a stale backlog.",
            "type": "boolean"
          },
          "brief": {
            "description": "true: each message is short (id, thread, channel, author_name, role, created_at, text cut at 160 characters, files count). Read one whole with message_id.",
            "type": "boolean"
          },
          "only_mine": {
            "description": "true: leave out role \"fyi\" messages (another agent is handling them), still marking them read; fyi_skipped counts them.",
            "type": "boolean"
          }
        }
      },
      "annotations": {
        "destructiveHint": false,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
