//! Only host/protocol-owned address fields are translated. User payloads stay opaque.
use crate::runtime::Result;
use aos_core::{Envelope, Peer};
use serde_json::{Value, json};
fn suffix(address: &str) -> &str {
    address[1..].find('/').map_or("", |i| &address[i + 1..])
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
        "lsp.opened" if sender == "/rust/lsp" => address(
            field(&mut envelope.message.payload, "address")?,
            peer,
            local,
        )?,
        "lsp.send" if destination.starts_with("/rust/lsp/") => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "lsp.message" if sender.starts_with("/rust/lsp/") => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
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
        "registry.description" if sender == "/_registry" => address(
            field(field(&mut envelope.message.payload, "actor")?, "address")?,
            peer,
            local,
        )?,
        "git.opened" if sender == "/git" => address(
            field(&mut envelope.message.payload, "address")?,
            peer,
            local,
        )?,
        "git.repositories" if sender == "/git" => {
            for item in field(&mut envelope.message.payload, "repositories")?
                .as_array_mut()
                .ok_or("invalid repositories")?
            {
                address(field(item, "address")?, peer, local)?;
            }
        }
        "git.result" if sender.starts_with("/git/") => address(
            field(field(&mut envelope.message.payload, "stream")?, "name")?,
            peer,
            local,
        )?,
        "stream" if sender == "/filesystem" => {
            address(field(&mut envelope.message.payload, "name")?, peer, local)?
        }
        "cargo-complete" if sender == "/rust/compiler" => {
            for output in ["stdout", "stderr"] {
                address(
                    field(
                        field(field(&mut envelope.message.payload, output)?, "stream")?,
                        "name",
                    )?,
                    peer,
                    local,
                )?;
            }
        }
        "file-result" if sender == "/filesystem" => {
            if let Some(stream) = envelope.message.payload.get_mut("stream") {
                address(field(stream, "name")?, peer, local)?;
            }
        }
        "write" | "edit-lines" if destination == "/filesystem" => {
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
                "/filesystem" | "/codex" | "/rust/compiler" | "/rust/lsp" | "/git"
            ) || sender.starts_with("/rust/lsp/")
                || sender.starts_with("/git/") =>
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
