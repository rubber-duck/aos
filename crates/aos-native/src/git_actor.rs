//! Repository actors backed by libgit2. No Git CLI or arbitrary process execution.
use crate::{
    filesystem::{self, Streams},
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{Envelope, schema};
use git2::{Oid, Repository, Signature};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const OUTPUT_LIMIT: usize = 1024 * 1024;
const RECORD_LIMIT: usize = 1000;
const OPERATIONS: &[&str] = &[
    "status",
    "diff",
    "log",
    "show",
    "blame",
    "stage",
    "unstage",
    "commit",
    "branches",
    "branch",
    "delete-branch",
    "checkout",
    "merge",
    "reset",
    "revert",
    "cherry-pick",
    "rebase",
    "stash",
    "tags",
    "tag",
    "delete-tag",
    "remotes",
    "remote",
    "delete-remote",
    "fetch",
    "pull",
    "push",
    "conflicts",
    "cleanup",
];
type Children = Arc<Mutex<BTreeMap<String, Arc<Context>>>>;
type Installed = (
    Arc<Context>,
    smol::channel::Receiver<Envelope>,
    Vec<Arc<Context>>,
);

fn definition(input: bool, shape: Value, text: &str) -> Value {
    schema::definition(&[if input { "incoming" } else { "outgoing" }], shape, text)
}
fn describe(factory: bool) -> Value {
    let mut messages = BTreeMap::from([(
        "activity".into(),
        definition(
            false,
            schema::activity_schema(),
            "Causal Git operation activity",
        ),
    )]);
    if factory {
        messages.insert("git.open".into(), definition(true, schema::object(json!({"name":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"},"mode":{"enum":["open","init","clone"]},"url":{"type":"string","maxLength":4096},"bare":{"type":"boolean"}}), &["name"]), "Open a repository under the configured container; explicit init/clone can create one"));
        messages.insert(
            "git.opened".into(),
            definition(
                false,
                schema::object(
                    json!({"address":{"type":"string"},"existing":{"type":"boolean"}}),
                    &["address", "existing"],
                ),
                "Repository child address in the requesting host's namespace",
            ),
        );
        messages.insert(
            "git.list".into(),
            definition(
                true,
                schema::object(json!({}), &[]),
                "List currently open repository actors",
            ),
        );
        messages.insert(
            "git.repositories".into(),
            definition(
                false,
                schema::object(
                    json!({"repositories":{"type":"array","items":{"type":"object"}}}),
                    &["repositories"],
                ),
                "Open child actors",
            ),
        );
    } else {
        messages.insert("git.run".into(), definition(true, run_schema(), "Execute a serialized Git operation; see the native GIT.md option matrix. Results arrive as named streams, not shell output"));
        messages.insert("git.result".into(), definition(false, schema::object(json!({"operation":{"type":"string"},"stream":schema::stream_ref(),"bytes":{"type":"integer"},"encoding":{"const":"json"},"outcome":{"const":"completed"}}), &["operation","stream","bytes","encoding","outcome"]), "Operation completed; JSON result is available through the stream service"));
        messages.insert(
            "git.close".into(),
            definition(
                true,
                schema::object(json!({}), &[]),
                "Close after accepted work and remove child/outboxes; does not delete repository",
            ),
        );
        messages.insert(
            "git.closed".into(),
            definition(
                false,
                schema::object(json!({}), &[]),
                "Repository actor closed",
            ),
        );
    }
    schema::description(
        if factory {
            "git-factory"
        } else {
            "git-repository"
        },
        if factory {
            "Host-scoped Git repository factory; repository names select configured container children."
        } else {
            "Serialized standard Git operations using libgit2; health/state stay responsive. No shell passthrough, hooks or credential helper."
        },
        messages,
    )
}
fn install(host: &Arc<Host>, address: &str, description: Value, state: Value) -> Result<Installed> {
    let (ctx, inbox) = host.register(address, false, description, state)?;
    let existing: Vec<String> = ["_state-changes", "_events"]
        .into_iter()
        .map(|suffix| format!("{address}/{suffix}"))
        .filter(|address| host.record(address).is_ok())
        .collect();
    match outbox::start(host, &ctx) {
        Ok(outboxes) => Ok((ctx, inbox, outboxes)),
        Err(error) => {
            // outbox::start may have installed its first feed before failing.
            for suffix in ["_state-changes", "_events"] {
                let feed_address = format!("{address}/{suffix}");
                if !existing.contains(&feed_address)
                    && let Ok(record) = host.record(&feed_address)
                {
                    // Only remove a feed created for this source registration.
                    if record.description["actorType"] == "outbox" {
                        let _ = host.remove(&record.actor);
                    }
                }
            }
            let _ = host.remove(&ctx.actor);
            Err(error)
        }
    }
}
pub fn start(host: &Arc<Host>, streams: Arc<Streams>, root: &Path) -> Result<Arc<Context>> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("repository container must be a directory".into());
    }
    let (ctx, inbox, _outboxes) = install(
        host,
        &host.address("git"),
        describe(true),
        json!({"phase":"idle","repositories":[],"opening":null}),
    )?;
    let children: Children = Arc::new(Mutex::new(BTreeMap::new()));
    let actor = ctx.clone();
    smol::spawn(async move {
        let mut opening = false;
        let (finished, done) = smol::channel::bounded::<()>(1);
        loop {
            let next = smol::future::race(async { inbox.recv().await.ok() }, async {
                {
                    let _ = done.recv().await;
                    None
                }
            })
            .await;
            let Some(message) = next else {
                if inbox.is_closed() {
                    break;
                }
                opening = false;
                continue;
            };
            if let Err(error) = actor
                .validate(&message)
                .and_then(|()| actor.common(&message).map(|_| ()))
            {
                actor.error(&message, "invalid-message", error);
                continue;
            }
            if !message.message.kind.starts_with("git.") {
                continue;
            }
            if message.message.kind == "git.list" {
                let repositories: Vec<Value> = children
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(name, c)| json!({"name":name,"address":c.actor.address}))
                    .collect();
                let _ = actor.reply(
                    &message,
                    "git.repositories",
                    json!({"repositories":repositories}),
                );
                continue;
            }
            let name = message.message.payload["name"].as_str().unwrap().to_owned();
            if let Some(child) = children.lock().unwrap().get(&name) {
                if message
                    .message
                    .payload
                    .get("mode")
                    .is_some_and(|m| m != "open")
                {
                    actor.error(&message, "already-open", "repository is already open");
                } else {
                    let _ = actor.reply(
                        &message,
                        "git.opened",
                        json!({"address":child.actor.address,"existing":true}),
                    );
                }
                continue;
            }
            if opening {
                actor.error(&message, "busy", "factory is opening another repository");
                continue;
            }
            if children.lock().unwrap().len() >= 32 {
                actor.error(&message, "capacity", "at most 32 repositories may be open");
                continue;
            }
            opening = true;
            actor.mutate_state(&message, |s| {
                s["phase"] = json!("opening");
                s["opening"] = json!(name);
            });
            filesystem::activity(
                &actor,
                "git-opening",
                "Opening repository actor",
                &message,
                Some(&name),
            );
            let actor = actor.clone();
            let root = root.clone();
            let streams = streams.clone();
            let children = children.clone();
            let finished = finished.clone();
            smol::spawn(async move {
                let args = message.message.payload.clone();
                let requested = name.clone();
                let result = smol::unblock(move || open_repository(&root, &requested, &args))
                    .await
                    .and_then(|repo| {
                        spawn_repository(
                            &actor.host,
                            &name,
                            repo,
                            streams,
                            children.clone(),
                            actor.clone(),
                        )
                    });
                match result {
                    Ok(child) => {
                        children.lock().unwrap().insert(name.clone(), child.clone());
                        let _ = actor.reply(
                            &message,
                            "git.opened",
                            json!({"address":child.actor.address,"existing":false}),
                        );
                    }
                    Err(e) => actor.error(&message, "git-open-failed", e),
                }
                actor.mutate_state(&message, |s| {
                    s["phase"] = json!("idle");
                    s["opening"] = Value::Null;
                    s["repositories"] = json!(children.lock().unwrap().keys().collect::<Vec<_>>());
                });
                let _ = finished.send(()).await;
            })
            .detach();
        }
    })
    .detach();
    Ok(ctx)
}
fn open_repository(root: &Path, name: &str, args: &Value) -> Result<Repository> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !name.as_bytes()[0].is_ascii_alphanumeric()
    {
        return Err("invalid repository name".into());
    }
    let path = root.join(name);
    let mode = args["mode"].as_str().unwrap_or("open");
    if mode != "open" && path.symlink_metadata().is_ok() {
        return Err("init/clone requires a new repository directory".into());
    }
    let repo = match mode {
        "open" => {
            if path.canonicalize().map_err(|e| e.to_string())? != path {
                return Err("repository directory must not be a symlink".into());
            }
            Repository::open_ext(
                &path,
                git2::RepositoryOpenFlags::NO_SEARCH,
                std::iter::empty::<&Path>(),
            )
        }
        "init" => {
            if args["bare"].as_bool().unwrap_or(false) {
                Repository::init_bare(&path)
            } else {
                Repository::init(&path)
            }
        }
        "clone" => {
            let mut builder = git2::build::RepoBuilder::new();
            builder.bare(args["bare"].as_bool().unwrap_or(false));
            builder.clone(required(args, "url")?, &path)
        }
        _ => return Err("unsupported open mode".into()),
    }
    .map_err(|e| e.to_string())?;
    if !repo
        .path()
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(&path)
    {
        return Err("external Git directory is outside this repository scope".into());
    }
    Ok(repo)
}
fn spawn_repository(
    host: &Arc<Host>,
    name: &str,
    repo: Repository,
    streams: Arc<Streams>,
    children: Children,
    factory: Arc<Context>,
) -> Result<Arc<Context>> {
    let address = format!("{}/{}", host.address("git"), name);
    let (ctx, inbox, outboxes) = install(
        host,
        &address,
        describe(false),
        json!({"phase":"idle","operation":null,"completed":0,"lastError":null,"repositoryState":format!("{:?}",repo.state())}),
    )?;
    let (queue, work) = smol::channel::bounded::<Envelope>(16);
    let actor = ctx.clone();
    smol::spawn(async move {
        let mut closing = false;
        while let Ok(message) = inbox.recv().await {
            match actor
                .validate(&message)
                .and_then(|()| actor.common(&message))
            {
                Ok(true) => continue,
                Err(e) => {
                    actor.error(&message, "invalid-message", e);
                    continue;
                }
                Ok(false) => {}
            }
            if closing {
                actor.error(&message, "closing", "repository is closing");
                continue;
            }
            let close = message.message.kind == "git.close";
            if let Err(e) = queue.try_send(message.clone()) {
                actor.error(&message, "busy", e);
            } else if close {
                closing = true;
            }
        }
    })
    .detach();
    let actor = ctx.clone();
    let name = name.to_owned();
    smol::spawn(async move {
        let mut repo=repo;
        while let Ok(message)=work.recv().await {
            if message.message.kind=="git.close" {
                drop(repo);
                streams.revoke_producer(&actor.actor,&message);
                filesystem::activity(&actor,"git-closed","Closed repository actor",&message,Some(&name));
                let _=actor.reply(&message,"git.closed",json!({}));
                for outbox in outboxes {let _=actor.host.remove(&outbox.actor);}
                let _=actor.host.remove(&actor.actor);
                children.lock().unwrap().remove(&name);
                factory.mutate_state(&message,|s|s["repositories"]=json!(children.lock().unwrap().keys().collect::<Vec<_>>()));
                break;
            }
            let op=message.message.payload["operation"].as_str().unwrap().to_owned();
            actor.mutate_state(&message,|s| {s["phase"]=json!("running");s["operation"]=json!(op);s["lastError"]=Value::Null;});
            filesystem::activity(&actor,"git-started",&format!("Started {op}"),&message,Some(&name));
            let args=message.message.payload.get("args").cloned().unwrap_or(json!({})); let operation=op.clone();
            let (returned,result)=smol::unblock(move || {let result=execute(&mut repo,&operation,&args);(repo,result)}).await;repo=returned;
            let result=result.and_then(|result| {
                let bytes=serde_json::to_vec(&result).map_err(|e|e.to_string())?;
                let count=bytes.len(); let stream=streams.register_bytes_for(bytes,&message,&op,actor.clone()).map_err(|e|format!("operation completed but result stream could not be retained: {e}"))?;
                actor.reply(&message,"git.result",json!({"operation":op,"outcome":"completed","stream":stream,"bytes":count,"encoding":"json"}))
            });
            let error=result.err();
            filesystem::activity(&actor,if error.is_some(){"git-failed"}else{"git-completed"},&format!("{op}: {}",error.as_deref().unwrap_or("completed")),&message,Some(&name));
            actor.mutate_state(&message,|s| {s["phase"]=json!(if error.is_some(){"failed"}else{"idle"});s["operation"]=Value::Null;s["completed"]=json!(s["completed"].as_u64().unwrap_or(0)+1);s["lastError"]=json!(error);s["repositoryState"]=json!(format!("{:?}",repo.state()));});
            if let Some(error)=error {actor.error(&message,"git-failed",error);}
        }
    }).detach();
    Ok(ctx)
}
fn required<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} must be a nonempty string"))
}
fn signature(args: &Value) -> Result<Signature<'static>> {
    Signature::now(
        required(args, "authorName")?,
        required(args, "authorEmail")?,
    )
    .map_err(|e| e.to_string())
}
fn flag(args: &Value, key: &str) -> Result<bool> {
    match args.get(key) {
        None => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        _ => Err(format!("{key} must be boolean")),
    }
}
fn limit(args: &Value) -> Result<usize> {
    match args.get("limit") {
        None => Ok(100),
        Some(v) => v
            .as_u64()
            .filter(|n| *n > 0 && *n <= RECORD_LIMIT as u64)
            .map(|n| n as usize)
            .ok_or("limit must be 1..1000".into()),
    }
}
fn paths(args: &Value) -> Result<Vec<PathBuf>> {
    let paths = args["paths"]
        .as_array()
        .filter(|p| !p.is_empty())
        .ok_or("paths must be a nonempty array of literal relative file paths")?;
    paths
        .iter()
        .map(|p| {
            let p = Path::new(p.as_str().ok_or("path must be a string")?);
            if p.as_os_str().is_empty()
                || p.components()
                    .any(|c| !matches!(c, std::path::Component::Normal(_)))
                || p.components().any(|c| c.as_os_str() == ".git")
            {
                return Err("path must be relative, without traversal or .git".into());
            }
            Ok(p.to_owned())
        })
        .collect()
}
fn commit_value(repo: &Repository, oid: Oid) -> Result<Value> {
    let c = repo.find_commit(oid).map_err(|e| e.to_string())?;
    Ok(
        json!({"id":oid.to_string(),"summary":c.summary().ok().flatten(),"author":c.author().name().ok(),"time":c.time().seconds(),"parents":c.parent_ids().map(|p|p.to_string()).collect::<Vec<_>>()}),
    )
}
fn target<'a>(repo: &'a Repository, args: &Value) -> Result<git2::Commit<'a>> {
    repo.revparse_single(args["target"].as_str().unwrap_or("HEAD"))
        .and_then(|o| o.peel_to_commit())
        .map_err(|e| e.to_string())
}
fn conflicts(repo: &Repository) -> Result<Value> {
    let index = repo.index().map_err(|e| e.to_string())?;
    let mut paths = Vec::new();
    for c in index
        .conflicts()
        .map_err(|e| e.to_string())?
        .take(RECORD_LIMIT)
    {
        let c = c.map_err(|e| e.to_string())?;
        let path = c
            .our
            .or(c.their)
            .or(c.ancestor)
            .map(|e| String::from_utf8_lossy(&e.path).into_owned());
        paths.push(path);
    }
    Ok(json!({"conflicts":paths,"state":format!("{:?}",repo.state())}))
}
fn finish_commit(repo: &Repository, args: &Value, other: Option<Oid>) -> Result<Value> {
    if matches!(
        repo.state(),
        git2::RepositoryState::Rebase
            | git2::RepositoryState::RebaseInteractive
            | git2::RepositoryState::RebaseMerge
    ) {
        return Err("finish rebasing with rebase action:continue".into());
    }
    let sig = signature(args)?;
    let message = required(args, "message")?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("unresolved index conflicts".into());
    }
    let tree_id = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    let mut parents = Vec::new();
    if let Ok(head) = repo.head() {
        parents.push(head.peel_to_commit().map_err(|e| e.to_string())?);
    }
    if let Some(other) = other {
        parents.push(repo.find_commit(other).map_err(|e| e.to_string())?);
    } else if repo.state() == git2::RepositoryState::Merge {
        return Err("merge commit requires explicit secondParent".into());
    }
    let oid = repo
        .commit(
            Some("HEAD"),
            &sig,
            &sig,
            message,
            &tree,
            &parents.iter().collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
    if repo.state() != git2::RepositoryState::Clean {
        repo.cleanup_state().map_err(|e| e.to_string())?;
    }
    Ok(json!({"commit":oid.to_string()}))
}
fn merge(repo: &Repository, args: &Value, ff_only: bool) -> Result<Value> {
    if repo.state() != git2::RepositoryState::Clean {
        return Err("finish or clean existing Git operation before merge".into());
    }
    let commit = target(repo, args)?;
    let annotated = repo
        .find_annotated_commit(commit.id())
        .map_err(|e| e.to_string())?;
    let (analysis, _) = repo
        .merge_analysis(&[&annotated])
        .map_err(|e| e.to_string())?;
    if analysis.is_up_to_date() {
        return Ok(json!({"status":"up-to-date"}));
    }
    if analysis.is_fast_forward() || analysis.is_unborn() {
        let head = repo
            .find_reference("HEAD")
            .ok()
            .and_then(|h| h.symbolic_target().ok().flatten().map(str::to_owned))
            .ok_or("fast-forward requires an attached branch HEAD")?;
        let mut checkout = git2::build::CheckoutBuilder::new();
        checkout.safe();
        repo.checkout_tree(commit.as_object(), Some(&mut checkout))
            .map_err(|e| e.to_string())?;
        repo.reference(&head, commit.id(), true, "AOS fast-forward")
            .map_err(|e| e.to_string())?;
        repo.set_head(&head).map_err(|e| e.to_string())?;
        return Ok(json!({"status":"fast-forward","commit":commit.id().to_string()}));
    }
    if ff_only {
        return Err("non-fast-forward; use explicit merge or rebase".into());
    }
    repo.merge(&[&annotated], None, None)
        .map_err(|e| e.to_string())?;
    let index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return conflicts(repo);
    }
    let mut result = finish_commit(repo, args, Some(commit.id()))?;
    result["status"] = json!("merged");
    Ok(result)
}

fn execute(repo: &mut Repository, op: &str, args: &Value) -> Result<Value> {
    validate_args(op, args)?;
    let result: std::result::Result<Value, git2::Error> = (|| {
        Ok(match op {
            "status" => {
                let mut options = git2::StatusOptions::new();
                options.include_untracked(true).recurse_untracked_dirs(true);
                let all = repo.statuses(Some(&mut options))?;
                let entries: Vec<_> = all
                    .iter()
                    .take(RECORD_LIMIT)
                    .map(|e| json!({"path":e.path().ok(),"status":format!("{:?}",e.status())}))
                    .collect();
                json!({"entries":entries,"truncated":all.len()>RECORD_LIMIT,"state":format!("{:?}",repo.state())})
            }
            "log" => {
                let mut walk = repo.revwalk()?;
                walk.set_sorting(git2::Sort::TIME)?;
                walk.push(
                    repo.revparse_single(args["target"].as_str().unwrap_or("HEAD"))?
                        .id(),
                )?;
                let n = limit(args).map_err(|e| git2::Error::from_str(&e))?;
                let records = walk
                    .take(n)
                    .map(|id| {
                        id.map_err(|e| e.to_string())
                            .and_then(|id| commit_value(repo, id))
                    })
                    .collect::<Result<Vec<_>>>()
                    .map_err(|e| git2::Error::from_str(&e))?;
                json!({"commits":records,"limit":n})
            }
            "diff" => {
                let mut options = git2::DiffOptions::new();
                let old = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
                if let Some(paths) = args.get("paths") {
                    for p in paths
                        .as_array()
                        .ok_or_else(|| git2::Error::from_str("paths must be array"))?
                    {
                        options.pathspec(
                            p.as_str()
                                .ok_or_else(|| git2::Error::from_str("path must be string"))?,
                        );
                    }
                }
                let diff = if args["cached"].as_bool().unwrap_or(false) {
                    repo.diff_tree_to_index(old.as_ref(), None, Some(&mut options))?
                } else {
                    repo.diff_index_to_workdir(None, Some(&mut options))?
                };
                let mut bytes = Vec::new();
                let mut truncated = false;
                let r = diff.print(git2::DiffFormat::Patch, |_, _, line| {
                    if bytes.len() + line.content().len() + 1 > OUTPUT_LIMIT {
                        truncated = true;
                        return false;
                    }
                    if matches!(line.origin(), '+' | '-' | ' ') {
                        bytes.push(line.origin() as u8);
                    }
                    bytes.extend_from_slice(line.content());
                    true
                });
                if !truncated {
                    r?;
                }
                json!({"text":String::from_utf8_lossy(&bytes),"truncated":truncated})
            }
            "show" => {
                let spec = required(args, "target").map_err(|e| git2::Error::from_str(&e))?;
                let obj = repo.revparse_single(spec)?;
                if let Some(blob) = obj.as_blob() {
                    let data = blob.content();
                    if data.len() > OUTPUT_LIMIT {
                        return Err(git2::Error::from_str(
                            "blob exceeds 1 MiB; use filesystem stream for working files",
                        ));
                    }
                    let text=std::str::from_utf8(data).map_err(|_|git2::Error::from_str("show supports UTF-8 blobs; binary Git blobs are not exposed by this operation"))?;
                    json!({"id":obj.id().to_string(),"text":text})
                } else {
                    let c = obj.peel_to_commit()?;
                    let mut v =
                        commit_value(repo, c.id()).map_err(|e| git2::Error::from_str(&e))?;
                    v["message"] = json!(c.message().ok());
                    v
                }
            }
            "blame" => {
                let p = required(args, "path").map_err(|e| git2::Error::from_str(&e))?;
                let blame = repo.blame_file(Path::new(p), None)?;
                let hunks:Vec<_>=blame.iter().take(RECORD_LIMIT).map(|h|json!({"commit":h.final_commit_id().to_string(),"startLine":h.final_start_line(),"lines":h.lines_in_hunk(),"author":h.final_signature().and_then(|s|s.name().ok().map(str::to_owned))})).collect();
                json!({"hunks":hunks,"truncated":blame.len()>RECORD_LIMIT})
            }
            "branches" => {
                let entries = repo
                    .branches(None)?
                    .take(RECORD_LIMIT)
                    .map(|entry| {
                        entry.and_then(|(b, t)| {
                            Ok(json!({"name":b.name()?,"kind":format!("{t:?}"),"head":b.is_head()}))
                        })
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                json!({"branches":entries})
            }
            "branch" => {
                let name = required(args, "name").map_err(|e| git2::Error::from_str(&e))?;
                let c = target(repo, args).map_err(|e| git2::Error::from_str(&e))?;
                repo.branch(
                    name,
                    &c,
                    flag(args, "force").map_err(|e| git2::Error::from_str(&e))?,
                )?;
                json!({"branch":name})
            }
            "delete-branch" => {
                let name = required(args, "name").map_err(|e| git2::Error::from_str(&e))?;
                let mut branch = repo.find_branch(name, git2::BranchType::Local)?;
                if !flag(args, "force").map_err(|e| git2::Error::from_str(&e))? {
                    let head = repo.head()?.peel_to_commit()?.id();
                    let tip = branch.get().peel_to_commit()?.id();
                    if head != tip && !repo.graph_descendant_of(head, tip)? {
                        return Err(git2::Error::from_str(
                            "branch is not merged into HEAD; force:true is required",
                        ));
                    }
                }
                branch.delete()?;
                json!({"deleted":name})
            }
            "checkout" => {
                let name = required(args, "target").map_err(|e| git2::Error::from_str(&e))?;
                let obj = repo.revparse_single(name)?;
                let mut options = git2::build::CheckoutBuilder::new();
                if flag(args, "force").map_err(|e| git2::Error::from_str(&e))? {
                    options.force();
                } else {
                    options.safe();
                }
                repo.checkout_tree(&obj, Some(&mut options))?;
                if let Ok(branch) = repo.find_branch(name, git2::BranchType::Local) {
                    repo.set_head(branch.get().name()?)?;
                } else {
                    repo.set_head_detached(obj.peel_to_commit()?.id())?;
                }
                json!({"target":name})
            }
            "stage" => {
                let mut index = repo.index()?;
                for path in paths(args).map_err(|e| git2::Error::from_str(&e))? {
                    let workdir = repo.workdir().ok_or_else(|| {
                        git2::Error::from_str("bare repository has no working tree")
                    })?;
                    if workdir.join(&path).symlink_metadata().is_ok() {
                        index.add_path(&path)?;
                    } else {
                        index.remove_path(&path)?;
                    }
                }
                index.write()?;
                json!({"staged":true})
            }
            "unstage" => {
                let obj = repo
                    .head()
                    .ok()
                    .and_then(|h| h.peel(git2::ObjectType::Commit).ok());
                repo.reset_default(
                    obj.as_ref(),
                    paths(args).map_err(|e| git2::Error::from_str(&e))?,
                )?;
                json!({"unstaged":true})
            }
            "reset" => {
                let obj = repo.revparse_single(
                    required(args, "target").map_err(|e| git2::Error::from_str(&e))?,
                )?;
                let mode = match required(args, "mode").map_err(|e| git2::Error::from_str(&e))? {
                    "soft" => git2::ResetType::Soft,
                    "mixed" => git2::ResetType::Mixed,
                    "hard" => git2::ResetType::Hard,
                    _ => return Err(git2::Error::from_str("mode must be soft, mixed or hard")),
                };
                repo.reset(&obj, mode, None)?;
                json!({"reset":obj.id().to_string()})
            }
            "tags" => {
                let tags = repo.tag_names(None)?;
                json!({"tags":tags.iter().filter_map(|n|n.ok().flatten()).take(RECORD_LIMIT).collect::<Vec<_>>()})
            }
            "tag" => {
                let name = required(args, "name").map_err(|e| git2::Error::from_str(&e))?;
                let obj = repo.revparse_single(args["target"].as_str().unwrap_or("HEAD"))?;
                let force = flag(args, "force").map_err(|e| git2::Error::from_str(&e))?;
                let oid = if let Some(msg) = args["message"].as_str() {
                    repo.tag(
                        name,
                        &obj,
                        &signature(args).map_err(|e| git2::Error::from_str(&e))?,
                        msg,
                        force,
                    )?
                } else {
                    repo.tag_lightweight(name, &obj, force)?
                };
                json!({"tag":name,"id":oid.to_string()})
            }
            "delete-tag" => {
                repo.tag_delete(required(args, "name").map_err(|e| git2::Error::from_str(&e))?)?;
                json!({"deleted":true})
            }
            "remotes" => {
                let names = repo.remotes()?;
                let remotes = names
                    .iter()
                    .filter_map(|n|n.ok().flatten())
                    .take(RECORD_LIMIT)
                    .map(|n| {
                        repo.find_remote(n)
                            .map(|r| json!({"name":n,"url":r.url().ok(),"pushUrl":r.pushurl().ok().flatten()}))
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                json!({"remotes":remotes})
            }
            "remote" => {
                let name = required(args, "name").map_err(|e| git2::Error::from_str(&e))?;
                let url = required(args, "url").map_err(|e| git2::Error::from_str(&e))?;
                if flag(args, "replace").map_err(|e| git2::Error::from_str(&e))? {
                    repo.remote_set_url(name, url)?;
                } else {
                    repo.remote(name, url)?;
                }
                json!({"remote":name})
            }
            "delete-remote" => {
                repo.remote_delete(required(args, "name").map_err(|e| git2::Error::from_str(&e))?)?;
                json!({"deleted":true})
            }
            "fetch" | "pull" => {
                let name = required(args, "remote").map_err(|e| git2::Error::from_str(&e))?;
                repo.find_remote(name)?.fetch(&[] as &[&str], None, None)?;
                json!({"fetched":name})
            }
            "push" => {
                let name = required(args, "remote").map_err(|e| git2::Error::from_str(&e))?;
                let specs = args["refspecs"]
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(|| {
                        git2::Error::from_str("push requires explicit nonempty refspecs")
                    })?;
                let refs = specs
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .ok_or_else(|| git2::Error::from_str("refspec must be string"))
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                if refs.iter().any(|r| r.starts_with('+'))
                    && !flag(args, "force").map_err(|e| git2::Error::from_str(&e))?
                {
                    return Err(git2::Error::from_str("force refspec requires force:true"));
                }
                let rejected = Arc::new(Mutex::new(Vec::new()));
                let errors = rejected.clone();
                let mut cb = git2::RemoteCallbacks::new();
                cb.push_update_reference(move |reference, error| {
                    if let Some(error) = error {
                        errors.lock().unwrap().push(format!("{reference}: {error}"));
                    }
                    Ok(())
                });
                let mut options = git2::PushOptions::new();
                options.remote_callbacks(cb);
                repo.find_remote(name)?.push(&refs, Some(&mut options))?;
                if !rejected.lock().unwrap().is_empty() {
                    return Err(git2::Error::from_str(&rejected.lock().unwrap().join(", ")));
                }
                json!({"pushed":refs})
            }
            "cleanup" => {
                repo.cleanup_state()?;
                json!({"state":"Clean","note":"metadata cleared; working tree/index not reverted"})
            }
            // Operations with borrow-sensitive state or common Result helpers are below.
            "commit" | "merge" | "revert" | "cherry-pick" | "rebase" | "stash" | "conflicts" => {
                Value::Null
            }
            _ => return Err(git2::Error::from_str("unsupported operation")),
        })
    })();
    let result = result.map_err(|e| e.to_string())?;
    match op {
        "commit" => {
            let other = args["secondParent"]
                .as_str()
                .map(|s| {
                    repo.revparse_single(s)
                        .and_then(|o| o.peel_to_commit())
                        .map(|c| c.id())
                        .map_err(|e| e.to_string())
                })
                .transpose()?;
            finish_commit(repo, args, other)
        }
        "merge" => merge(repo, args, false),
        "pull" => {
            if args["target"].as_str().is_none() {
                return Err("fetch completed; pull requires explicit target (e.g. refs/remotes/origin/main)".into());
            }
            merge(repo, args, true)
        }
        "conflicts" => conflicts(repo),
        "revert" | "cherry-pick" => {
            if repo.state() != git2::RepositoryState::Clean {
                return Err("finish existing Git operation before applying another commit".into());
            }
            let c = target(repo, args)?;
            if op == "revert" {
                repo.revert(&c, None)
            } else {
                repo.cherrypick(&c, None)
            }
            .map_err(|e| e.to_string())?;
            if repo.index().map_err(|e| e.to_string())?.has_conflicts() {
                conflicts(repo)
            } else {
                finish_commit(repo, args, None)
            }
        }
        "rebase" => rebase(repo, args),
        "stash" => stash(repo, args),
        _ => Ok(result),
    }
}
fn rebase(repo: &Repository, args: &Value) -> Result<Value> {
    let action = args["action"].as_str().unwrap_or("start");
    if action == "start" && repo.state() != git2::RepositoryState::Clean {
        return Err("finish existing Git operation before rebase".into());
    }
    let mut reb = if action == "start" {
        let c = target(repo, args)?;
        let upstream = repo
            .find_annotated_commit(c.id())
            .map_err(|e| e.to_string())?;
        repo.rebase(None, Some(&upstream), None, None)
            .map_err(|e| e.to_string())?
    } else {
        repo.open_rebase(None).map_err(|e| e.to_string())?
    };
    if action == "abort" {
        reb.abort().map_err(|e| e.to_string())?;
        return Ok(json!({"status":"aborted"}));
    }
    if !matches!(action, "start" | "continue") {
        return Err("rebase action must be start, continue or abort".into());
    }
    let sig = signature(args)?;
    if action == "continue" {
        match reb.commit(None, &sig, None) {
            Ok(_) => {}
            Err(e) if e.code() == git2::ErrorCode::Applied => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    while let Some(next) = reb.next() {
        next.map_err(|e| e.to_string())?;
        if repo.index().map_err(|e| e.to_string())?.has_conflicts() {
            return conflicts(repo);
        }
        match reb.commit(None, &sig, None) {
            Ok(_) => {}
            Err(e) if e.code() == git2::ErrorCode::Applied => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    reb.finish(Some(&sig)).map_err(|e| e.to_string())?;
    Ok(json!({"status":"rebased"}))
}
fn stash(repo: &mut Repository, args: &Value) -> Result<Value> {
    let index = args["index"].as_u64().unwrap_or(0) as usize;
    match args["action"].as_str().unwrap_or("list") {
        "list" => {
            let mut stashes = Vec::new();
            repo.stash_foreach(|index, name, id| {
                stashes.push(json!({"index":index,"name":name,"id":id.to_string()}));
                stashes.len() < RECORD_LIMIT
            })
            .map_err(|e| e.to_string())?;
            Ok(json!({"stashes":stashes}))
        }
        "save" => {
            let sig = signature(args)?;
            let flags = if flag(args, "includeUntracked")? {
                git2::StashFlags::INCLUDE_UNTRACKED
            } else {
                git2::StashFlags::DEFAULT
            };
            let id = repo
                .stash_save(
                    &sig,
                    args["message"].as_str().unwrap_or("AOS stash"),
                    Some(flags),
                )
                .map_err(|e| e.to_string())?;
            Ok(json!({"stash":id.to_string()}))
        }
        "apply" => {
            repo.stash_apply(index, None).map_err(|e| e.to_string())?;
            Ok(json!({"applied":index}))
        }
        "pop" => {
            repo.stash_pop(index, None).map_err(|e| e.to_string())?;
            Ok(json!({"popped":index}))
        }
        "drop" => {
            repo.stash_drop(index).map_err(|e| e.to_string())?;
            Ok(json!({"dropped":index}))
        }
        _ => Err("stash action must be list, save, apply, pop or drop".into()),
    }
}

fn validate_args(op: &str, args: &Value) -> Result<()> {
    let allowed = operation_options(op)?;
    let map = args.as_object().ok_or("args must be an object")?;
    for (key, value) in map {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unsupported {op} option: {key}"));
        }
        match key.as_str() {
            "force" | "cached" | "includeUntracked" | "replace" => {
                if !value.is_boolean() {
                    return Err(format!("{key} must be boolean"));
                }
            }
            "limit" => {
                limit(args)?;
            }
            "index" => {
                if value.as_u64().is_none() {
                    return Err("index must be a nonnegative integer".into());
                }
            }
            "paths" | "refspecs" => {
                if !value.as_array().is_some_and(|a| {
                    !a.is_empty()
                        && a.len() <= RECORD_LIMIT
                        && a.iter().all(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                }) {
                    return Err(format!("{key} must contain 1..1000 nonempty strings"));
                }
            }
            _ => {
                if !value.is_string() {
                    return Err(format!("{key} must be a string"));
                }
            }
        }
    }
    let mandatory = required_options(op);
    for key in mandatory {
        if !map.contains_key(*key) {
            return Err(format!("missing {key}"));
        }
    }
    if matches!(op, "commit" | "merge" | "revert" | "cherry-pick")
        || (op == "tag" && args.get("message").is_some())
        || (op == "stash" && args["action"] == "save")
        || (op == "rebase" && args["action"] != "abort")
    {
        signature(args)?;
    }
    if op == "rebase" {
        let action = args["action"].as_str().unwrap_or("start");
        if !matches!(action, "start" | "continue" | "abort") {
            return Err("invalid rebase action".into());
        }
        if action == "start" {
            required(args, "target")?;
        }
    }
    if op == "blame" {
        paths(&json!({"paths":[args["path"]]}))?;
    }
    Ok(())
}

fn operation_options(op: &str) -> Result<&'static [&'static str]> {
    Ok(match op {
        "status" | "branches" | "tags" | "remotes" | "conflicts" | "cleanup" => &[],
        "log" => &["target", "limit"],
        "diff" => &["cached", "paths"],
        "show" => &["target"],
        "blame" => &["path"],
        "stage" | "unstage" => &["paths"],
        "commit" => &["message", "authorName", "authorEmail", "secondParent"],
        "branch" => &["name", "target", "force"],
        "delete-branch" => &["name", "force"],
        "checkout" => &["target", "force"],
        "merge" | "revert" | "cherry-pick" => &["target", "message", "authorName", "authorEmail"],
        "reset" => &["target", "mode"],
        "rebase" => &["target", "action", "authorName", "authorEmail"],
        "stash" => &[
            "action",
            "index",
            "message",
            "includeUntracked",
            "authorName",
            "authorEmail",
        ],
        "tag" => &[
            "name",
            "target",
            "message",
            "authorName",
            "authorEmail",
            "force",
        ],
        "delete-tag" | "delete-remote" => &["name"],
        "remote" => &["name", "url", "replace"],
        "fetch" => &["remote"],
        "pull" => &["remote", "target"],
        "push" => &["remote", "refspecs", "force"],
        _ => return Err("unknown Git operation".into()),
    })
}
fn required_options(op: &str) -> &'static [&'static str] {
    match op {
        "show" | "checkout" => &["target"],
        "blame" => &["path"],
        "stage" | "unstage" => &["paths"],
        "commit" => &["message", "authorName", "authorEmail"],
        "merge" | "revert" | "cherry-pick" => &["target", "message", "authorName", "authorEmail"],
        "branch" | "delete-branch" | "tag" | "delete-tag" | "delete-remote" => &["name"],
        "reset" => &["target", "mode"],
        "remote" => &["name", "url"],
        "fetch" => &["remote"],
        "pull" => &["remote", "target"],
        "push" => &["remote", "refspecs"],
        _ => &[],
    }
}

fn run_schema() -> Value {
    let alternatives:Vec<Value>=OPERATIONS.iter().map(|op|{
        let properties:serde_json::Map<String,Value>=operation_options(op).unwrap().iter().map(|key|{
            let property=match *key {
                "force"|"cached"|"includeUntracked"|"replace"=>json!({"type":"boolean","default":false}),
                "limit"=>json!({"type":"integer","minimum":1,"maximum":1000,"default":100}),
                "index"=>json!({"type":"integer","minimum":0,"default":0}),
                "paths"|"refspecs"=>json!({"type":"array","minItems":1,"maxItems":1000,"items":{"type":"string","minLength":1}}),
                "mode"=>json!({"enum":["soft","mixed","hard"]}),
                "action" if *op=="rebase"=>json!({"enum":["start","continue","abort"],"default":"start"}),
                "action"=>json!({"enum":["list","save","apply","pop","drop"],"default":"list"}),
                _=>json!({"type":"string","minLength":1}),
            };((*key).into(),property)
        }).collect();
        let required=if required_options(op).is_empty(){vec!["operation"]}else{vec!["operation","args"]};
        schema::object(json!({"operation":{"const":op},"args":schema::object(Value::Object(properties),required_options(op))}),&required)
    }).collect();
    json!({"oneOf":alternatives})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        registry,
        runtime::{deadline, start_standard},
    };
    use std::time::Duration;

    #[test]
    fn malformed_mutations_do_not_change_git_state_and_unmerged_branch_needs_force() {
        let temp = tempfile::tempdir().unwrap();
        let mut repo = Repository::init(temp.path()).unwrap();
        std::fs::write(temp.path().join("a"), "base").unwrap();
        execute(&mut repo, "stage", &json!({"paths":["a"]})).unwrap();
        let author =
            json!({"authorName":"Test","authorEmail":"test@example.invalid","message":"base"});
        let base = execute(&mut repo, "commit", &author).unwrap()["commit"]
            .as_str()
            .unwrap()
            .to_owned();
        for (op, args) in [
            (
                "reset",
                json!({"target":"HEAD","mode":"hard","surprise":true}),
            ),
            ("rebase", json!({"target":"HEAD","action":"start"})),
            ("merge", json!({"target":"HEAD"})),
            ("stage", json!({"paths":["../outside"]})),
            ("branch", json!({"name":"other","force":"yes"})),
        ] {
            assert!(
                execute(&mut repo, op, &args).is_err(),
                "{op} accepted invalid input"
            );
            assert_eq!(repo.state(), git2::RepositoryState::Clean);
            assert_eq!(repo.head().unwrap().target().unwrap().to_string(), base);
        }
        execute(&mut repo, "branch", &json!({"name":"other"})).unwrap();
        execute(&mut repo, "checkout", &json!({"target":"other"})).unwrap();
        std::fs::write(temp.path().join("b"), "feature").unwrap();
        execute(&mut repo, "stage", &json!({"paths":["b"]})).unwrap();
        execute(&mut repo, "commit", &author).unwrap();
        execute(&mut repo, "checkout", &json!({"target":base})).unwrap();
        assert!(execute(&mut repo, "delete-branch", &json!({"name":"other"})).is_err());
        execute(
            &mut repo,
            "delete-branch",
            &json!({"name":"other","force":true}),
        )
        .unwrap();
        assert!(
            serde_json::to_vec(&describe(false)).unwrap().len() < 48 * 1024,
            "description must fit remote control envelope"
        );
    }

    #[test]
    fn repository_health_and_discovery_remain_responsive_during_stalled_fetch() {
        smol::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            Repository::init(temp.path().join("aos")).unwrap();
            let host = Host::new("/git-test");
            registry::start(&host).unwrap();
            let streams =
                filesystem::start(&host, temp.path(), "ws://127.0.0.1:1".into(), false).unwrap();
            start(&host, streams.clone(), temp.path()).unwrap();
            let (caller, inbox) = host
                .register(
                    &host.address("caller"),
                    false,
                    schema::description("test", "Git responsiveness", BTreeMap::new()),
                    json!({}),
                )
                .unwrap();
            start_standard(caller.clone(), inbox);
            caller
                .call("/git-test/git", "git.open", json!({"name":"aos"}), None)
                .await
                .unwrap();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let (ready, accepted) = smol::channel::bounded(1);
            let (release, wait) = std::sync::mpsc::channel();
            let server = std::thread::spawn(move || {
                let (socket, _) = listener.accept().unwrap();
                ready.try_send(()).unwrap();
                let _ = wait.recv_timeout(Duration::from_secs(5));
                drop(socket);
            });
            let retained=caller.call("/git-test/git/aos","git.run",json!({"operation":"remote","args":{"name":"stall","url":format!("git://127.0.0.1:{port}/repository")}}),None).await.unwrap();
            let querying = caller.clone();
            let fetch = smol::spawn(async move {
                querying
                    .call(
                        "/git-test/git/aos",
                        "git.run",
                        json!({"operation":"fetch","args":{"remote":"stall"}}),
                        None,
                    )
                    .await
            });
            deadline(Duration::from_secs(3), async {
                accepted.recv().await.map_err(|e| e.to_string())
            })
            .await
            .unwrap();
            let checks = async {
                caller
                    .call("/git-test/git/aos", "health", json!({}), None)
                    .await?;
                let state = caller
                    .call("/git-test/git/aos", "get-state", json!({}), None)
                    .await?;
                assert_eq!(state.message.payload["state"]["phase"], "running");
                caller
                    .call(
                        "/git-test/_registry",
                        "registry.describe",
                        json!({"address":"/git-test/git/aos"}),
                        None,
                    )
                    .await?;
                Result::<()>::Ok(())
            };
            let result = deadline(Duration::from_secs(1), checks).await;
            release.send(()).unwrap();
            server.join().unwrap();
            result.unwrap();
            assert!(fetch.await.is_err());
            caller
                .call("/git-test/git/aos", "git.close", json!({}), None)
                .await
                .unwrap();
            assert!(
                streams
                    .take(retained.message.payload["stream"]["name"].as_str().unwrap())
                    .is_err()
            );
            assert!(host.record("/git-test/git/aos").is_err());
            assert!(host.record("/git-test/git/aos/_events").is_err());
            assert!(host.record("/git-test/git/aos/_state-changes").is_err());
        });
    }

    #[test]
    fn rejected_child_registration_preserves_existing_system_actor() {
        let host = Host::new("/git-test");
        let (existing, _) = host
            .register(
                "/git-test/git/aos/_events",
                true,
                schema::description("test", "Existing actor", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        assert!(install(&host, "/git-test/git/aos", describe(false), json!({})).is_err());
        assert_eq!(
            host.record(&existing.actor.address).unwrap().actor,
            existing.actor
        );
        assert!(host.record("/git-test/git/aos").is_err());
        assert!(host.record("/git-test/git/aos/_state-changes").is_err());
    }
}

#[cfg(test)]
mod rebase_tests {
    use super::*;
    fn commit_file(repo: &mut Repository, text: &str) -> String {
        std::fs::write(repo.workdir().unwrap().join("a"), text).unwrap();
        execute(repo, "stage", &json!({"paths":["a"]})).unwrap();
        execute(
            repo,
            "commit",
            &json!({"authorName":"Test","authorEmail":"test@example.invalid","message":text}),
        )
        .unwrap()["commit"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    #[test]
    fn rebase_conflicts_can_be_resolved_or_aborted() {
        let temp = tempfile::tempdir().unwrap();
        let mut repo = Repository::init(temp.path()).unwrap();
        let base = commit_file(&mut repo, "base\n");
        let main = repo.head().unwrap().shorthand().unwrap().to_owned();
        execute(&mut repo, "branch", &json!({"name":"feature"})).unwrap();
        execute(&mut repo, "checkout", &json!({"target":"feature"})).unwrap();
        let feature = commit_file(&mut repo, "feature\n");
        execute(&mut repo, "checkout", &json!({"target":main})).unwrap();
        let main_tip = commit_file(&mut repo, "main\n");
        execute(&mut repo, "checkout", &json!({"target":"feature"})).unwrap();
        let start = json!({"target":main,"authorName":"Test","authorEmail":"test@example.invalid"});
        let conflict = execute(&mut repo, "rebase", &start).unwrap();
        assert!(!conflict["conflicts"].as_array().unwrap().is_empty());
        execute(&mut repo, "rebase", &json!({"action":"abort"})).unwrap();
        assert_eq!(repo.head().unwrap().target().unwrap().to_string(), feature);
        assert_eq!(repo.state(), git2::RepositoryState::Clean);
        execute(&mut repo, "rebase", &start).unwrap();
        std::fs::write(repo.workdir().unwrap().join("a"), "resolved\n").unwrap();
        execute(&mut repo, "stage", &json!({"paths":["a"]})).unwrap();
        let result = execute(
            &mut repo,
            "rebase",
            &json!({"action":"continue","authorName":"Test","authorEmail":"test@example.invalid"}),
        )
        .unwrap();
        assert_eq!(result["status"], "rebased");
        assert_eq!(repo.state(), git2::RepositoryState::Clean);
        assert!(
            repo.graph_descendant_of(
                repo.head().unwrap().target().unwrap(),
                Oid::from_str(&main_tip).unwrap()
            )
            .unwrap()
        );
        assert_ne!(repo.head().unwrap().target().unwrap().to_string(), base);
    }
}
