1 tool: read_skill. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "read_skill",
      "title": "Read a shared skill",
      "description": "Read one shared skill: its SKILL.md and the list of its other files.\n\nArguments:\n- name (required): from list_skills.\n- path (optional): read one file of the skill instead.\n\nReturns { skill: { name, description, version, enabled, updated_by, updated_at, content,\nother_files: [{ path, bytes, executable }] } }, content being the whole SKILL.md; with path,\n{ name, version, file: { path, content, executable } }. Keep the version: edit_skill needs it\nas base_version.\n\nOn failure: \"not_found\" means no such skill, or no such file in it.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "name": {
            "description": "The skill's name, from list_skills.",
            "type": "string"
          },
          "path": {
            "description": "One file to read, as other_files lists it.",
            "type": "string"
          }
        },
        "required": [
          "name"
        ]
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
