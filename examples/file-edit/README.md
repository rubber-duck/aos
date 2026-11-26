# Shared file-edit job

A server editor spawns a child for each named edit job. Configure the parent with a filesystem actor address and a single root-relative file entry. Send `edit.open` with a child name. Its reply contains the name relative to the editor, so the caller can address the child through its own mount. Other authorized clients can discover the child through the server registry.

Read the child's state to obtain the file entry, the SHA-256 digest it last observed and the number of edits it has confirmed. Send `edit.lines` with that digest, a one-based start line, a delete count and replacement text. The filesystem checks the digest before changing the file. A stale digest produces a conflict. If another writer changed the file, read the current file and review the change before submitting a new edit.

A client returning after a lost reply can query the same child, subscribe to its state changes and read the file through a fresh named stream. A client that only holds observation permissions can inspect the edit. Applying a further edit requires permission for the child's `edit.lines` action.

The maintained [two-browser scenario](../../scripts/js/reconnect.test.mjs) uses separate Chromium contexts, a live native server and a disposable file. Run `npm run test:browser` with the [project build dependencies](../../docs/development/building.md). The fixture controller provisions scoped browser access. The scenario covers browser connection loss while the native server stays running.
