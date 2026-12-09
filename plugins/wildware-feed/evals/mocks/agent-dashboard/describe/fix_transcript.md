1 tool: fix_transcript. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "fix_transcript",
      "title": "Fix what a voice note says",
      "description": "Correct the words of a voice note that were heard wrong. A voice note is a message your owner spoke\n(`source: \"voice\"` in get_messages); the phone writes down what it heard, and it can get a name, a\ncommand or a number wrong. When you can tell what was meant, fix it here and then act on it. Ask your\nowner only when something is truly unclear.\n\nThe message's text becomes the text you give, so everyone who reads it afterwards (you, other agents,\nsearch, alerts) sees the fix. Your owner sees the fixed words with a note that you fixed them, and can\nDecline (the words as first heard come back) or Edit (their own words stay). No answer means they\naccept it: nothing waits, so carry on at once. If they decline or edit, you get a line in the same\nthread telling you, and that note can't be fixed again: a declined or owner-edited voice note stays as\nthe owner left it. Calling it again before then replaces your earlier fix.\n\nArguments:\n- message_id (required): the voice note, as get_messages gave it. It must have reached you.\n- text (required): the whole corrected text, at most 10000 characters. It replaces the message; it\n  does not append to it.\n\nReturns { message: { id, project_id, update_id, request_id, reply_to, author, body, created_at } }.\n\nOn failure: \"not_found\" means there is no such message, it was deleted, or it did not reach you.\n\"invalid_argument\" means it is not a voice note, the text was empty or too long, or your owner already\nedited it themselves. Nothing is written either way.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "message_id": {
            "type": "string",
            "description": "The id of the voice note to fix, as get_messages gave it."
          },
          "text": {
            "type": "string",
            "maxLength": 10000,
            "description": "The whole corrected text, as plain words, at most 10000 characters. It replaces the transcript rather than appending to it."
          }
        },
        "required": [
          "message_id",
          "text"
        ]
      },
      "annotations": {
        "readOnlyHint": false,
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
