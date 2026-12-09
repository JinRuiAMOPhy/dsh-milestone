# dsh-milestone

Vim-style bookmarks (`m` + letter, `'` + letter) for DeepSeek Harness conversations.

Mark a conversation block with a one-or-two-word name, keep the marks as coloured OneNote-style
section tabs in the View tab row at the very top of the conversation box (next to Dialog / Traces /
Context / Memory system), and refer to any of them with `@` from inside the same project. Marks are
stored per DSH profile and are invisible to other projects unless you widen their scope.

Tabs are ordered by chat time, not by when they were tagged: sessions come in the order their first
event happened, and marks inside one session follow the position of their block in the
conversation. A mark whose session can no longer be read sorts last.

## Install

```powershell
dsh plugin --profile desktop add "link:<path-to-this-folder>"
```

The host half answers immediately (the plugin hot-reloads). Refresh the web GUI once so the client
bundle picks up the new module.

## Use

| Action | How |
| --- | --- |
| Mark a block | Right-click any conversation block → **Mark as milestone**. The name is auto-generated from the block text and is editable in the input that opens. |
| Jump | Click a coloured tab in the View tab row at the top of the conversation box (same session), or a tab whose bottom edge is dotted (opens that session and scrolls to the block). |
| Rename | Right-click a tab → **Rename**. |
| Change visibility | Right-click a tab → **Visible in** → `This project` (default) / `This workplace` / `All profiles`. |
| Hide temporarily | Right-click a tab → **Hide**. Hidden tabs are dimmed and stay in the tab row while **Show hidden milestones** is on. |
| Delete | Right-click a tab → **Delete milestone**. |
| Reference | Type `@` in the composer and pick a milestone, or write `@[name](dsh-milestone:<id>)` by hand. |

Every tab menu ends with **Show hidden milestones** and **Reload milestones**. Tab colours are derived
from the milestone id, so a tab keeps its colour for good.

## What the model receives

When a sent message cites a milestone, the plugin appends one extra context message immediately
after it:

- the visible text of your message is rewritten to `@name` (the raw mention is stripped);
- the appended message carries `source.kind = "milestone-reference"` and the text of the marked
  block, read from the stored event by `anchorSeq` at send time, falling back to the stored excerpt;
- messages that cite nothing are passed through untouched.

Up to four milestones are expanded per message; the expansion is capped at 14 000 characters.

## Storage

Marks live in a `dsh_milestone` storage domain (table `marks`), one record per mark:

| Field | Meaning |
| --- | --- |
| `id` | 4–64 characters of `A-Za-z0-9_-` |
| `name` | 1–64 characters |
| `sessionId` | Session that owns the marked block |
| `nodeKey` | `data-chat-node-key` of the block |
| `anchorSeq` | Event sequence used to re-read the block text |
| `scope` | `project` / `workplace` / `global` |
| `hidden` | `true` while temporarily hidden |
| `profile` | DSH profile that created the mark |
| `projectPath` | Project path used by the `project` scope |
| `excerpt` | Up to 400 characters kept for the fallback |
| `createdAt` / `updatedAt` | Epoch milliseconds |
| `sessionTime` | `time` of the session's earliest event; sets the tab order between sessions |
| `blockTime` | `time` of the event at `anchorSeq` |

`workplace` means "every project in this DSH profile"; `global` means "every profile on this
machine" (the client shows other profiles' marks; the host resolves their text through the session
reader).

## HTTP API

All endpoints are `POST` under `/dsh-milestone/api/` and return `{ ok: true, value }` or
`{ ok: false, error: { code, message } }`.

| Method | Params | Value |
| --- | --- | --- |
| `list` | — | `{ marks, profile, scheme }` |
| `put` | mark fields (`id` optional) | `{ mark }` |
| `delete` | `{ id }` | `{ deleted }` |
| `resolve` | `{ id }` | `{ mark, text }` |

## Test

```powershell
node test\host.mjs
```

The suite drives the host half with a stub context (in-memory table, fake session observer) and
covers record normalization, the mention rewrite, the injected context message, the unknown-id
path and the chat-time ordering. It does not touch real DSH storage.
