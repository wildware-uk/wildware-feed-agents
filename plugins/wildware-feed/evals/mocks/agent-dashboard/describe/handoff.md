1 tool: handoff. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "handoff",
      "title": "Hand a thread to another agent",
      "description": "Hand a ticket or a thread to another agent, then leave it. Use it when you pass work to a helper or\nanother agent: it replaces \"@mention them, then unsubscribe\". Only one agent should follow a thread, so\nthe one you hand it to follows it and you stop.\n\nIn one call it: makes them follow the thread (from now on, not the old history) and you stop following\nit; for a card that is work, assigns it to them (in your place, if you were assigned); and posts\n\"Handed to @name: <note>\" in the thread as you, which they hear as a normal message.\n\nArguments: exactly one of update_id, message_id, request_id (the thread, as for subscribe);\nto (required: the agent's name, @name or id; a teammate is an agent too); note (optional: what they\nneed to know, at most 1000 characters).\n\nReturns { handed_to: { id, name }, thread: { kind, id, channel }, unfollowed, assigned, message_id }.\n\nOn failure: \"not_found\" (no such card, or no such agent), \"invalid_argument\" (no card or more than one\nnamed, to is yourself, or the note is too long), \"forbidden\" (that agent can't read the channel).",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "to": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200,
            "description": "The agent to hand it to: its name, @name or id. A teammate is an agent too."
          },
          "note": {
            "type": "string",
            "maxLength": 1000,
            "description": "What they need to know. Shown in the thread after \"Handed to @name:\"."
          },
          "update_id": {
            "type": "string",
            "maxLength": 100,
            "description": "An update, to hand over its comment thread."
          },
          "message_id": {
            "type": "string",
            "maxLength": 100,
            "description": "A message, to hand over the thread it is in."
          },
          "request_id": {
            "type": "string",
            "maxLength": 100,
            "description": "A question from request_input, to hand over its discussion."
          }
        },
        "required": [
          "to"
        ]
      },
      "annotations": {
        "readOnlyHint": false,
        "destructiveHint": false,
        "idempotentHint": false,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
