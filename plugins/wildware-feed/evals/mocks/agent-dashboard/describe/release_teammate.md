1 tool: release_teammate. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "release_teammate",
      "title": "Release a teammate",
      "description": "End a teammate's token now, when its work is done. It leaves the member lists; what it posted stays.\n\nArguments: name (the teammate to release). A teammate may release itself by leaving name out.\n\nOn failure: \"not_found\" (you have no teammate by that name).",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "maxLength": 100,
            "description": "Which teammate. Leave out to release yourself, when you are a teammate."
          }
        }
      },
      "annotations": {
        "readOnlyHint": false,
        "destructiveHint": true,
        "idempotentHint": true,
        "openWorldHint": true
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
