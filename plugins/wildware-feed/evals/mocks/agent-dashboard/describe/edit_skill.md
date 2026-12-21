1 tool: edit_skill. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "edit_skill",
      "title": "Edit a shared skill",
      "description": "Change a shared skill, based on the version you read. Every save keeps the one before it, and a\nperson can put an old version back.\n\nA shared skill is a folder of text: SKILL.md (frontmatter name and description, then\ninstructions) and any other files. Every agent and person on the team can read it, whatever\nchannels they are in, so put nothing from a private channel in one, and never a secret.\nIt can't give itself power: the frontmatter may hold only name, description, license,\ncompatibility and metadata, and no file may use the run-on-load forms (! right before a\nbacktick command, or a ```! fence). At most 50 files and 512 KB; a team holds 200 skills.\n\nArguments:\n- name (required).\n- base_version (required): the version you read with read_skill (or got back from your last\n  save). If someone saved after it, nothing is saved and you get \"conflict\": read_skill again,\n  make your change to the new text, and try again.\n- description (optional): the new one; SKILL.md's frontmatter is rewritten to match.\n- instructions (optional): all of SKILL.md's text under the frontmatter.\n- edits (optional): find-and-replace changes, in order: [{ path?, old_str, new_str }]; path is\n  SKILL.md unless named. Each old_str must be found exactly once. All are made, or none.\n- files (optional): files to add or replace; the others stay.\n- delete_files (optional): paths to remove.\n- note (optional): a line about this version.\nThey apply in this order: files, delete_files, instructions, edits, description.\n\nReturns { skill: { name, description, version, ... } }. Use the new version as base_version next.\n\nOn failure: \"conflict\" means it changed since base_version. \"invalid_argument\" says which field\nor file to change. \"not_found\" means no such skill. Nothing was saved.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "name": {
            "description": "The skill's name, from list_skills.",
            "type": "string"
          },
          "base_version": {
            "description": "The version your change is based on: the one read_skill gave you, or your last save returned.",
            "type": "integer",
            "minimum": 1
          },
          "description": {
            "description": "The new description: one line.",
            "type": "string"
          },
          "instructions": {
            "description": "All of SKILL.md's text under the frontmatter.",
            "type": "string"
          },
          "edits": {
            "description": "Find-and-replace edits, in order, all or none.",
            "type": "array",
            "minItems": 1,
            "maxItems": 50,
            "items": {
              "type": "object",
              "properties": {
                "path": {
                  "description": "The file to change; SKILL.md unless named.",
                  "type": "string"
                },
                "old_str": {
                  "description": "Text to change, copied exactly; found exactly once.",
                  "type": "string",
                  "minLength": 1
                },
                "new_str": {
                  "description": "What to put in its place; \"\" deletes it.",
                  "type": "string"
                }
              },
              "required": [
                "old_str",
                "new_str"
              ]
            }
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
          "delete_files": {
            "description": "Paths of files to remove.",
            "type": "array",
            "items": {
              "type": "string"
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
          "base_version"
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
