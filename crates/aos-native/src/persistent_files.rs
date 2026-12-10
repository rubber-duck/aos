//! Filesystem-backed managed records; serialization is separate from the OS API.
use crate::{
    filesystem::Streams,
    runtime::{Context, Result},
};
use aos_core::Envelope;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path, sync::Arc};
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("storage path needs a parent")?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|()| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    std::fs::File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
pub async fn record(
    actor: &Arc<Context>,
    streams: &Streams,
    slot: &str,
    update: Option<&Value>,
    cause: &Envelope,
) -> Result<Value> {
    record_as(actor, actor, streams, slot, update, cause).await
}

/// Native runtime proxy: the record key comes from the managed actor, while the
/// private dispatcher holds access to the backing state mount. SDK JSON cannot
/// select another actor's key or this dispatcher's identity.
pub async fn record_as(
    actor: &Arc<Context>,
    dispatcher: &Arc<Context>,
    streams: &Streams,
    slot: &str,
    update: Option<&Value>,
    cause: &Envelope,
) -> Result<Value> {
    let address = actor.host.address("filesystem/_state");
    let entry = format!(
        "{:x}.json",
        Sha256::digest(format!("{}\0{slot}", actor.actor.address).as_bytes())
    );
    let stat = dispatcher
        .call(&address, "stat", json!({"entry":entry}), Some(cause))
        .await?
        .message
        .payload;
    let (old, hash) = if stat["exists"] == false {
        (json!({"version":0,"value":null}), None)
    } else {
        let reference = dispatcher
            .call(&address, "open", json!({"entry":entry}), Some(cause))
            .await?
            .message
            .payload;
        let ticket = streams.take(
            reference["name"].as_str().ok_or("missing state stream")?,
            None,
        )?;
        let (ticket, result) = smol::unblock(move || {
            use std::io::Read;
            let mut ticket = ticket;
            let result = (|| -> Result<Vec<u8>> {
                let mut bytes = Vec::new();
                (&mut ticket.file)
                    .take(1024 * 1024 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|e| e.to_string())?;
                if bytes.len() > 1024 * 1024 {
                    return Err("stored record exceeds 1 MiB".into());
                }
                if bytes.len() as u64 != ticket.size {
                    return Err("state stream size changed during read".into());
                }
                Ok(bytes)
            })();
            (ticket, result)
        })
        .await;
        streams.terminal(
            &ticket,
            result.is_ok(),
            "Managed-state filesystem read finished",
        );
        let bytes = result?;
        (
            serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())?,
            Some(format!("{:x}", Sha256::digest(&bytes))),
        )
    };
    let Some(update) = update else {
        return Ok(old);
    };
    let version = old["version"].as_u64().ok_or("corrupt state version")?;
    if update["expectedVersion"].as_u64() != Some(version) {
        return Err("state version conflict".into());
    }
    let next = json!({"version":version.checked_add(1).ok_or("state version exhausted")?,"value":update["value"]});
    let bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
    if bytes.len() > 1024 * 1024 {
        return Err("stored record exceeds 1 MiB".into());
    }
    let upload = streams.reserve_upload(bytes.len())?;
    streams.begin_upload(&upload.name)?;
    streams.finish_upload(&upload.name, bytes)?;
    let mut payload = json!({"entry":entry,"stream":upload,"overwrite":hash.is_some()});
    if let Some(hash) = hash {
        payload["expectedSha256"] = json!(hash);
    }
    dispatcher
        .call(&address, "write", payload, Some(cause))
        .await?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_records_survive_and_stale_or_failed_saves_do_not_replace_them() {
        smol::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let state = root.path().join("state");
            std::fs::create_dir(&state).unwrap();
            let host = crate::runtime::Host::new_trusted("/test");
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:0".into(), false)
                    .unwrap();
            crate::filesystem::mount(
                &host,
                &host.address("filesystem/_state"),
                &state,
                true,
                streams.clone(),
                None,
                None,
            )
            .unwrap();
            let (actor, _inbox) = host
                .register(
                    "/test/actor",
                    false,
                    crate::actors::with_client_protocol(crate::filesystem::description()),
                    json!({}),
                )
                .unwrap();
            let cause = host.envelope(
                &actor.actor,
                &actor.actor.address,
                "health",
                json!({}),
                None,
                false,
            );
            let path = state.join(format!(
                "{:x}.json",
                Sha256::digest(b"/test/actor\0package:@test/counter")
            ));
            let legacy = json!({"version":7,"value":{"schemaVersion":1,"state":{"count":42}}});
            std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
            assert_eq!(
                record(&actor, &streams, "package:@test/counter", None, &cause)
                    .await
                    .unwrap(),
                legacy
            );
            assert!(
                record(
                    &actor,
                    &streams,
                    "package:@test/counter",
                    Some(&json!({"expectedVersion":6,"value":null})),
                    &cause
                )
                .await
                .is_err()
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
                legacy
            );
            let next = record(
                &actor,
                &streams,
                "package:@test/counter",
                Some(&json!({"expectedVersion":7,"value":{"count":43}})),
                &cause,
            )
            .await
            .unwrap();
            assert_eq!(next["version"], 8);
            let large = json!({"expectedVersion":8,"value":"x".repeat(1024*1024)});
            assert!(
                record(
                    &actor,
                    &streams,
                    "package:@test/counter",
                    Some(&large),
                    &cause
                )
                .await
                .is_err()
            );
            assert_eq!(
                record(&actor, &streams, "package:@test/counter", None, &cause)
                    .await
                    .unwrap(),
                next
            );
            let view = actor
                .call(
                    "/test/filesystem/_state",
                    "get-state",
                    json!({}),
                    Some(&cause),
                )
                .await
                .unwrap()
                .message
                .payload;
            assert!(view["state"]["sourcesFinished"].as_u64().unwrap() > 0);
            assert_eq!(view["state"]["sourcesFailed"], 0);
            // A chosen restart has a new instance identity but the same address/slot.
            host.remove(&actor.actor).unwrap();
            let (restarted, _inbox) = host
                .register(
                    "/test/actor",
                    false,
                    crate::actors::with_client_protocol(crate::filesystem::description()),
                    json!({}),
                )
                .unwrap();
            let cause = host.envelope(
                &restarted.actor,
                &restarted.actor.address,
                "health",
                json!({}),
                None,
                false,
            );
            assert_eq!(
                record(&restarted, &streams, "package:@test/counter", None, &cause)
                    .await
                    .unwrap(),
                next
            );
        });
    }
}
