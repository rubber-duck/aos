//! Protected ordered binary WebSockets exposed as length-framed named byte pipes.
use crate::{
    byte_stream::Pipe,
    filesystem::Streams,
    outbox,
    runtime::{Context, Host, Result, deadline},
};
use aos_core::{Envelope, schema};
use async_tungstenite::{
    client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use smol::{channel::bounded, net::TcpStream};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

const MAX_FRAME: usize = 1024 * 1024;
struct Resources {
    streams: Arc<Streams>,
    actors: Vec<Arc<Context>>,
    pipes: Vec<String>,
}
impl Drop for Resources {
    fn drop(&mut self) {
        for name in &self.pipes {
            self.streams.pipes.lock().unwrap().remove(name);
            self.streams.pipe_owners.lock().unwrap().remove(name);
        }
        for actor in self.actors.iter().rev() {
            let _ = actor.host.remove(&actor.actor);
        }
    }
}
fn description(factory: bool) -> Value {
    schema::description(
        "websocket",
        "Ordered binary WebSocket transport; u32 little-endian length frames on named byte streams",
        BTreeMap::from([
            (
                if factory {
                    "socket.open"
                } else {
                    "socket.close"
                }
                .into(),
                schema::definition(
                    &["incoming"],
                    if factory {
                        schema::object(json!({"url":{"type":"string","maxLength":2048}}), &["url"])
                    } else {
                        schema::object(json!({}), &[])
                    },
                    "Open or close an owned connection",
                ),
            ),
            (
                "socket.opened".into(),
                schema::definition(
                    &["outgoing"],
                    json!({"type":"object"}),
                    "Connection address and named input/output streams",
                ),
            ),
            (
                "socket.closed".into(),
                schema::definition(&["outgoing"], json!({"type":"object"}), "Connection closed"),
            ),
        ]),
    )
}
pub fn start(host: &Arc<Host>, streams: Arc<Streams>) -> Result<()> {
    let (factory, inbox) = host.register(
        &host.address("os/websocket"),
        false,
        description(true),
        json!({"protocols":["ws"],"maxMessageBytes":MAX_FRAME}),
    )?;
    outbox::start(host, &factory)?;
    smol::spawn(async move {
        let mut serial = 0;
        while let Ok(request) = inbox.recv().await {
            if let Err(error) = factory.validate(&request) {
                factory.error(&request, "socket-invalid", error);
                continue;
            }
            match factory.common(&request) {
                Ok(true) => continue,
                Err(error) => {
                    factory.error(&request, "socket-invalid", error);
                    continue;
                }
                _ => {}
            }
            serial += 1;
            let factory = factory.clone();
            let streams = streams.clone();
            smol::spawn(async move {
                if let Err(error) = open(&factory, &streams, &request, serial).await {
                    factory.error(&request, "socket-failed", error);
                }
            })
            .detach();
        }
    })
    .detach();
    Ok(())
}
async fn open(
    factory: &Arc<Context>,
    streams: &Arc<Streams>,
    request: &Envelope,
    serial: u64,
) -> Result<()> {
    if request.message.kind != "socket.open" {
        return Err("unsupported socket operation".into());
    }
    let url = url::Url::parse(
        request.message.payload["url"]
            .as_str()
            .ok_or("missing url")?,
    )
    .map_err(|e| e.to_string())?;
    if url.scheme() != "ws"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("this native adapter supports ws URLs without credentials/fragments; wss requires a TLS adapter".into());
    }
    let hostname = url.host_str().ok_or("missing socket host")?;
    let port = url.port_or_known_default().ok_or("missing socket port")?;
    let socket = deadline(Duration::from_secs(10), async {
        let tcp = TcpStream::connect((hostname, port))
            .await
            .map_err(|e| e.to_string())?;
        client_async_with_config(
            url.as_str(),
            tcp,
            Some(
                WebSocketConfig::default()
                    .max_message_size(Some(MAX_FRAME))
                    .max_frame_size(Some(MAX_FRAME))
                    .write_buffer_size(0),
            ),
        )
        .await
        .map(|v| v.0)
        .map_err(|e| e.to_string())
    })
    .await?;
    let address = format!("{}/s{serial}", factory.actor.address);
    let (actor, inbox) = factory.host.register(
        &address,
        false,
        description(false),
        json!({"phase":"connected","url":url.as_str()}),
    )?;
    let mut resources = Resources {
        streams: streams.clone(),
        actors: vec![actor.clone()],
        pipes: Vec::new(),
    };
    factory
        .host
        .authorization
        .grant_instance(&actor.actor, &request.from.id)?;
    let feeds = outbox::start(&factory.host, &actor)?;
    resources.actors.extend(feeds);
    let input = format!("{address}/input");
    let output = format!("{address}/output");
    resources.pipes = vec![input.clone(), output.clone()];
    let (writes, incoming) = bounded::<Vec<u8>>(8);
    let (outgoing, reads) = bounded(8);
    for (name, pipe) in [
        (input.clone(), Pipe::channel_input(writes)),
        (output.clone(), Pipe::channel_output(reads)),
    ] {
        streams.pipes.lock().unwrap().insert(name.clone(), pipe);
        streams.pipe_owners.lock().unwrap().insert(
            name,
            (
                request.from.clone(),
                factory.actor.clone(),
                "socket.open".into(),
            ),
        );
    }
    factory.reply(request,"socket.opened",json!({"address":address,"input":{"name":input},"output":{"name":output},"framing":"u32le","maxMessageBytes":MAX_FRAME}))?;
    let (mut sink, mut source) = socket.split();
    let writer = async {
        let mut buffer = Vec::new();
        while let Ok(bytes) = incoming.recv().await {
            buffer.extend(bytes);
            loop {
                if buffer.len() < 4 {
                    break;
                }
                let size = u32::from_le_bytes(buffer[..4].try_into().unwrap()) as usize;
                if size > MAX_FRAME {
                    return Err("socket message exceeds 1 MiB".into());
                }
                if buffer.len() < size + 4 {
                    break;
                }
                let frame = buffer[4..size + 4].to_vec();
                buffer.drain(..size + 4);
                deadline(Duration::from_secs(10), async {
                    sink.send(Message::Binary(frame.into()))
                        .await
                        .map_err(|e| e.to_string())
                })
                .await?;
            }
        }
        if !buffer.is_empty() {
            return Err("closed during an incomplete socket frame".into());
        }
        Ok(())
    };
    let reader = async {
        while let Some(frame) = source.next().await {
            match frame.map_err(|e| e.to_string())? {
                Message::Binary(bytes) => {
                    let mut framed = (bytes.len() as u32).to_le_bytes().to_vec();
                    framed.extend_from_slice(&bytes);
                    for chunk in framed.chunks(crate::transport::CHUNK_BYTES) {
                        outgoing
                            .send(Ok(chunk.to_vec()))
                            .await
                            .map_err(|e| e.to_string())?;
                    }
                }
                Message::Close(_) => return Ok(()),
                Message::Ping(_) | Message::Pong(_) => {}
                _ => return Err("binary socket received a nonbinary application message".into()),
            }
        }
        Err("WebSocket ended without a close frame".into())
    };
    let controls = async {
        loop {
            let changed = factory.host.authorization.policy.listen();
            if !factory.host.owner_present(&request.from) {
                return Ok(());
            }
            factory.host.authorization.require_message(
                &request.from.id,
                &factory.actor,
                "socket.open",
            )?;
            if let Some(next) = smol::future::race(async { Some(inbox.recv().await) }, async {
                changed.await;
                None
            })
            .await
            {
                let Ok(message) = next else { return Ok(()) };
                if let Err(error) = actor.validate(&message) {
                    actor.error(&message, "socket-invalid", error);
                    continue;
                }
                if actor.common(&message)? {
                    continue;
                }
                actor.reply(&message, "socket.closed", json!({"closed":true}))?;
                return Ok(());
            }
        }
    };
    let result: Result<()> = smol::future::race(smol::future::race(writer, reader), controls).await;
    if let Err(error) = result {
        let _ = outgoing.try_send(Err(error));
    }
    // Explicit socket.close and owner shutdown also cancel the writer.
    // Send a close frame before dropping the split connection in those paths.
    let _ = deadline(Duration::from_secs(2), async {
        sink.close(None).await.map_err(|e| e.to_string())
    })
    .await;
    drop(resources);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use smol::net::TcpListener;
    #[test]
    fn ordered_binary_frames_cross_pipe_chunks_and_close_owned_resources() {
        smol::block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let echo = smol::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut socket = async_tungstenite::accept_async(tcp).await.unwrap();
                while let Some(Ok(message)) = socket.next().await {
                    if let Message::Binary(bytes) = message {
                        socket.send(Message::Binary(bytes)).await.unwrap();
                    } else if matches!(message, Message::Close(_)) {
                        return;
                    }
                }
                panic!("connection ended without a close frame");
            });
            let host = Host::new_trusted("/test");
            crate::registry::start(&host).unwrap();
            let root = tempfile::tempdir().unwrap();
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://unused".into(), false).unwrap();
            start(&host, streams.clone()).unwrap();
            let (caller, _inbox) = host
                .register(
                    &host.address("caller"),
                    false,
                    schema::description("caller", "test caller", BTreeMap::new()),
                    json!({}),
                )
                .unwrap();
            let opened = caller
                .call(
                    &host.address("os/websocket"),
                    "socket.open",
                    json!({"url":url}),
                    None,
                )
                .await
                .unwrap()
                .message
                .payload;
            let input =
                streams.pipes.lock().unwrap()[opened["input"]["name"].as_str().unwrap()].clone();
            let output =
                streams.pipes.lock().unwrap()[opened["output"]["name"].as_str().unwrap()].clone();
            let bytes: Vec<u8> = (0..200_000).map(|i| (i % 251) as u8).collect();
            let mut frame = (bytes.len() as u32).to_le_bytes().to_vec();
            frame.extend(&bytes);
            for chunk in frame.chunks(13001) {
                input.write(chunk).await.unwrap();
            }
            let mut received = Vec::new();
            deadline(Duration::from_secs(5), async {
                while received.len() < frame.len() {
                    let value = output.read().await?;
                    if let Some(bytes) = value.get("bytes") {
                        received.extend(
                            serde_json::from_value::<Vec<u8>>(bytes.clone())
                                .map_err(|e| e.to_string())?,
                        );
                    }
                    if value["eof"] == true {
                        return Err("premature EOF".into());
                    }
                }
                Ok(())
            })
            .await
            .unwrap();
            assert_eq!(received, frame);
            input
                .write(&((MAX_FRAME + 1) as u32).to_le_bytes())
                .await
                .unwrap();
            let error = deadline(Duration::from_secs(5), async {
                loop {
                    match output.read().await {
                        Err(error) => return Ok(error),
                        Ok(value) if value["eof"] == true => return Err("false EOF".into()),
                        _ => {}
                    }
                }
            })
            .await
            .unwrap();
            assert!(error.contains("1 MiB"));
            deadline(Duration::from_secs(5), async {
                while host.record(opened["address"].as_str().unwrap()).is_ok() {
                    smol::Timer::after(Duration::from_millis(10)).await;
                }
                Ok(())
            })
            .await
            .unwrap();
            assert!(
                !streams
                    .pipe_owners
                    .lock()
                    .unwrap()
                    .contains_key(opened["input"]["name"].as_str().unwrap())
            );
            echo.await;
        });
    }
}
