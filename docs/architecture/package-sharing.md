# Git as a package store

**Accepted December 26, 2026, not built yet.** This extends the [package architecture](packages.md). A [licence for AOS](#still-open) is still open.

An agent built `@demo/system-diagram` for you in AOS. You want it on GitHub, and you want to take in a fix that someone sends you there.

**The registry can keep a package's source in a git repository instead of its own storage.** Publishing then writes a commit and a tag. Agents still publish through the TypeScript editor and refer to the package by name and version, as they do for any other. A repository actor handles what only git has, such as push and fetch.

```mermaid
flowchart LR
  E["TypeScript editor"] -->|publish| R["Registry<br/>checks every version"]
  R -->|default| I["Internal storage"]
  R -->|linked packages:<br/>commit and tag| L["Local git repository"]
  L <-->|"push and fetch<br/>by the repository actor"| H["GitHub"]
```

[Stores](#where-source-is-kept) · [Publishing](#publishing-a-version) · [Repository actor](#the-repository-actor) · [Permissions](#who-may-do-what) · [Gaps](#what-has-to-change-first) · [Decisions](#decisions)

## Where source is kept

| Store | Used for | New versions come from |
| --- | --- | --- |
| Internal storage | Every package, unless you link it to a repository | The TypeScript editor |
| Git repository | Packages you link to it | The editor, or a [tagged version you accept](#installing-someone-elses-application) |
| AOS bundle | `@aos`, `@ipp`, `@aos/stage` and the other packages that come with AOS | The AOS git repository, loaded at startup as today |

- **Each package name has one store for new versions.** The registry refuses a version of that name from anywhere else. To change someone else's package or a bundled one, copy it under a name of your own.
- **The git repository is local and belongs to AOS.** It has no working files to edit by accident. GitHub is a remote of it, and a repository can have no remote at all.
- **Only source moves.** The registry still resolves dependencies, checks versions and keeps the compiled builds. For a version in git, its catalog holds the commit ID, the directory and a hash of the source.

This fits the code. The [registry](../../crates/aos-native/src/packages.rs) works on a catalog in memory, which it loads in one function and saves in another. Resolution, checks and builds never see where the source came from.

## What a repository looks like

A repository can hold several packages that belong together, such as the browser and server actors of one application.

```text
README.md                      yours
LICENSE                        yours
packages/system-diagram/
  package.json                 the package manifest
  index.ts                     a module
```

**The registry writes only the manifests and modules of linked packages.** You edit the README, licence and screenshots in the same repository, and publishing leaves them alone.

Each version has a tag named after its directory, such as `system-diagram-v1.1.0`. The tag's message lists the compiler and the exact dependency versions it was checked with, each with its source hash. The commit carries the author name and email you set for the repository, the version and an optional note. Actor addresses, host names and chat text are left out.

**To link a package,** create the repository on GitHub and choose which packages go in it. AOS commits the newest version of each on top of what is already there. Older versions stay in internal storage and are never pushed. If the repository already has the package, linking continues only when its source there matches a version this registry has.

## Publishing a version

1. The registry checks the source and everything that depends on it, as it does today.
2. It commits the source on top of the local branch.
3. It saves its catalog with the commit ID and the builds. **From here on the version exists.**
4. It moves the branch and adds the tag.

If the host stops partway, the next start finishes step 4, or drops a commit that the catalog does not list.

- **The catalog decides what is a version.** A commit or tag alone is not one. Someone can move or delete a tag, and the published version stays the same.
- **Publishing never waits for GitHub.** Pushing is a separate step.
- **The local branch gets package changes only through publishing.** Changes from GitHub wait beside it until you take them in.

The registry checks the source hash whenever it loads a version from git. If the repository is missing or damaged, the registry names the affected versions. Their compiled builds still start. Publishing anything they depend on waits until the source is back, because the registry could not check them. Fetching from GitHub brings back what was pushed.

## The repository actor

`/<host>/repositories` creates links, and each linked repository is an actor below it. Its state shows the local branch, GitHub's branch at the last fetch, versions not pushed yet, tagged versions you could accept and the current operation. You subscribe to that state like any other. The actor contacts GitHub only when asked and does not poll.

| Command | What it does |
| --- | --- |
| Fetch | Gets GitHub's branches and tags and keeps them apart from the registry's own |
| Push | Sends the branch and the tags of unpushed versions together, or nothing at all |
| Draft changes | Opens GitHub's changes as a draft in the TypeScript editor |
| Accept | Asks the registry to check a tagged version and add it |

### Pushing

**A push sends every version published since the last one,** including versions you have already replaced. A password in 1.1.0 becomes public even if 1.2.0 removed it. The review therefore lists each outgoing version with its changes and points out text that looks like a password or key. Your approval covers exactly those commits. To leave a version out, unlink the repository and link it again, which starts from GitHub's branch with only the newest version of each package. The skipped versions stay usable on this host.

AOS never force-pushes. Git refuses the push in two cases:

| GitHub has | What happens |
| --- | --- |
| Commits you do not have | AOS fetches them. If only other files changed, such as the README, it merges them and shows you the push again. If a package changed, you [take the change in](#taking-in-a-change-to-your-own-application) first |
| The same version number with different source | Your version keeps its number on this host and its tag is not pushed. You take in GitHub's changes and publish under a new number |

If the connection fails during a push, the outcome is unknown. A fetch shows whether the tags arrived.

AOS also warns before pushing in two cases:

- **A framework dependency names an exact version.** `@demo/system-diagram` asks for `@aos` `1.9.0`, so it cannot be installed on a host that has only 1.10.0. `^1.9.0` would work on both.
- **A dependency has no public source.** Others could not install the application.

### Taking in a change to your own application

Someone sends a pull request and you merge it on GitHub. **The merged code is not a version yet.**

1. AOS compares your local branch, GitHub's branch and the last commit they share.
2. The combined source opens as a draft in the [TypeScript editor](packages.md#authoring-through-the-typescript-editor). If both sides changed the same lines, the draft shows the conflict.
3. You or an agent finish it and publish the next version. Its commit joins both histories, so the next push goes through.

You can also raise the version and add the tag on GitHub, then accept that version. This works while you have no unpushed versions of your own.

### Installing someone else's application

Link their repository, fetch it and accept a version. The registry reads the source from the tagged commit, runs its usual checks and records that commit. The version keeps its number, and nothing is copied or committed again.

A repository can supply only the package names you linked to it, and never `@aos`. The manifest must state the same name and version as the tag. A manifest with extra fields, such as npm `scripts`, is refused, as it is today. AOS reads files straight from the commit, so no hooks, filters or submodules run.

| Dependency | What happens |
| --- | --- |
| Framework package | Uses your host's own copy. AOS tells you if its source differs from the one named in the tag, and the compile check decides. `@ipp/sdk` always has to match your own IPP host |
| Other package, already here | Uses your copy, with the same notice if the source differs |
| Other package, missing | You choose the repository it comes from |

**Installing gives a package no permissions.** Accepting a version compiles it and does not run it. Starting it needs its own approval, and its actors then request their own roles, [as today](ipp-worlds.md). The checks say nothing about what the code does or who wrote it, so read a stranger's code or have an agent review it before you start it.

## Who may do what

| Permission | Limited to | Allows |
| --- | --- | --- |
| Link | Operator | Choose the repository, packages, commit author and credential |
| Fetch | One repository | Get its branches and tags |
| Push | The commits shown in one review | Send them to GitHub |
| Accept | One tagged version | Add it to the registry if the checks pass |

Publishing and drafts keep the editor's own permissions.

**Pushing to a public repository asks you every time.** Others can copy a public push within seconds, and deleting it later does not take it back. For a private repository you can approve all pushes at once.

**Agents never see the GitHub credential.** The host keeps a token limited to the one repository. Installing from a public repository needs no token.

- The repository actor is written in TypeScript and runs git through the [process service](os-services.md#cargo-and-git), in a [required sandbox](../../crates/aos-native/PROCESS.md) that can reach only `github.com` and that one local repository.
- The sandbox allows HTTPS only, so the credential is a fine-grained access token. An SSH deploy key would not work.
- Only that actor may start this profile. Whoever chooses git's arguments can make it print the token.
- Required sandboxes work only on Linux today. On a Mac the registry can still publish into the local repository, and you push from it yourself until the [macOS backend](os-services.md#proposed-macos-backend) exists.

The registry itself has no credential and never contacts GitHub. It runs the installed git program on its local repositories, with your git configuration and hooks switched off. libgit2 stays [removed](os-services.md).

## What has to change first

| Today | Needed |
| --- | --- |
| [A bundle's version is skipped](../../crates/aos-native/src/packages.rs) if the registry has that version already. Different source goes unnoticed | Keep a source hash with each version and report a difference at startup |
| Framework source can change without a new version | The validation gate fails if it does. A version built from uncommitted source is marked, and pushing a package that uses it warns you |
| The editor can publish a new version of any package except `@aos`, bundled ones included | Refuse bundled names. The next bundle could use the same number for different source |
| The catalog file holds the source of every version | Let a version point to a commit instead |
| `typescript.publish` takes only a draft | Add an optional note for the commit |
| The application server has no git profile, and process profiles are fixed when the host starts | A sandboxed profile per linked repository, added when you link it |
| The [server editor](packages.md#authoring-through-the-typescript-editor) changes the text of existing modules only | Drafts that combine two sides and can add files or change the manifest |

**The first two already matter without GitHub.** On 25 December 2026, 10 of the 13 framework versions in the development server's registry matched no commit in the checkout it was built from. `@ipp@1.0.0` differed from every commit that has that version. If the registry were lost, that source could not be recovered from git. `@ipp/sdk` is not counted, because it is generated from the IPP checkout.

## Order of work

1. Source hashes, one store per name and the reports about differences. This is useful even without git.
2. The git store with a local repository and no remote.
3. The repository actor with fetch and push.
4. Accepting tagged versions.
5. Drafts that take in changes, once the editor can add files and change manifests. Until then, a merged change can come back as a version you tag on GitHub.

**A scratch test on 25 December covered the git side, without AOS code.** It wrote both versions of `@demo/system-diagram` from the development server's registry into a local repository and read them back unchanged. A second local repository stood in for GitHub. Git refused a push that was behind it and a push whose tag was already taken, and changed nothing there in either case. A README edited on that side merged without touching the package.

**To test the real thing,** use the real registry with a local repository as the remote. Stop the host between each pair of publishing steps and check what the next start finds. Move and delete tags. Merge a change on the other side, resolve a conflict and push again. Cut the connection during a push. Install on a second host whose framework differs. The sandbox refuses local addresses, so the sandboxed push needs a test repository on GitHub.

## Alternatives

| Option | Why not |
| --- | --- |
| Export chosen versions to a separate repository | Two copies of the same source that can differ, plus an export step and a release file. Its one advantage is that unshared versions never leave the host |
| Let the registry follow GitHub directly | A push would bypass the registry's checks, and publishing would need a network connection and a GitHub account |
| Sync both ways | Both sides accept changes, so nothing says which one is right when they differ |
| Keep every package in git | One mechanism instead of two. But most packages are never shared, and browser hosts cannot run git. The store can become the default later without changing how packages are used |

## Left out for now

- Sending a change back to someone else's repository from AOS
- Using the AOS repository as the store for `@aos`, `@ipp` and the other bundled packages. It would end the drift described above, and it needs a tag for each framework version first
- Images and other files that an application needs while it runs. Packages hold only `.ts` modules today
- Fixes to an older version after a newer one was published
- Signed versions that prove who made them
- Services other than GitHub. Each needs its own network rule and credential

## Decisions

Accepted by the maintainer on December 26, 2026:

1. **Git is a store inside the registry.** Each package name has one store, and the registry's checks decide what is a version. Hosts still do not push packages to each other.
2. **A push sends every version since the last one.** Combining them into one commit would make the commit on GitHub differ from the one the registry recorded.
3. **A tagged version can enter without the editor.** This is an exception to the rule that [only the editor publishes](packages.md#authoring-through-the-typescript-editor). No actor sends source: you approve a commit, and the registry reads it from git and checks it.
4. **Public pushes ask every time.** One approval per repository would be quicker, but an agent could then publish to the world unseen.
5. **Bundled packages change only in the AOS repository.** The editor will refuse new versions of packages such as `@ipp`, which it accepts today.

### Still open

**A licence for AOS.** The AOS repository is public and has none, so others have no clear right to use the framework packages that a shared application needs. The maintainer chooses it. The same question applies to IPP's SDK. It does not hold up the work above.
