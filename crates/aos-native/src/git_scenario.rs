//! Maintained Git factory/repository exercise through a real remote AOS host.
use crate::{
    actors,
    file_tools::FilesystemTools,
    outbox, registry,
    runtime::{Context, Host, Result},
    transport,
};
use aos_core::schema;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

async fn operation(ctx: &Context, target: &str, op: &str, args: Value) -> Result<Value> {
    let reply = ctx
        .call(target, "git.run", json!({"operation":op,"args":args}), None)
        .await
        .map_err(|e| format!("{op}: {e}"))?;
    let resolved = ctx
        .call(
            "/server/_streams",
            "resolve",
            reply.message.payload["stream"].clone(),
            Some(&reply),
        )
        .await?;
    let payload = resolved.message.payload;
    let bytes = transport::read_stream(
        payload["endpoint"].as_str().unwrap(),
        &ctx.host
            .native_resource_name(payload["name"].as_str().unwrap())?,
        transport::ReadOptions::default(),
        |_| {},
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}
fn author(message: &str) -> Value {
    json!({"message":message,"authorName":"AOS Fixture","authorEmail":"fixture@example.invalid"})
}
async fn write(ctx: &Context, path: &str, text: &str) -> Result<()> {
    let cause = ctx.host.envelope(
        &ctx.actor,
        "/server/filesystem",
        "health",
        json!({}),
        None,
        false,
    );
    FilesystemTools::new(ctx, "/server/filesystem", &cause)
        .call(
            "write_file",
            &json!({"file_path":path,"content":text,"overwrite":true}),
        )
        .await?;
    Ok(())
}
async fn save(ctx: &Context, target: &str, paths: &[&str], message: &str) -> Result<String> {
    operation(ctx, target, "stage", json!({"paths":paths})).await?;
    Ok(
        operation(ctx, target, "commit", author(message)).await?["commit"]
            .as_str()
            .unwrap()
            .to_owned(),
    )
}
fn ensure(value: bool, error: &str) -> Result<()> {
    if value { Ok(()) } else { Err(error.into()) }
}
pub async fn run(endpoint: &str, output: &Path, remote: &str) -> Result<()> {
    let host = Host::new("/review");
    registry::start(&host)?;
    let (driver, _inbox) = host.register(
        &host.address("_git-driver"),
        true,
        actors::with_client_protocol(schema::description(
            "git-driver",
            "Git integration exercise",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    outbox::start(&host, &driver)?;
    let (_, timeline) = actors::start_observer(&host)?;
    let connection = transport::connect(host.clone(), endpoint, "/server").await?;
    let result = exercise(&driver, &timeline, remote).await;
    std::fs::create_dir_all(output).map_err(|e| e.to_string())?;
    std::fs::write(
        output.join("git-events.json"),
        serde_json::to_vec_pretty(&*timeline.lock().unwrap()).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let cleanup = transport::shutdown(&host, connection).await;
    result.and(cleanup)?;
    println!("{}", json!({"event":"git-complete"}));
    Ok(())
}
async fn exercise(ctx: &Context, timeline: &actors::Timeline, remote: &str) -> Result<()> {
    let opened = ctx
        .call(
            "/server/git",
            "git.open",
            json!({"name":"aos","mode":"init"}),
            None,
        )
        .await?;
    let target = opened.message.payload["address"]
        .as_str()
        .ok_or("missing child address")?;
    ensure(
        target == "/server/git/aos",
        "child address not translated through host alias",
    )?;
    let desc = ctx
        .call(
            "/server/_registry",
            "registry.describe",
            json!({"address":target}),
            None,
        )
        .await?;
    ensure(
        desc.message.payload["description"]["actorType"] == "git-repository",
        "missing host-owned child description",
    )?;
    ctx.call("/review/observer", "watch", json!({"source":target}), None)
        .await?;
    ensure(
        ctx.call(target, "health", json!({}), None)
            .await?
            .message
            .kind
            == "healthy",
        "child unhealthy",
    )?;
    ensure(
        ctx.call("/server/git", "git.open", json!({"name":"../escape"}), None)
            .await
            .is_err(),
        "factory accepted traversal",
    )?;
    ensure(
        ctx.call(
            "/server/git",
            "git.open",
            json!({"name":"aos","mode":"init"}),
            None,
        )
        .await
        .is_err(),
        "init clobbered open repository",
    )?;
    ensure(
        operation(ctx, target, "reset", json!({"target":"HEAD"}))
            .await
            .is_err(),
        "reset accepted missing explicit mode",
    )?;
    write(ctx, "aos/file.txt", "one\n").await?;
    let status = operation(ctx, target, "status", json!({})).await?;
    ensure(
        status["entries"].as_array().unwrap().len() == 1,
        "untracked file not reported",
    )?;
    let initial = save(ctx, target, &["file.txt"], "initial").await?;
    ensure(
        operation(ctx, target, "show", json!({"target":"missing-revision"}))
            .await
            .is_err(),
        "unknown revision succeeded",
    )?;
    let branches = operation(ctx, target, "branches", json!({})).await?;
    let main = branches["branches"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["head"] == true)
        .unwrap()["name"]
        .as_str()
        .unwrap()
        .to_owned();
    ensure(
        operation(ctx, target, "show", json!({"target":"HEAD:file.txt"})).await?["text"] == "one\n",
        "show bytes wrong",
    )?;
    ensure(
        operation(ctx, target, "blame", json!({"path":"file.txt"})).await?["hunks"]
            .as_array()
            .unwrap()
            .len()
            == 1,
        "blame wrong",
    )?;
    write(ctx, "aos/file.txt", "two\n").await?;
    ensure(
        operation(ctx, target, "diff", json!({})).await?["text"]
            .as_str()
            .unwrap()
            .contains("+two"),
        "working diff missing",
    )?;
    operation(ctx, target, "stage", json!({"paths":["file.txt"]})).await?;
    ensure(
        operation(ctx, target, "diff", json!({"cached":true})).await?["text"]
            .as_str()
            .unwrap()
            .contains("+two"),
        "cached diff missing",
    )?;
    operation(ctx, target, "unstage", json!({"paths":["file.txt"]})).await?;
    save(ctx, target, &["file.txt"], "second").await?;
    operation(
        ctx,
        target,
        "branch",
        json!({"name":"feature","target":initial}),
    )
    .await?;
    operation(ctx, target, "checkout", json!({"target":"feature"})).await?;
    write(ctx, "aos/feature.txt", "feature\n").await?;
    let feature = save(ctx, target, &["feature.txt"], "feature").await?;
    operation(ctx, target, "checkout", json!({"target":main})).await?;
    let mut args = author("merge feature");
    args["target"] = json!("feature");
    ensure(
        operation(ctx, target, "merge", args).await?["status"] == "merged",
        "divergent merge failed",
    )?;
    for mode in ["soft", "mixed", "hard"] {
        operation(ctx, target, "reset", json!({"target":"HEAD","mode":mode})).await?;
    }
    let mut args = author("revert feature");
    args["target"] = json!(feature);
    operation(ctx, target, "revert", args).await?;
    let mut args = author("restore feature");
    args["target"] = json!(feature);
    operation(ctx, target, "cherry-pick", args).await?;
    operation(
        ctx,
        target,
        "branch",
        json!({"name":"conflict","target":initial}),
    )
    .await?;
    operation(ctx, target, "checkout", json!({"target":"conflict"})).await?;
    write(ctx, "aos/file.txt", "conflicting branch\n").await?;
    save(ctx, target, &["file.txt"], "conflicting branch").await?;
    operation(ctx, target, "checkout", json!({"target":main})).await?;
    let mut args = author("conflict merge");
    args["target"] = json!("conflict");
    ensure(
        !operation(ctx, target, "merge", args).await?["conflicts"]
            .as_array()
            .ok_or("merge did not report conflicts")?
            .is_empty(),
        "missing conflict",
    )?;
    ensure(
        !operation(ctx, target, "conflicts", json!({})).await?["conflicts"]
            .as_array()
            .unwrap()
            .is_empty(),
        "index conflict not visible",
    )?;
    write(ctx, "aos/file.txt", "resolved\n").await?;
    operation(ctx, target, "stage", json!({"paths":["file.txt"]})).await?;
    let mut args = author("resolve merge");
    args["secondParent"] = json!("conflict");
    operation(ctx, target, "commit", args).await?;
    operation(ctx, target, "tag", json!({"name":"v1"})).await?;
    let mut args = author("annotated");
    args["name"] = json!("v2");
    operation(ctx, target, "tag", args).await?;
    ensure(
        operation(ctx, target, "tags", json!({})).await?["tags"]
            .as_array()
            .unwrap()
            .len()
            == 2,
        "tags not listed",
    )?;
    operation(ctx, target, "delete-tag", json!({"name":"v2"})).await?;
    write(ctx, "aos/file.txt", "stashed\n").await?;
    let mut args = author("stash");
    args["action"] = json!("save");
    operation(ctx, target, "stash", args).await?;
    ensure(
        operation(ctx, target, "stash", json!({})).await?["stashes"]
            .as_array()
            .unwrap()
            .len()
            == 1,
        "stash not listed",
    )?;
    operation(ctx, target, "stash", json!({"action":"apply"})).await?;
    operation(ctx, target, "reset", json!({"target":"HEAD","mode":"hard"})).await?;
    operation(ctx, target, "stash", json!({"action":"pop"})).await?;
    operation(ctx, target, "reset", json!({"target":"HEAD","mode":"hard"})).await?;
    // A nonconflicting rebase actually rewrites a branch, rather than only opening it.
    operation(
        ctx,
        target,
        "branch",
        json!({"name":"rebased","target":initial}),
    )
    .await?;
    operation(ctx, target, "checkout", json!({"target":"rebased"})).await?;
    write(ctx, "aos/rebase.txt", "rebase\n").await?;
    save(ctx, target, &["rebase.txt"], "rebase me").await?;
    let mut args = author("rebase");
    args.as_object_mut().unwrap().remove("message");
    args["target"] = json!(main);
    ensure(
        operation(ctx, target, "rebase", args).await?["status"] == "rebased",
        "rebase did not finish",
    )?;
    operation(ctx, target, "checkout", json!({"target":main})).await?;
    operation(
        ctx,
        target,
        "delete-branch",
        json!({"name":"rebased","force":true}),
    )
    .await?;
    operation(ctx, target, "remote", json!({"name":"origin","url":remote})).await?;
    ensure(
        operation(ctx, target, "remotes", json!({})).await?["remotes"]
            .as_array()
            .unwrap()
            .len()
            == 1,
        "remote missing",
    )?;
    operation(
        ctx,
        target,
        "push",
        json!({"remote":"origin","refspecs":[format!("refs/heads/{main}:refs/heads/{main}")]}),
    )
    .await?;
    operation(ctx, target, "fetch", json!({"remote":"origin"})).await?;
    let clone = ctx
        .call(
            "/server/git",
            "git.open",
            json!({"name":"clone","mode":"clone","url":remote}),
            None,
        )
        .await?;
    let clone = clone.message.payload["address"]
        .as_str()
        .unwrap()
        .to_owned();
    ensure(
        operation(ctx, &clone, "log", json!({"limit":1})).await?["commits"]
            .as_array()
            .unwrap()
            .len()
            == 1,
        "clone is empty",
    )?;
    write(ctx, "aos/after-clone.txt", "new remote commit\n").await?;
    save(ctx, target, &["after-clone.txt"], "after clone").await?;
    operation(
        ctx,
        target,
        "push",
        json!({"remote":"origin","refspecs":[format!("refs/heads/{main}:refs/heads/{main}")]}),
    )
    .await?;
    ensure(
        operation(
            ctx,
            &clone,
            "pull",
            json!({"remote":"origin","target":format!("refs/remotes/origin/{main}")}),
        )
        .await?["status"]
            == "fast-forward",
        "pull did not fast-forward",
    )?;
    operation(ctx, target, "delete-remote", json!({"name":"origin"})).await?;
    operation(ctx, target, "cleanup", json!({})).await?;
    let state = ctx.call(target, "get-state", json!({}), None).await?;
    ctx.call(
        "/review/observer",
        "await-state",
        json!({"source":target,"revision":state.message.payload["revision"]}),
        None,
    )
    .await?;
    ensure(
        timeline
            .lock()
            .unwrap()
            .iter()
            .any(|m| m.message.kind == "activity" && m.message.payload["phase"] == "git-completed"),
        "no Git activity observed",
    )?;
    ensure(
        timeline
            .lock()
            .unwrap()
            .iter()
            .any(|m| m.message.kind == "state-changed"),
        "no Git state delta observed",
    )?;
    ctx.call(
        "/review/observer",
        "unwatch",
        json!({"source":target}),
        None,
    )
    .await?;
    ctx.call(&clone, "git.close", json!({}), None).await?;
    ctx.call(target, "git.close", json!({}), None).await?;
    let listing = ctx.call("/server/git", "git.list", json!({}), None).await?;
    ensure(
        listing.message.payload["repositories"]
            .as_array()
            .unwrap()
            .is_empty(),
        "closed children still listed",
    )?;
    ensure(
        ctx.call(
            "/server/_registry",
            "registry.describe",
            json!({"address":target}),
            None,
        )
        .await
        .is_err(),
        "closed child still registered",
    )?;
    // Open existing repository is read-only until an explicit mutation.
    let reopened = ctx
        .call("/server/git", "git.open", json!({"name":"aos"}), None)
        .await?;
    ensure(
        reopened.message.payload["address"] == target,
        "reopened child address changed",
    )?;
    ctx.call(target, "git.close", json!({}), None).await?;
    Ok(())
}
