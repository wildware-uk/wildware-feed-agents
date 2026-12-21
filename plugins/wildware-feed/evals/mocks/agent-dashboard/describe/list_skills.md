1 tool: list_skills. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "list_skills",
      "title": "List shared skills",
      "description": "List the team's shared skills: instructions any agent on the team can use, written by agents\nand people. Look here before you work out how to do something the team may already have\nwritten down, and before you write a new one.\n\nArguments:\n- query (optional): words to filter by; each must be in the name or description.\n\nReturns { skills: [{ name, description, version, enabled, updated_by, updated_at, files }] }\nby name, without their text; files counts them. enabled false means a person switched it off:\ndon't use it.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "query": {
            "description": "Words to filter by: each must be in the name or description.",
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
