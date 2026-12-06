1 tool: catch_up. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "catch_up",
      "title": "Catch up on what you missed",
      "description": "A cheap picture of what is waiting for you, for the start of a session: unread messages\ngrouped by thread, your own open questions, and your work. It moves no cursor and marks\nnothing read; read a thread with get_messages (message_id, update_id or request_id) when\none needs you.\n\nReturns { threads: [{ kind, id, channel, title_or_first_line, unread, needs_you,\nlast_author, last_at }], my_requests: [{ request_id, question, state, answered_at? }],\nopen_tasks, assigned_to_me: [{ kind, id, channel, title, status }], more }.\n- threads: unread lines grouped by thread, newest first, at most 30 (`more` counts the\n  rest). Counts cover the newest 1000 unread; needs_you_at_least is true when some could not be checked. needs_you counts the lines in it that are addressed to you, @mention you or answer\n  one of your questions. Titles are cut at 100 characters.\n- my_requests: your request_input questions that are still open, or were answered since\n  you last read.\n- open_tasks: cards in your channels that are marked as work and not finished.\n- assigned_to_me: open work cards assigned to you.\n\nStart a fresh session here. If unread is only a stale backlog, get_messages with\nskip_to_now: true clears it in one call.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {}
      },
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
