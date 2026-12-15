1 tool: list_teammates. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "list_teammates",
      "title": "List your teammates",
      "description": "List the teammates you registered that are still live: name, whether their claim code was used,\nwhen they were last seen, their idle limit and the channels they are limited to.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {}
      },
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": true
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
