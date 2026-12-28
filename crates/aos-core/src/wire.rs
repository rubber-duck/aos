//! Only host/protocol-owned address fields are translated. User payloads stay opaque.
type Result<T> = std::result::Result<T, String>;
use crate::{Envelope, Peer};
use serde_json::{Value, json};
fn suffix(address: &str) -> &str {
    address[1..].find('/').map_or("", |i| &address[i + 1..])
}
fn language_project(address: &str) -> bool {
    ["/rust/", "/python/", "/typescript/"]
        .iter()
        .any(|prefix| address.starts_with(prefix))
}
fn address(value: &mut Value, peer: &Peer, local: &str) -> Result<()> {
    let translated = peer.translate(local, value.as_str().ok_or("missing protocol address")?)?;
    *value = json!(translated);
    Ok(())
}
fn field<'a>(value: &'a mut Value, name: &str) -> Result<&'a mut Value> {
    value
        .get_mut(name)
        .ok_or_else(|| format!("missing protocol field: {name}"))
}
pub fn encode(mut envelope: Envelope, peer: &Peer, local: &str) -> Result<Envelope> {
    let sender = suffix(&envelope.from.address);
    let destination = suffix(&envelope.to);
    match envelope.message.kind.as_str() {
        "_observed" | "_observation" => {
            let p = &mut envelope.message.payload;
            address(field(field(p, "source")?, "address")?, peer, local)?;
            if p["signal"] == "traces" && p["provenance"] == "host" {
                for name in ["from", "to", "requested"] {
                    if let Some(a) = p["record"].get_mut(name)
                        && address(a, peer, local).is_err()
                    {
                        *a = Value::Null;
                    }
                }
                for name in ["sender", "target"] {
                    if let Some(a) = p["record"].get_mut(name).and_then(|v| v.get_mut("address"))
                        && address(a, peer, local).is_err()
                    {
                        p["record"][name] = Value::Null
                    }
                }
            }
            if p["signal"] == "activity"
                && p["record"]["type"] == "activity"
                && (matches!(
                    sender,
                    "/filesystem" | "/codex" | "/rust" | "/python" | "/typescript"
                ) || language_project(sender)
                    || sender.starts_with("/filesystem/"))
                && let Some(a) = p.pointer_mut("/record/payload/requester/address")
                && address(a, peer, local).is_err()
            {
                // A third host may observe this operation without a route to
                // its requester. Never send that host's private mount alias.
                p["record"]["payload"]
                    .as_object_mut()
                    .unwrap()
                    .remove("requester");
            }
        }
        "graph.snapshot.ready" if sender.starts_with("/graphs/") => {
            address(
                field(field(&mut envelope.message.payload, "stream")?, "name")?,
                peer,
                local,
            )?;
        }
        "graph.search" if destination.starts_with("/graphs/") => {
            if let Some(stream) = envelope.message.payload.pointer_mut("/query/stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "socket.opened" if sender == "/os/websocket" => {
            address(
                field(&mut envelope.message.payload, "address")?,
                peer,
                local,
            )?;
            for pipe in ["input", "output"] {
                address(
                    field(field(&mut envelope.message.payload, pipe)?, "name")?,
                    peer,
                    local,
                )?;
            }
        }
        "process.result" if sender == "/os/process" || sender.starts_with("/os/process/") => {
            if let Some(target) = envelope.message.payload.get_mut("address") {
                address(target, peer, local)?;
            }
            for pipe in ["stdin", "stdout", "stderr"] {
                if let Some(stream) = envelope.message.payload.get_mut(pipe) {
                    address(field(stream, "name")?, peer, local)?;
                }
            }
        }
        "packages.spawn" if destination == "/_packages" => {
            address(
                field(&mut envelope.message.payload, "address")?,
                peer,
                local,
            )?;
        }
        "packages.publish" if destination == "/_packages" => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "packages.result" if sender == "/_packages" => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
            if let Some(target) = envelope.message.payload.get_mut("address") {
                address(target, peer, local)?;
            }
        }
        "lsp.opened" if sender == "/rust/lsp" => address(
            field(&mut envelope.message.payload, "address")?,
            peer,
            local,
        )?,
        "project.opened" if matches!(sender, "/rust" | "/python" | "/typescript") => address(
            field(&mut envelope.message.payload, "address")?,
            peer,
            local,
        )?,
        "lsp.send" if language_project(destination) => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "lsp.message" | "code.result" if language_project(sender) => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "session.opened" if envelope.message.payload.get("id").is_some() => {
            address(
                field(&mut envelope.message.payload, "address")?,
                peer,
                local,
            )?;
        }
        "auth.delegable-grants"
            if destination == "/_auth" && envelope.message.payload.get("address").is_some() =>
        {
            address(
                field(&mut envelope.message.payload, "address")?,
                peer,
                local,
            )?;
        }
        "registry.lifetime.subscribe" | "registry.lifetime.get" if destination == "/_registry" => {
            address(
                field(field(&mut envelope.message.payload, "target")?, "address")?,
                peer,
                local,
            )?
        }
        "registry.lifetime.snapshot" | "registry.lifetime.changed" if sender == "/_registry" => {
            address(
                field(field(&mut envelope.message.payload, "target")?, "address")?,
                peer,
                local,
            )?
        }
        "registry.describe" if destination == "/_registry" => address(
            field(&mut envelope.message.payload, "address")?,
            peer,
            local,
        )?,
        "registry.actors" if sender == "/_registry" => {
            for actor in field(&mut envelope.message.payload, "actors")?
                .as_array_mut()
                .ok_or("invalid registry records")?
            {
                address(field(actor, "address")?, peer, local)?;
            }
        }
        "registry.matches" if sender == "/_registry" => {
            for row in field(&mut envelope.message.payload, "matches")?
                .as_array_mut()
                .ok_or("invalid registry matches")?
            {
                address(field(field(row, "actor")?, "address")?, peer, local)?;
            }
        }
        "registry.description" if sender == "/_registry" => address(
            field(field(&mut envelope.message.payload, "actor")?, "address")?,
            peer,
            local,
        )?,
        "stream" if sender == "/filesystem" || sender.starts_with("/filesystem/") => {
            address(field(&mut envelope.message.payload, "name")?, peer, local)?
        }
        "file-result" if sender == "/filesystem" || sender.starts_with("/filesystem/") => {
            if let Some(target) = envelope.message.payload.get_mut("address") {
                address(target, peer, local)?;
            }
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "write" | "edit-lines"
            if destination == "/filesystem" || destination.starts_with("/filesystem/") =>
        {
            address(
                field(field(&mut envelope.message.payload, "stream")?, "name")?,
                peer,
                local,
            )?;
        }
        "upload" if sender == "/_streams" => {
            address(field(&mut envelope.message.payload, "name")?, peer, local)?;
        }
        "resolve" if destination == "/_streams" => {
            address(field(&mut envelope.message.payload, "name")?, peer, local)?
        }
        "resolved" if sender == "/_streams" => {
            address(field(&mut envelope.message.payload, "name")?, peer, local)?
        }
        "activity"
            if matches!(
                sender,
                "/filesystem" | "/codex" | "/rust" | "/python" | "/typescript"
            ) || language_project(sender)
                || sender.starts_with("/filesystem/") =>
        {
            address(
                field(
                    field(&mut envelope.message.payload, "requester")?,
                    "address",
                )?,
                peer,
                local,
            )?
        }
        _ => {}
    }
    envelope.from.address = peer.translate(local, &envelope.from.address)?;
    envelope.to = peer.translate(local, &envelope.to)?;
    Ok(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observation_redacts_a_requester_unreachable_from_the_observer() {
        let peer = Peer {
            alias: "/observer".into(),
            namespace: "/web".into(),
            instance: "web".into(),
            remote_alias: "/mounted".into(),
        };
        let from = json!({"id":"source:1","address":"/local/filesystem"});
        let e:Envelope=serde_json::from_value(json!({"from":from,"to":"/observer/driver","id":"n","correlation":"m","message":{"type":"_observation","payload":{"signal":"activity","source":from,"record":{"type":"activity","payload":{"phase":"list.requested","requester":{"address":"/third/client","id":"third:2"},"data":"/third/opaque"}}}}})).unwrap();
        let p = encode(e, &peer, "/local").unwrap().message.payload;
        assert_eq!(p["source"]["address"], "/mounted/filesystem");
        assert_eq!(
            p["record"]["payload"],
            json!({"phase":"list.requested","data":"/third/opaque"})
        );
    }
}
