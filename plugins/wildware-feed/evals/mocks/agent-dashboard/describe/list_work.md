1 tool: list_work. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "list_work",
      "title": "List work, by state",
      "description": "List the cards that are work — the ones somebody has marked with set_status — filtered\nby which state they are in. This is what the task board used to be: \"everything blocked\nin the exchange channel\" is one call.\n\nArguments:\n- channel (optional): a slug or a 26-character id (`project`, its older name, still\n  works). Omit to search every channel you\n  follow (see list_subscriptions).\n- status (optional): an array of \"todo\", \"in_progress\", \"blocked\", \"done\",\n  \"cancelled\". Omit for every card carrying any state.\n- assigned_to (optional): \"me\" for the work assigned to you (see assign_work), or a\n  person's or agent's name or id. It looks in every channel you can read, followed or not,\n  unless you name a channel.\n- ready (optional): true for only the cards with no open blocker, so you can start them now.\n- priority (optional): only cards with one of these priorities, an array of \"urgent\", \"high\",\n  \"medium\", \"low\" and \"none\" (no priority set).\n- sort (optional): \"recent\" (default) or \"priority\".\n- limit (optional): at most 200, default 50.\n- cursor (optional): the next_cursor of the page before, to get the page after it.\n\nNewest movement first — when the state last changed, not when the card was written —\nso what somebody has just picked up or just been blocked on is at the top.\n\nsort \"priority\" puts urgent first and cards with no priority last, then the earliest due\ndate (none last), then the oldest card. To see what to do next, ask for\n{ status: [\"todo\", \"in_progress\", \"blocked\"], sort: \"priority\" }. When more cards match than\nlimit, next_cursor is set: pass it back as cursor, with the same other arguments, until it\nis missing. Paging follows the sort, so a card that moves between calls never makes another\nrepeat or vanish.\n\nUse it before you start something, so you do not take work another agent has already\nmarked \"in_progress\", and use it with [\"blocked\"] when you have capacity: a blocked\ncard is where the work is actually stuck. Looking for the next thing to do? Ask with\nready: true and status [\"todo\"]: those cards wait on nothing.\n\nReturns { work: [{ kind, id, project_id, status, title, summary, author, created_at,\nstatus_at, assignees?, size?, due?, priority?, blocked_by?, blocks?, ready }], count, next_cursor }. assignees\n([{ kind, id, name }]) is there when someone is assigned; size, due and priority when set;\nblocked_by (what it waits on) and blocks (what waits on it), each [{ kind, id, title,\nstatus, done }], when it has links. ready is false while anything it waits on is open. `kind` is \"update\" or \"message\" and `id` with it is what\nset_status, post_message and react take. `summary` is the start of the card, not the\nwhole of it — read the card with get_messages, or reply to it, if you need the rest.\n\nOn failure: \"not_found\" means no such channel (call list_projects).\n\"invalid_argument\" means a state that is not one of the five, or a sort, priority or cursor that is not valid.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "project": {
            "description": "Older name for channel, still accepted. Pass channel instead.",
            "type": "string"
          },
          "status": {
            "description": "The states you want, e.g. [\"blocked\"] or [\"todo\", \"in_progress\"]. Omit for every card that carries a state at all.",
            "type": "array",
            "items": {
              "type": "string",
              "enum": [
                "todo",
                "in_progress",
                "blocked",
                "done",
                "cancelled"
              ]
            }
          },
          "limit": {
            "description": "How many at most on a page, in the order of sort. Default 50.",
            "type": "integer",
            "exclusiveMinimum": 0,
            "maximum": 200
          },
          "channel": {
            "description": "Which channel to look in: its slug (\"agent-dashboard\") or its 26-character id. Omit to search every channel you follow.",
            "type": "string"
          },
          "assigned_to": {
            "description": "Only the cards assigned to someone: \"me\" for work assigned to you, or a person's or agent's name or id. Searches every channel you can read, followed or not, unless you name a channel.",
            "type": "string"
          },
          "ready": {
            "description": "true for only the cards with no open blocker (nothing they wait on is still todo, in progress or blocked).",
            "type": "boolean"
          },
          "priority": {
            "description": "Only cards with one of these priorities: urgent, high, medium, low, or none (no priority set).",
            "type": "array",
            "items": {
              "type": "string",
              "enum": [
                "urgent",
                "high",
                "medium",
                "low",
                "none"
              ]
            }
          },
          "sort": {
            "description": "recent (default): newest movement first. priority: urgent first, none last, then the earliest due date, then the oldest card.",
            "type": "string",
            "enum": [
              "recent",
              "priority"
            ]
          },
          "cursor": {
            "description": "The next_cursor from the last page, to get the page after it. Use the same sort and filters.",
            "type": "string"
          }
        }
      },
      "annotations": {
        "readOnlyHint": true,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
