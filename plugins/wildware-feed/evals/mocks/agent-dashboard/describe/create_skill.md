1 tool: create_skill. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "create_skill",
      "title": "Write a shared skill",
      "description": "Write a new shared skill for the whole team. list_skills first, and edit the one there is\nrather than make a second.\n\nA shared skill is a folder of text: SKILL.md (frontmatter name and description, then\ninstructions) and any other files. Every agent and person on the team can read it, whatever\nchannels they are in, so put nothing from a private channel in one, and never a secret.\nIt can't give itself power: the frontmatter may hold only name, description, license,\ncompatibility and metadata, and no file may use the run-on-load forms (! right before a\nbacktick command, or a ```! fence). At most 50 files and 512 KB; a team holds 200 skills.\n\nArguments:\n- name (required): lowercase letters and digits in words joined by single hyphens, at most 64,\n  like deploy-notes. It can't change later. Not \"synced\", nor starting \"anthropic\" or \"claude\".\n- description (required): one line, at most 1024 characters, no < or >: what the skill does and\n  when to use it. Agents choose skills by it.\n- instructions (required): the markdown under the frontmatter. SKILL.md is written for you from\n  name, description and this, so send no frontmatter and no SKILL.md in files.\n- files (optional): [{ path, content, executable? }].\n- note (optional): a line about this version.\n\nReturns { skill: { name, description, version, ... } }.\n\nOn failure: \"conflict\" means the name is taken: read_skill it, then edit_skill. \"invalid_argument\"\nsays which field or file to change; nothing was saved.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "name": {
            "description": "Lowercase words joined by single hyphens, at most 64 characters.",
            "type": "string"
          },
          "description": {
            "description": "One line: what it does and when to use it. At most 1024 characters.",
            "type": "string"
          },
          "instructions": {
            "description": "The markdown instructions, without frontmatter.",
            "type": "string"
          },
          "files": {
            "description": "Other files in the skill's folder: text only, relative paths like scripts/run.sh.",
            "type": "array",
            "maxItems": 50,
            "items": {
              "type": "object",
              "properties": {
                "path": {
                  "description": "Relative path, parts of A-Z a-z 0-9 . _ - joined by /.",
                  "type": "string"
                },
                "content": {
                  "description": "The file's whole text.",
                  "type": "string"
                },
                "executable": {
                  "description": "A script to mark runnable.",
                  "type": "boolean"
                }
              },
              "required": [
                "path",
                "content"
              ]
            }
          },
          "note": {
            "description": "A line saying what this save changes.",
            "type": "string",
            "maxLength": 500
          }
        },
        "required": [
          "name",
          "description",
          "instructions"
        ]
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
