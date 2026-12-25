# /tmp usage and cleanup — design

Date: 2026-12-25
Measured on: Fedora 45, systemd 262, GNOME Shell 51.2

## Why

Coding agents use `/tmp` as their workspace. It is a tmpfs (RAM and swap) with a
per-user quota of about 24 GiB, and it reached 14 GiB within two days of a boot.
Builds then fail with `Disk quota exceeded`. systemd only removes files after 10 days.

## What

- Popup section with `/tmp` usage against the limit that is hit first: the user quota
  or the filesystem size, whichever has less space left.
- `Clean up older than 18h`: deletes every item that has not changed for 18 hours.
- `Largest folders`: the biggest items, each with its own delete action and no age limit.
- Both need a second click. Neither can be undone.
- Not included: automatic cleanup, a panel indicator, `/var/tmp`.

## Rules

- An item is a top-level entry of `/tmp`. Inside `claude-<uid>` it is one session
  directory, because the parent is always in use.
- Age is the newest change anywhere inside the item. Reads do not count: agents
  search all of `/tmp`, which left 0.06 of 4.6 GiB eligible when reads counted.
- Files with several hard links (pnpm) use mtime, because linking or unlinking a copy
  elsewhere changes ctime. Their size counts only where deletion would really free it.
  Once a single link is left, ctime applies again, so deleting one of two linked items
  makes the other look recently changed. That errs on the side of keeping it.
- Never deleted: items in use by a running process, items containing files of another
  user, X11 and systemd entries, and items without any data, which can be pipes, locks
  or IPC keys of running programs, and items with directories that cannot be searched.
- Deleting first moves the items to a private directory in `/tmp`, so that nobody can
  start using them by path, then checks use, changes and identity again. Items that fail
  are moved back; only the rest is deleted. An item whose place was taken meanwhile stays
  in the private directory, and the notification says where. The original path is
  kept there, in case the program is interrupted; a deletion has no timeout. Nothing may write
  data to `/tmp` before the first deletion, because the quota can be used up.
- The request carries the inode of each item on screen, so a different item that now has
  the same name is not deleted.
- A running Claude Code session does not hold its scratchpad (`claude-<uid>/s/<id>`)
  open, so scratchpads created since the oldest running `claude` started are kept.

- Holding down a key or double-clicking does not count as the second click. Closing the
  menu or the folder list cancels the question.
- The popup scrolls when it is taller than the screen, which the new section can cause
  on 768-pixel displays.

## Approaches

1. **Separate `gjs` program run by the extension (chosen).** Walking 340,000 files
   does not block the shell, and it can be tested outside it.
2. Walk the files inside the extension: would stall the shell.
3. `systemd-tmpfiles` with a shorter age: counts reads as use, and cannot tell which
   items running processes need unless they hold a lock.
