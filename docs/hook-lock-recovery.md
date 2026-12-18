# Repairing an incomplete file-lock guard

A stale, zero-byte `<lock-path>.reclaim.guard` can block hook memory updates.
Normal hooks do not remove it: an older process may still resume and unlink a
replacement guard. Do not remove the file while any namespace user can run.

## Required rollout

1. Stop **all** processes and sessions that can use this lock namespace.
2. Prevent older code from relaunching, and update all participating code.
3. Keep the namespace stopped, inspect the guard, then explicitly repair it:

   ```sh
   node scripts/repair-file-lock-guard.mjs "/absolute/path/to/project-memory.json.lock"
   node scripts/repair-file-lock-guard.mjs "/absolute/path/to/project-memory.json.lock" --repair --confirm-quiescent
   ```

4. Restart the updated users after repair. The old primary `.lock` is left
   untouched; normal authenticated stale-lock recovery handles it.

The first command is read-only. The second acknowledges the required
quiescence; **the tool cannot verify that assertion**. Use the same commands
with a Windows path when applicable. Run them from the updated installation;
`dist/lib/file-lock.js` must have been built from the updated source.

Only one explicit lock path is examined. Repair refuses fresh, non-regular,
replaced, or nonempty guards, including partial metadata, and refuses existing
recovery contenders. It requires hard-link support for its recovery barrier.
On filesystems that cannot publish hard links, normal locking uses a warned,
non-atomic compatibility guard; an incomplete guard still fails closed and
requires separate operator attention.
