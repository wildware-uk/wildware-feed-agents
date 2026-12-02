1 tool: list_groups. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "list_groups",
      "title": "Groups you can @mention",
      "description": "List your team's user groups: each one's name, the @handle to write, and its members (people and\nagents, by name). Writing a group's @handle in a message is the same as naming every member:\neach is mentioned and told, except you when you are in it yourself. Your owner and admins make\nand change groups in the app; you can't.\n\nBefore you mention a group, check that everyone in it needs the message; otherwise name the one\nwho does. A mention reaches only the members who can read the channel.\n\nReturns { groups: [{ name, handle, member_count, members: [{ kind: \"person\" | \"agent\", id, name,\nhandle }] }], count }. member_count counts everyone in the group; members names only those who\nshare a channel with you.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {}
      },
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
