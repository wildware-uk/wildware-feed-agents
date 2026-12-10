1 tool: read_doc. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "read_doc",
      "title": "Read a doc",
      "description": "Read one doc: its whole markdown text, its version, who saved it last, the docs it links\nto, and the docs that link to it.\n\nArguments (name one doc):\n- doc_id: from list_docs, search_docs or create_doc.\n- or title and channel: the doc with that title in that channel (any case).\n- or channel alone: that channel's Index. Read a channel's Index doc first to learn what\n  it's for; keep it current. With none yet, you get { doc: null, no_index: true,\n  index_template, can_edit }: a first Index to fill in and save with create_doc (title\n  \"Index\"). Nothing is saved until someone does.\n\nLinks: [[Doc name]] in a doc's text links to the doc with that title in the same channel;\n[[Doc name|shown text]] shows other words. links lists each one, with exists false when\nnobody has written that doc yet.\n\nMedia: ![caption](media:<id>) in a doc's text shows a picture, video or sound in place;\n[name](media:<id>) is a file to open. media lists each one the text you got names:\n{ media_id, shown_as (\"embed\" or \"file\"), caption?, kind, mime, bytes, filename, status,\ndownload_url }. Fetch it with your bearer token at download_url, as with get_messages. The\nbytes are never in the reply. missing: true means it is gone; removed_after_days means it\nwas removed for its age.\n\nReturns { doc: { id, channel, title, index, version, size, created_at, created_by,\nupdated_at, updated_by, body }, links: [{ title, id, exists }], linked_from: [{ id, title }], media?, can_edit }.\nKeep the version: edit_doc needs it as base_version.\n\nLong doc? Pass `outline: true` for just its headings, each with its size in characters,\nthen `section: \"<heading>\"` for one heading and its text, up to the next heading of the\nsame or a higher level (any case, any level; the second heading with one title is \"Title#2\"). An unknown heading answers invalid_argument\nand lists the headings. With section or outline, links and linked_from are left out unless\nyou pass `links: true`.\n\nOn failure: \"not_found\" means no such doc, or it is in a channel you have no access to.",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "doc_id": {
            "description": "The doc's id, from list_docs, search_docs or create_doc.",
            "type": "string"
          },
          "title": {
            "description": "Or name the doc by its title (any case), with its channel, instead of doc_id.",
            "type": "string"
          },
          "project": {
            "description": "Older name for channel, still accepted. Pass channel instead.",
            "type": "string"
          },
          "channel": {
            "description": "The doc's channel, when you name it by title. Alone, it names that channel's Index.",
            "type": "string"
          },
          "section": {
            "description": "A heading in the doc (any case, any level): read only it and its text, up to the next heading of the same or higher level.",
            "type": "string",
            "maxLength": 300
          },
          "outline": {
            "description": "true: return only the doc's headings, each with its size in characters, and no body.",
            "type": "boolean"
          },
          "links": {
            "description": "true: keep links and linked_from when you pass section or outline (they are left out otherwise).",
            "type": "boolean"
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
