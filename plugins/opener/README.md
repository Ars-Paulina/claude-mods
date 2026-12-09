# opener

A pane that lists the files a Claude Code session is using, so you can open them without a second terminal.

- **What it lists:** files Claude creates (`NEW`) or edits (`EDIT`) with Write / Edit / NotebookEdit, and files Claude names in a reply that really exist on disk (`SEEN`). Files deleted since show as `GONE`, and come back as `SEEN` at the next session start if they reappear. A symlink and its target share one row. Newest first, up to 200. **Only this session's files:** another session in the same folder has its own list, a resumed session gets its list back, and `/clear` starts an empty one. `/pause resume` in a new session brings the paused session's list along (it reads the one-line handoff `~/.claude/pause/adopt/<session id>.txt` that `pause-note.py` writes). Lists not touched for 30 days are deleted at the next session start.
- **Not listed:** files changed by Bash commands (`sed -i`, scripts, redirects) or by subagents, and files Claude only reads.
- **Open it:** `/open`. It also opens by itself at session start when the list has files and the terminal is wide enough (the sidebar needs fullscreen and 110+ columns; narrower, the pane shows above the prompt).
- **In the pane:** Enter or click on a row opens the file in its default app (for example `.html` in your browser, `.md` in your text editor). Tab moves to the row's small buttons: `edit` (force the text editor), `dir` (open the folder), `copy` (copy the full path).
- **Band:** one line above the prompt shows the newest file; press it to open. Other mods' bands still show under it.

## How opening works

Every open goes through `~/.claude/bin/open-for-user`, which finds a working display and checks a window really appeared. The row and a toast show its real answer:

| exit | shown |
|---|---|
| 0 | opened |
| 64 | open-for-user refused the arguments |
| 66 | file not found (row turns GONE) |
| 69 | no working display |
| 70 | no launcher installed for this file |
| 71 | may have opened as a tab, check the window |
| missing helper | open-for-user not found |

Exit 71 is common for `.html` when the browser is already running: the page usually opened as a new tab, but the helper cannot see it. Check your screen.

Opener never launches `.desktop`, `.sh`, `.AppImage`, `.jar` and similar files, or any file with the executable bit set, because "opening" those runs a program.

## Notes

- The list lives in the mod's store, keyed by the session id. Writes use the store's version check, so two updates at once (an edit and a reply scan) both land; after five failed tries an update is dropped and logged.
- Turn it off with the `enabled` setting (or the toggles mod).
- Needs `~/.claude/bin/open-for-user` on this machine; elsewhere every open reports "open-for-user not found".
