//! Real two-process file helper acceptance, including binary uploads.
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
async fn call(ctx: &Context, target: &str, name: &str, args: Value) -> Result<Value> {
    let cause = ctx
        .host
        .envelope(&ctx.actor, target, "health", json!({}), None, false);
    Ok(FilesystemTools::new(ctx, target, &cause)
        .call(name, &args)
        .await?
        .value)
}
pub async fn run(endpoint: &str, output: &Path, readonly: bool) -> Result<()> {
    let host = Host::new_trusted("/tools");
    registry::start(&host)?;
    let (driver, _inbox) = host.register(
        &host.address("_file-driver"),
        true,
        actors::with_client_protocol(schema::description(
            "file-driver",
            "Exercises reusable file tools",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    outbox::start(&host, &driver)?;
    let (_observer, timeline) = actors::start_observer(&host)?;
    let connection = transport::connect(host.clone(), endpoint, "/disk").await?;
    let target = format!("{}/filesystem", connection.alias);
    let result = exercise(&driver, &target, output, readonly, &timeline).await;

    let cleanup = transport::shutdown(&host, connection).await;
    result.and(cleanup)?;
    println!("{}", json!({"event":"file-complete"}));
    Ok(())
}

async fn exercise(
    driver: &Context,
    target: &str,
    output: &Path,
    readonly: bool,
    timeline: &actors::Timeline,
) -> Result<()> {
    let host = &driver.host;

    driver
        .call(
            &host.address("observer"),
            "watch",
            json!({"source":target}),
            None,
        )
        .await?;
    let run = |name: &'static str, args: Value| call(driver, target, name, args);
    if driver
        .call("/disk/_streams", "create-upload", json!({"size":3.0}), None)
        .await
        .is_ok()
    {
        return Err("fractional encoding was silently accepted".into());
    }
    if readonly {
        for (name, args) in [
            (
                "write_file",
                json!({"file_path":"denied.txt","content":"no"}),
            ),
            ("make_directory", json!({"file_path":"denied"})),
            ("delete_file", json!({"file_path":"empty.bin"})),
            (
                "copy_file",
                json!({"file_path":"empty.bin","destination":"copy"}),
            ),
            (
                "move_file",
                json!({"file_path":"empty.bin","destination":"moved"}),
            ),
        ] {
            if run(name, args).await.is_ok() {
                return Err(format!("read-only {name} succeeded"));
            }
        }
    } else {
        run(
            "make_directory",
            json!({"file_path":"work/sub","parents":true}),
        )
        .await?;
        run(
            "write_file",
            json!({"file_path":"work/sub/a.txt","content":"alpha\r\nbeta\r\n"}),
        )
        .await?;
        let before = run(
            "read_file",
            json!({"file_path":"work/sub/a.txt","offset":2,"limit":1}),
        )
        .await?;
        if run(
            "read_file",
            json!({"file_path":"work/sub/a.txt","offset":"2"}),
        )
        .await
        .is_ok()
        {
            return Err("invalid tool argument was silently defaulted".into());
        }
        if before["text"] != "2: beta" {
            return Err("line read changed semantics".into());
        }
        let edit = json!({"file_path":"work/sub/a.txt","start_line":2,"delete_count":0,"content":"insert\n","expected_sha256":before["sha256"]});
        run("edit_file", edit.clone()).await?;
        if run("edit_file", edit).await.is_ok() {
            return Err("stale edit accepted".into());
        }
        let found = run(
            "grep_files",
            json!({"pattern":"^insert$","include":"work/**/*.txt"}),
        )
        .await?;
        if !found["text"]
            .as_str()
            .unwrap()
            .contains("work/sub/a.txt:2:insert")
        {
            return Err("grep failed".into());
        }
        let glob = run("glob_file_search", json!({"pattern":"work/**/*.txt"})).await?;
        if glob["text"] != "work/sub/a.txt\n" {
            return Err("glob failed".into());
        }
        run(
            "copy_file",
            json!({"file_path":"work/sub/a.txt","destination":"work/copy.txt"}),
        )
        .await?;
        if run(
            "copy_file",
            json!({"file_path":"work/sub/a.txt","destination":"work/copy.txt"}),
        )
        .await
        .is_ok()
        {
            return Err("copy clobbered existing file".into());
        }
        run(
            "move_file",
            json!({"file_path":"work/copy.txt","destination":"moved.txt"}),
        )
        .await?;
        let after = run("read_file", json!({"file_path":"moved.txt"})).await?;
        if after["text"] != "1: alpha\n2: insert\n3: beta" {
            return Err("copy/move changed bytes".into());
        }
        run("write_file", json!({"file_path":"new-empty","content":""})).await?;
        let empty = run("read_file", json!({"file_path":"new-empty"})).await?;
        if empty["text"] != "" {
            return Err("empty upload/read failed".into());
        }
        // An incomplete upload never becomes a writable file, and a second
        // open cannot destroy an already completed upload.
        let upload = driver
            .call("/disk/_streams", "create-upload", json!({"size":3}), None)
            .await?
            .message
            .payload;
        if driver
            .call(
                target,
                "write",
                json!({"entry":"moved.txt","overwrite":true,"stream":upload}),
                None,
            )
            .await
            .is_ok()
        {
            return Err("incomplete upload accepted".into());
        }
        let endpoint = driver
            .call("/disk/_streams", "resolve", upload.clone(), None)
            .await?
            .message
            .payload["endpoint"]
            .as_str()
            .unwrap()
            .to_owned();
        let native = host.native_resource_name(upload["name"].as_str().unwrap())?;
        transport::upload_stream(&endpoint, &native, b"raw").await?;
        if transport::upload_stream(&endpoint, &native, b"bad")
            .await
            .is_ok()
        {
            return Err("duplicate upload accepted".into());
        }
        driver
            .call(
                target,
                "write",
                json!({"entry":"binary-upload","stream":upload}),
                None,
            )
            .await?;
        let binary: Vec<u8> = (0..70003).map(|n| ((n * 73) % 256) as u8).collect();
        let upload = driver
            .call(
                "/disk/_streams",
                "create-upload",
                json!({"size":binary.len()}),
                None,
            )
            .await?
            .message
            .payload;
        let endpoint = driver
            .call("/disk/_streams", "resolve", upload.clone(), None)
            .await?
            .message
            .payload["endpoint"]
            .as_str()
            .unwrap()
            .to_owned();
        transport::upload_stream(
            &endpoint,
            &host.native_resource_name(upload["name"].as_str().unwrap())?,
            &binary,
        )
        .await?;
        driver
            .call(
                target,
                "write",
                json!({"entry":"multi-chunk.bin","stream":upload}),
                None,
            )
            .await?;
        let reference = driver
            .call(target, "open", json!({"entry":"multi-chunk.bin"}), None)
            .await?
            .message
            .payload;
        let endpoint = driver
            .call("/disk/_streams", "resolve", reference.clone(), None)
            .await?
            .message
            .payload["endpoint"]
            .as_str()
            .unwrap()
            .to_owned();
        let received = transport::read_stream(
            &endpoint,
            &host.native_resource_name(reference["name"].as_str().unwrap())?,
            Default::default(),
            |_| {},
        )
        .await?;
        if received != binary {
            return Err("multi-chunk binary upload changed content".into());
        }
        let upload = driver
            .call("/disk/_streams", "create-upload", json!({"size":10}), None)
            .await?
            .message
            .payload;
        let endpoint = driver
            .call("/disk/_streams", "resolve", upload.clone(), None)
            .await?
            .message
            .payload["endpoint"]
            .as_str()
            .unwrap()
            .to_owned();
        transport::interrupt_upload(
            &endpoint,
            &host.native_resource_name(upload["name"].as_str().unwrap())?,
        )
        .await?;
        if driver
            .call(
                target,
                "write",
                json!({"entry":"moved.txt","overwrite":true,"stream":upload}),
                None,
            )
            .await
            .is_ok()
        {
            return Err("interrupted upload accepted".into());
        }
        if run("read_file", json!({"file_path":"moved.txt"})).await?["sha256"] != after["sha256"] {
            return Err("failed upload changed file".into());
        }
        for name in ["../outside.txt", "/outside", "work/../../outside"] {
            if run("write_file", json!({"file_path":name,"content":"bad"}))
                .await
                .is_ok()
            {
                return Err("write escaped root".into());
            }
        }
        if run("delete_file", json!({"file_path":"work"}))
            .await
            .is_ok()
        {
            return Err("nonempty delete lacked recursive flag".into());
        }
        run("delete_file", json!({"file_path":"work","recursive":true})).await?;
        driver
            .call(
                &host.address("observer"),
                "await-activity",
                json!({"phase":"delete.completed","count":1}),
                None,
            )
            .await?;
    }
    driver
        .call(&host.address("observer"), "unwatch", json!({}), None)
        .await?;
    let events = timeline.lock().unwrap().clone();
    if !events.iter().any(|e| e.message.kind == "activity") {
        return Err("missing filesystem activity".into());
    }
    if !readonly && !events.iter().any(|e| e.message.kind == "state-changed") {
        return Err("missing mutation deltas".into());
    }
    smol::fs::create_dir_all(output)
        .await
        .map_err(|e| e.to_string())?;
    smol::fs::write(
        output.join("file-report.json"),
        serde_json::to_vec_pretty(&json!({"readonly":readonly,"events":events,"complete":true}))
            .unwrap(),
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}
