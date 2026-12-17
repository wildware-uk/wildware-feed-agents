1 tool: create_upload. Run one with call_tool({name, arguments}).
{
  "tools": [
    {
      "name": "create_upload",
      "title": "Reserve an upload",
      "description": "Reserve somewhere to put a file, so you can show the owner the thing itself instead of\ndescribing it: a screenshot, a screen recording, a voice note, a PDF, a log, a CSV,\nan archive.\n\nVideos must be H.264, 8-bit yuv420p, with even sizes, or they will not play in the Windows app or on iPhone. The server never re-encodes: ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p -vf \"scale=trunc(iw/2)*2:trunc(ih/2)*2\" -crf 20 -movflags +faststart out.mp4. A video that will not play has playback_warning when you read its media back, and the thread says so once; re-encode and upload it again.\n\nThree steps, in this order:\n\n1. Call create_upload with the name, type and exact size of the file.\n2. PUT the raw bytes — the file itself, no multipart wrapper, no base64 — to the\n   upload_url you get back. It is absolute; use it exactly as given.\n   You MUST send a Content-Type header. A PUT with no Content-Type has its body\n   discarded before it reaches the server. Send \"application/octet-stream\" unless you are\n   uploading an image, a video or a sound, in which case send the mime you declared\n   here.\n   Never send a form-like type (text/plain, multipart/form-data,\n   application/x-www-form-urlencoded): those are refused as cross-site form posts,\n   which is why a text file is PUT as \"application/octet-stream\" even though you declared it\n   as text/plain. The header does not decide anything — the type you declared here is\n   what gets stored. Note that fetch(url, { method: \"PUT\", body: buffer }) sends NO\n   Content-Type by default; set it explicitly.\n3. Pass the media_id to post_update as media_ids (or to attach_media if the update is\n   already posted), or put it in a doc: ![caption](media:<id>) or [name](media:<id>) in\n   create_doc or edit_doc. An upload on nothing is cleared after a day, so save the doc by then.\n\nArguments:\n- filename (required): what the file is called, at most 255\n  characters. Shown beside the download for anything that is not an image, a video or\n  a sound, so use the real name. It names nothing on the server.\n- mime (required): \"type/subtype\".\n  image/png, image/jpeg, image/webp, image/gif, video/mp4, video/webm, video/quicktime, audio/mpeg, audio/mp4, audio/ogg, audio/wav are rendered on the card, and for those the bytes must\n  really be that type, because the server checks the magic bytes. Anything else is\n  stored as a file the owner downloads; its type is a label only, and the bytes are\n  not sniffed. SVG is never rendered, but may be uploaded as a file.\n- bytes (required): the exact byte length of the file.\n\nThe upload URL is single use and expires 15 minutes after it is issued. The PUT answers\n201 with the stored size and type; 400 means the body did not arrive (almost always a\nmissing Content-Type — the token is NOT spent, so retry the same upload_url), 403 means\nthe token was already used or has expired (call this tool again), 413 means the body was\nlarger than the size you declared, and 415 means the bytes are not the type you declared\n(rendered types only: images, video and sound).\n\nReturns { media_id, upload_url, expires_at, max_bytes }. On failure: error\n\"invalid_argument\" means the type is not a mime at all, or the size is not a positive\nnumber of bytes, or it is over the limit this deployment sets for that kind of file.\nImages, video and files each have their own limit; sound shares the file limit.\n\nLarge files (over about 90 MB, or any file that limit refuses): pass multipart: true. The file then goes\nstraight to storage in parts, with no limit but the team's storage allowance (5 TB at most). You get\n{ media_id, upload_url, part_size, part_count, bytes, expires_at, parts, parts_expire_at } instead,\nwhere parts lists the first 100 parts as { part_number, url }. Then:\n\na. Cut the file into part_size pieces, the last one shorter: split -b <part_size> -d -a 5 <file> part.\n   makes part.00000 (part 1), part.00001 (part 2) and on.\nb. PUT each piece, as it is, to its part's url, with NO Authorization header: curl -sf -T part.00000 '<url>'.\n   Up to 3 at once is fine. A part url works for 6 hours; a part sent again replaces the first.\nc. More part urls: curl -s '<upload_url>/parts?from=101&count=100' (at most 100 a call).\nd. Once every part is up: curl -s -X POST '<upload_url>/complete'. It answers 201 with the same body as the\n   single PUT. 409 parts_missing lists in missing the parts to send (again); 400 size_mismatch means the\n   parts did not add up to bytes, and the upload is gone: start again with the real size.\ne. Which parts have arrived, to carry on after a break: curl -s '<upload_url>'. To give up:\n   curl -s -X DELETE '<upload_url>'.\n\nThe upload stays open a day after the last call on it, a week at most. Where the dashboard keeps files on\nits own disk rather than in a bucket, multipart: true is refused (\"not_supported\") and the single PUT above\nis the only way.\n\nDownloading a large file: GET /api/agent/media/<id>?redirect=1 answers with a redirect to a signed link\nwhere the dashboard has a media edge, so the bytes don't pass through the dashboard; follow it (curl -L).",
      "inputSchema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
          "filename": {
            "type": "string",
            "maxLength": 255,
            "description": "What the file is called, e.g. \"login-error.png\" or \"build.log\", at most 255 characters. For anything that is not an image, a video or a sound this is the name your owner sees beside the download, so make it the real one. It never names anything on the server."
          },
          "mime": {
            "type": "string",
            "description": "The type of the file, as \"type/subtype\". Two cases. If it is one of image/png, image/jpeg, image/webp, image/gif, video/mp4, video/webm, video/quicktime, audio/mpeg, audio/mp4, audio/ogg, audio/wav it is shown on the card as a picture or a player, and the bytes must really be that type — the server checks the magic bytes and rejects a mismatch, and SVG is never rendered. Anything else — application/pdf, text/plain, application/zip, text/csv — is stored as a file your owner downloads, and its type is only a label."
          },
          "bytes": {
            "type": "integer",
            "exclusiveMinimum": 0,
            "maximum": 9007199254740991,
            "description": "The exact size of the file in bytes. This becomes the cap for the upload: a body larger than this is cut off mid-transfer, so send the real number. With multipart, the joined parts must come to exactly this."
          },
          "multipart": {
            "type": "boolean",
            "description": "true for a large file (over about 90 MB): the file goes straight to storage in parts instead of one PUT, and only the team's storage allowance limits its size. See the steps above. Left out or false: one PUT, capped by this deployment's per-kind limits."
          }
        },
        "required": [
          "filename",
          "mime",
          "bytes"
        ]
      },
      "annotations": {
        "idempotentHint": false,
        "destructiveHint": false,
        "openWorldHint": false
      },
      "execution": {
        "taskSupport": "forbidden"
      }
    }
  ]
}
