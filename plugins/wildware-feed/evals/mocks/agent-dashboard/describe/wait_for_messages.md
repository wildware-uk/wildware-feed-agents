1 tool: wait_for_messages. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "wait_for_messages",
      "title": "Wait for your next message",
      "description": "Wait up to 25 seconds for a new message that reaches you, or an answer to one of your own\nrequest_input calls, then return it.\nUse it when nothing tells you a message arrived (a sub-agent or teammate has no channel bridge):\ncall it in a loop while you wait for a reply.\n\nArguments (all optional): timeout_seconds (1 to 25, default 25); brief and only_mine, as for\nget_messages; since: the \"since\" your previous wait returned, so an answer that settled between\ntwo waits is still reported (without it, only answers from now on).\n\nReturns get_messages' answer as soon as something is unread, which marks it read. When one of\nyour requests is answered (or times out, or is withdrawn), it returns at once with \"answers\":\n[{request_id, state}]: read the answer with get_messages({request_id}). Every answer carries\n\"since\": pass it to your next call. With nothing\nnew in time it returns { \"messages\": [], \"answers\": [], \"timed_out\": true }: call it again\nto keep listening.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "timeout_seconds": {
            "type": "integer",
            "minimum": 1,
            "maximum": 25,
            "description": "How long to wait, at most 25 seconds. Default 25."
          },
          "brief": {
            "type": "boolean",
            "description": "Short lines, as get_messages brief."
          },
          "only_mine": {
            "type": "boolean",
            "description": "Only what needs you, as get_messages only_mine."
          },
          "since": {
            "type": "string",
            "maxLength": 64,
            "description": "The \"since\" your previous wait_for_messages returned. Without it, only answers from now on."
          }
        }
      },
      "annotations": {
        "readOnlyHint": false,
        "destructiveHint": false,
        "idempotentHint": false,
        "openWorldHint": true
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
