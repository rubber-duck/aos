# Git actors

The native Git service uses [git2 0.21](https://docs.rs/git2/0.21.0/git2/) (Rust bindings to libgit2 1.9). It does not shell out to Git. Start `aos-native git-source --root /configured/repositories --host /development` to expose a factory at `/development/git`; the existing filesystem and stream services are mounted alongside it. The filesystem remains read-only unless `--writable` is supplied; Git mutations are independently explicit Git requests and do not depend on that filesystem flag.

The host configures a repository-container directory. A `name` selects one direct child: `/configured/repositories/aos`. Names are single ASCII alphanumeric/dot/dash/underscore segments, begin with an alphanumeric character and have at most 64 characters. Repository directory symlinks and Git directories outside that repository are rejected. This excludes linked worktrees whose Git directory lives elsewhere; it is not an OS security sandbox. External processes can modify these directories concurrently.

## Open, discover and close

Send the factory `git.open` with `{"name":"aos"}`. It opens an existing repository without modifying it and replies `git.opened` with `{"address":"/development/git/aos","existing":false}`. Reopening an active child returns the same address with `existing:true`. The `existing` field means the actor was already open, not that the directory previously existed. An optional `mode:"init"` or `mode:"clone"` creates a new directory; clone also requires `url`. Both creation modes support `bare:true` and reject existing directories, including empty ones. A failed clone may leave a partial directory and is not rolled back automatically.

`git.list` returns `git.repositories` containing names and addresses of active children. Host registries own factory/child descriptions. Returned child addresses and result stream names are translated through remote-host aliases. The factory permits at most 32 active children and one opening operation at a time; busy requests fail explicitly.

Send a child `git.close` with `{}` to finish accepted work, release its repository, remove its outboxes and registration, and reply `git.closed`. It removes unconsumed result tickets owned by that child; an already opened transfer owns its ticket until completion/disconnect. It never deletes repository content. Each child accepts up to 16 queued operations, then reports busy; once close is queued, new operations are rejected. The close reply is sent by the still-registered child immediately before its synchronous registration cleanup. Host process shutdown releases OS resources; this is not persistent supervision or recovery.

## Operations

Send `git.run` to a child:

```json
{"operation":"log","args":{"limit":10}}
```

The reply `git.result` identifies the operation, `outcome:"completed"`, `encoding:"json"`, `bytes` and `stream:{"name":"/development/_streams/42"}`. Resolve and consume that stream through the ordinary AOS stream service. The bytes contain one JSON result, including patch text or UTF-8 blob text where appropriate. Errors use the standard actor error response. Git conflicts can be a completed operation with a `conflicts` array and repository state; completion does not mean conflict resolution or successful remote effects. An operation that completed but could not retain its result stream reports that distinction in its error. JSON result retention is capped at 4 MiB per operation; oversized results report that the operation completed but output could not be retained. Streams have the existing 30-second retention and 128-ticket host limit.

Unknown options and incorrectly typed options are rejected. Required options are **bold**. `authorName` and `authorEmail` are explicit commit identity, not authentication; no Git identity is inferred from environment/config. All mutations are explicit requests.

| Operation | Options | Behavior/result |
| --- | --- | --- |
| `status` | None | Index/worktree/untracked entries and repository state; at most 1000 records and `truncated` flag |
| `diff` | `cached:false`, `paths` | Working tree versus index, or index versus HEAD; pathspec filtering; patch text at most 1 MiB and `truncated` flag |
| `log` | `target:"HEAD"`, `limit:100` | Commit metadata in time order; limit 1–1000; reaching limit does not establish end of history |
| `show` | **`target`** | Commit metadata/message, or UTF-8 blob via revision such as `HEAD:src/main.rs`; blob limit 1 MiB; binary blobs rejected |
| `blame` | **`path`** | Relative tracked-file blame hunks, at most 1000 and `truncated` flag |
| `stage`, `unstage` | **`paths`** | Literal relative file paths; stage also records deletions; no implicit whole-tree add; traversal and `.git` paths rejected |
| `commit` | **`message`, `authorName`, `authorEmail`**, `secondParent` | Commit current index; conflicts rejected; resolving a merge requires explicit second parent |
| `branches` | None | Local/remote names and current-head indication, at most 1000 |
| `branch` | **`name`**, `target:"HEAD"`, `force:false` | Create local branch; overwrite is explicit |
| `delete-branch` | **`name`**, `force:false` | Delete local branch; current branch cannot be removed; unmerged branch requires force |
| `checkout` | **`target`**, `force:false` | Local branch name attaches HEAD; other commit revisions detach HEAD; safe checkout by default |
| `merge` | **`target`, `message`, `authorName`, `authorEmail`** | Up-to-date, fast-forward, automatic merge commit, or visible index/worktree conflicts |
| `conflicts` | None | Current conflict paths and repository state |
| `reset` | **`target`, `mode`** | Explicit `soft`, `mixed`, or `hard`; hard can discard working changes |
| `revert`, `cherry-pick` | **`target`, `message`, `authorName`, `authorEmail`** | Apply a non-merge commit, then commit or return conflicts; merge-commit mainline selection is not exposed |
| `rebase` | `action:"start"`, **`target` for start**, **`authorName`, `authorEmail` except abort** | Start/replay current branch onto target; `continue` after resolving/staging conflicts; `abort` restores libgit2 rebase state; no interactive edit/squash plan |
| `stash` | `action:"list"`, `index:0`, `message`, `includeUntracked:false`, **`authorName`, `authorEmail` for save** | `list`, `save`, `apply`, `pop`, `drop`; list at most 1000; libgit2 reports apply conflicts |
| `tags` | None | Tag names, at most 1000 |
| `tag` | **`name`**, `target:"HEAD"`, `force:false`, `message`, **`authorName`, `authorEmail` for annotated tag** | Lightweight by default; message selects annotated tag |
| `delete-tag` | **`name`** | Explicit local tag deletion |
| `remotes` | None | Remote names and configured URLs, at most 1000 |
| `remote` | **`name`, `url`**, `replace:false` | Create remote or explicitly replace its fetch URL |
| `delete-remote` | **`name`** | Remove remote configuration and associated remote-tracking references |
| `fetch` | **`remote`** | Fetch using the named remote's configured fetch refspecs |
| `pull` | **`remote`, `target`** | Fetch, then fast-forward only to explicit remote-tracking target; divergent histories require explicit merge/rebase |
| `push` | **`remote`, `refspecs`**, `force:false` | Explicit nonempty refspecs; a leading `+` also requires force; remote per-reference rejection is reported |
| `cleanup` | None | Clear operation metadata only; does not restore index/worktree and is not an abort/rollback |

The default build supports local/file and Git protocol remotes. Optional Cargo feature `git-https` enables HTTPS and requires OpenSSL development dependencies on Unix. SSH and credential helpers are not wired; authenticated transports need a future explicit credential interface. HTTPS compilation was unavailable in the initial environment because OpenSSL headers/libraries were absent, and the vendored fallback lacked Perl FindBin. Local bare remote fetch/push/clone/pull are tested. No Git executable hooks, shell aliases, arbitrary command options or user-credential loading are exposed. Libgit2 repository/global configuration still affects supported library behavior; the repository is not isolated from other OS actors.

## Observation and execution

All blocking libgit2 work runs on a blocking worker, serialized per repository; health, current state, subscriptions and registry discovery use the responsive actor mailbox. State exposes phase, current operation, completion count, last error and repository operation state. Independent `_state-changes` and `_events` outboxes publish revisioned state deltas and descriptive causal `git-started`, `git-completed`, `git-failed` activity. Factory opening and explicit close also have activity. These are actor reports, not crash-durable audit records. Stream activity is attributed to the Git producer.

Long-running remote operations currently have libgit2/transport timeout behavior and no AOS cancellation command. An AOS request timeout does not cancel a mutation, and close waits behind accepted work. No automatic retries, exactly-once effects, cross-process locking beyond Git's own locks, or rollback are promised. Git supports many additional commands/options; this table defines the implemented surface rather than CLI parity.

`cargo test -p aos-native --test git_hosts` runs the real source and client processes, remote registry lookup and stream alias translation, filesystem edits through named uploads, branch/commit/diff/merge/conflict/revert/cherry-pick/stash/rebase operations, local bare remote push/fetch/clone/pull, observations and cleanup. Repositories and remotes are temporary; failures retain their logs. Additional focused tests exercise protocol validation and responsiveness while a remote fetch is stalled.
