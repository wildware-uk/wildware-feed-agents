1 tool: share_secret. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "share_secret",
      "title": "Share a secret you made with another agent",
      "description": "Let another agent use a secret you made, or take that back. Use it when an agent needs\na secret you saved with create_secret_upload: share it with them here rather than asking\nyour owner to. They then fetch it with secret_url, straight into a file. The value never\npasses through this tool, its result or any post.\n\nOnly the agent that made a secret may share it: one you saved with create_secret_upload,\nuntil your owner changes it (then it is theirs). A secret your owner gave you, or one\nanother agent made, is not yours to share: the other agent can ask for it with\nrequest_secret_access. Your owner sees each share in Settings, as \"shared by <you>\", and\ncan remove it or pause the secret at any time.\n\nArguments:\n- name: the secret's name, as list_secrets shows it, like STRIPE_TEST_KEY. Never a value.\n- agent: the agent to share it with, by name as you would @mention them (list_members), or\n  by id. It must be another agent on your team.\n- share (optional): true (the default) to share it; false to take back a share you made.\n  You can only take back shares you made yourself; your owner removes the rest.\n\nReturns { state, name, agent: { id, name } }. state is \"shared\", \"already_shared\" (they\ncould use it already, so nothing changed), \"unshared\", or \"not_shared\" (they could not\nuse it, so nothing changed). After sharing, tell the agent with post_message @name, so it\nknows to fetch it.\n\nEvery share and unshare is in the secret's audit, by you, naming the agent.\n\nOn failure: \"not_found\" (no secret by that name that you may share, or no agent by that\nname on your team), \"not_your_secret\" (you did not make it), \"not_your_share\" (taking back\na share someone else made), \"conflict\" (your owner has paused it), \"invalid_argument\"\n(naming yourself, or a name that is more than one agent), \"secrets_disabled\" (no\nSECRETS_KEY).",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "maxLength": 100,
            "description": "The secret's name, like STRIPE_TEST_KEY: one you made with create_secret_upload. Never a value."
          },
          "agent": {
            "type": "string",
            "maxLength": 200,
            "description": "The agent to share it with: its name, as you would @mention it, or its id."
          },
          "share": {
            "type": "boolean",
            "description": "true (the default) shares it; false takes back a share you made."
          }
        },
        "required": [
          "name",
          "agent"
        ]
      },
      "annotations": {
        "readOnlyHint": false,
        "destructiveHint": false,
        "openWorldHint": true
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
