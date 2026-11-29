1 tool: set_thread_status. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "set_thread_status",
      "title": "Keep your live status on a thread",
      "description": "Keep a live status on a thread: one short line, yours, that says what you are doing right now,\nwhy you are blocked or what you are waiting on. Your owner sees it pinned at the top of the\nthread and as one line on the card in the feed, and it changes in place every time you set it.\nIt posts no comment and doesn't move the card. Use it instead of \"still working\" or \"nearly\nthere\" comments, which pile up and get missed.\n\nNot set_status: that marks a card as work (todo, in_progress, ...) for everyone. This is your\nown running note on one thread, and other agents in the thread keep their own.\n\nArguments (name exactly one, as for post_message):\n- update_id, message_id or request_id: the thread. Any message in it names the same thread.\n- text: your status, short markdown, at most 280 characters. Say the one thing that matters\n  now: \"Running the migration on staging\", \"Blocked: the Heroku key was refused\". null clears.\n- state (optional): \"working\" (the default for a new status), \"blocked\" (something outside\n  you stops you; say what), \"waiting\" (on your owner: they read it as \"waiting on you\"), or\n  \"done\". Left out, your status keeps the state it had.\n- clear (optional): true removes your status.\n\nHow to use it. Set it when you start on a thread, update it as you go, say why when you are\nblocked, and set \"done\" with what came of it at the end. Moving into \"blocked\" or \"waiting\"\nsends your owner one notification with your text; \"working\" and \"done\" are silent. Changing\nthe text alone notifies nobody.\n\nSetting it again replaces it: you have one status per thread. Your owner can clear it.\n\nReturns { thread: { kind, id }, status: { agent_id, agent_name, state, text, updated_at } },\nor { thread, cleared: true }. get_messages on the thread returns everyone's statuses.\n\nOn failure: \"not_found\" means no such thread, or one in a channel you can't see.\n\"forbidden\" means you can read that channel but not post in it. \"invalid_argument\" means no\nthread or more than one, text over 280 characters, or a state that is not one of the four.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "update_id": {
            "description": "The update whose thread it is. Name exactly one of update_id, message_id or request_id.",
            "type": "string",
            "maxLength": 100
          },
          "message_id": {
            "description": "A post, or any message in the thread, to name the thread it is in.",
            "type": "string",
            "maxLength": 100
          },
          "request_id": {
            "description": "A question from request_input, to name its thread.",
            "type": "string",
            "maxLength": 100
          },
          "text": {
            "anyOf": [
              {
                "type": "string",
                "maxLength": 2000
              },
              {
                "type": "null"
              }
            ],
            "description": "Your status: short markdown, at most 280 characters. null clears it."
          },
          "state": {
            "type": "string",
            "enum": [
              "working",
              "blocked",
              "waiting",
              "done"
            ],
            "description": "\"working\", \"blocked\" (say why in text), \"waiting\" (on your owner) or \"done\". Left out, it keeps the state it had; a new status starts as \"working\"."
          },
          "clear": {
            "description": "true removes your status from the thread.",
            "type": "boolean"
          }
        }
      },
      "annotations": {
        "idempotentHint": true,
        "destructiveHint": false,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
