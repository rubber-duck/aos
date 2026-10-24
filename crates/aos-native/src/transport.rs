use crate::{
    filesystem::Streams,
    runtime::{Host, Result, deadline},
};
use aos_core::{Envelope, MAILBOX_CAPACITY, MAX_CONTROL_BYTES, PROTOCOL_VERSION, Peer};
use async_tungstenite::{
    WebSocketStream, accept_async_with_config, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use smol::{
    channel::bounded,
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
};
use std::sync::Arc;
use std::time::Duration;

type Socket = WebSocketStream<TcpStream>;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
pub const CHUNK_BYTES: usize = 32 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(tag = "channel", rename_all = "kebab-case", deny_unknown_fields)]
enum Hello {
    Control {
        version: String,
        namespace: String,
        instance: String,
        mount_alias: String,
    },
    Stream {
        name: String,
    },
    Upload {
        name: String,
    },
}
fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_CONTROL_BYTES))
        .max_frame_size(Some(MAX_CONTROL_BYTES))
        .max_write_buffer_size(2 * MAX_CONTROL_BYTES)
        .write_buffer_size(0)
}
async fn send_json(socket: &mut Socket, value: &impl Serialize) -> Result<()> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    deadline(IO_TIMEOUT, async {
        socket
            .send(Message::Text(text.into()))
            .await
            .map_err(|e| e.to_string())
    })
    .await
}
async fn next(socket: &mut Socket) -> Result<Message> {
    deadline(IO_TIMEOUT, async {
        loop {
            let message = socket
                .next()
                .await
                .ok_or("stream interrupted before explicit end")?
                .map_err(|e| format!("stream interrupted: {e}"))?;
            match message {
                // Tungstenite queues Pong on Ping and flushes it on the next
                // read. Heartbeats do not extend the application-frame deadline.
                Message::Ping(_) | Message::Pong(_) => continue,
                message => return Ok(message),
            }
        }
    })
    .await
}
fn parse_text<T: for<'de> Deserialize<'de>>(message: Message) -> Result<T> {
    match message {
        Message::Text(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
        _ => Err("expected a JSON text frame".into()),
    }
}
async fn dial(endpoint: &str) -> Result<Socket> {
    let address = endpoint
        .strip_prefix("ws://")
        .ok_or("native demo requires ws:// loopback")?;
    let stream = TcpStream::connect(address)
        .await
        .map_err(|e| e.to_string())?;
    let (socket, _) = client_async_with_config(endpoint, stream, Some(config()))
        .await
        .map_err(|e| e.to_string())?;
    Ok(socket)
}
fn hello(host: &Host, mount_alias: &str) -> Hello {
    Hello::Control {
        version: PROTOCOL_VERSION.into(),
        namespace: host.namespace.clone(),
        instance: host.instance.clone(),
        mount_alias: mount_alias.into(),
    }
}
pub struct Connection {
    pub alias: String,
    finished: smol::channel::Receiver<()>,
}

fn start_control(
    host: Arc<Host>,
    socket: Socket,
    peer: Hello,
    alias: String,
) -> Result<Connection> {
    let Hello::Control {
        version,
        namespace,
        instance,
        mount_alias,
    } = peer
    else {
        return Err("expected control handshake".into());
    };
    if version != PROTOCOL_VERSION {
        return Err("unsupported protocol version".into());
    }
    let (sender, receiver) = bounded::<Envelope>(MAILBOX_CAPACITY);
    let peer = Peer {
        alias: alias.clone(),
        namespace,
        instance,
        remote_alias: mount_alias,
    };
    host.mount(peer, sender)?;
    let returned_alias = alias.clone();
    let (finished_tx, finished_rx) = bounded(1);
    let (mut sink, mut source) = socket.split();
    smol::spawn(async move {
        let write = async {
            while let Ok(envelope) = receiver.recv().await {
                let text = serde_json::to_string(&envelope).map_err(|e| e.to_string())?;
                deadline(IO_TIMEOUT, async {
                    sink.send(Message::Text(text.into()))
                        .await
                        .map_err(|e| e.to_string())
                })
                .await?;
            }
            sink.close(None).await.map_err(|e| e.to_string())?;
            Ok::<_, String>(())
        };
        let read = async {
            while let Some(message) = source.next().await {
                match message.map_err(|e| e.to_string())? {
                    Message::Text(text) => {
                        let envelope: Envelope =
                            serde_json::from_str(&text).map_err(|e| e.to_string())?;
                        host.receive(envelope, &alias)?;
                    }
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => {
                        return Err("only JSON actor messages belong on the control channel".into());
                    }
                }
            }
            Ok::<_, String>(())
        };
        let result = smol::future::race(write, read).await;
        host.disconnect(&alias);
        if let Err(error) = result {
            eprintln!("control link ended: {error}");
        }
        let _ = finished_tx.send(()).await;
    })
    .detach();
    Ok(Connection {
        alias: returned_alias,
        finished: finished_rx,
    })
}

pub async fn connect(host: Arc<Host>, endpoint: &str, preferred_alias: &str) -> Result<Connection> {
    deadline(IO_TIMEOUT, async {
        let mut socket = dial(endpoint).await?;
        let alias = host.choose_alias(preferred_alias)?;
        send_json(&mut socket, &hello(&host, &alias)).await?;
        let peer = parse_text(next(&mut socket).await?)?;
        start_control(host, socket, peer, alias)
    })
    .await
}

pub async fn serve(host: Arc<Host>, listener: TcpListener, streams: Arc<Streams>) -> Result<()> {
    loop {
        let (tcp, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let host = host.clone();
        let streams = streams.clone();
        smol::spawn(async move {
            let result = deadline(IO_TIMEOUT, async {
                let mut socket = accept_async_with_config(tcp, Some(config()))
                    .await
                    .map_err(|e| e.to_string())?;
                let greeting: Hello = parse_text(next(&mut socket).await?)?;
                match greeting {
                    peer @ Hello::Control { .. } => {
                        let Hello::Control { ref namespace, .. } = peer else {
                            unreachable!()
                        };
                        let alias = host.choose_alias(namespace)?;
                        send_json(&mut socket, &hello(&host, &alias)).await?;
                        let _ = start_control(host, socket, peer, alias)?;
                    }
                    Hello::Stream { name } => {
                        // Transfer has a deadline per credit/chunk, not a total file duration.
                        smol::spawn(async move {
                            if let Err(error) = send_stream(&streams, &mut socket, &name).await {
                                let _ = send_json(
                                    &mut socket,
                                    &json!({"status":"failed","message":error}),
                                )
                                .await;
                            }
                        })
                        .detach();
                    }
                    Hello::Upload { name } => {
                        smol::spawn(async move {
                            let result = receive_upload(&streams, &mut socket, &name).await;
                            if let Err(error) = result {
                                let _ = send_json(
                                    &mut socket,
                                    &json!({"status":"failed","message":error}),
                                )
                                .await;
                            }
                        })
                        .detach();
                    }
                }
                Ok(())
            })
            .await;
            if let Err(error) = result {
                eprintln!("connection rejected: {error}");
            }
        })
        .detach();
    }
}

async fn receive_upload(streams: &Streams, socket: &mut Socket, name: &str) -> Result<()> {
    let size = streams.begin_upload(name)?;
    let result = async {
        send_json(socket, &json!({"status":"ready","size":size})).await?;
        let mut bytes = Vec::with_capacity(size);
        loop {
            match next(socket).await? {
                Message::Binary(chunk) => {
                    if chunk.len() > CHUNK_BYTES || bytes.len() + chunk.len() > size {
                        return Err("upload exceeds declared size or chunk limit".into());
                    }
                    bytes.extend_from_slice(&chunk);
                    send_json(socket, &json!({"status":"received","bytes":bytes.len()})).await?;
                }
                Message::Text(text) => {
                    let end: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                    if end != json!({"status":"end","bytes":size}) || bytes.len() != size {
                        return Err("upload terminal size mismatch".into());
                    }
                    streams.finish_upload(name, bytes)?;
                    return send_json(socket, &json!({"status":"stored","bytes":size})).await;
                }
                _ => return Err("upload interrupted before explicit end".into()),
            }
        }
    }
    .await;
    if result.is_err() {
        streams.discard_upload(name);
    }
    result
}

pub async fn upload_stream(endpoint: &str, name: &str, bytes: &[u8]) -> Result<()> {
    let mut socket = deadline(IO_TIMEOUT, dial(endpoint)).await?;
    send_json(&mut socket, &Hello::Upload { name: name.into() }).await?;
    let ready: Value = parse_text(next(&mut socket).await?)?;
    if ready["status"] != "ready" || ready["size"].as_u64() != Some(bytes.len() as u64) {
        return Err(format!("upload rejected: {ready}"));
    }
    let mut total = 0;
    for chunk in bytes.chunks(CHUNK_BYTES) {
        deadline(IO_TIMEOUT, async {
            socket
                .send(Message::Binary(chunk.to_vec().into()))
                .await
                .map_err(|e| e.to_string())
        })
        .await?;
        total += chunk.len();
        let ack: Value = parse_text(next(&mut socket).await?)?;
        if ack != json!({"status":"received","bytes":total}) {
            return Err("upload chunk not acknowledged".into());
        }
    }
    send_json(&mut socket, &json!({"status":"end","bytes":bytes.len()})).await?;
    let stored: Value = parse_text(next(&mut socket).await?)?;
    if stored != json!({"status":"stored","bytes":bytes.len()}) {
        return Err(format!("upload did not complete: {stored}"));
    }
    Ok(())
}

/// Maintained failure scenario: disconnect before upload terminal record.
pub async fn interrupt_upload(endpoint: &str, name: &str) -> Result<()> {
    let mut socket = dial(endpoint).await?;
    send_json(&mut socket, &Hello::Upload { name: name.into() }).await?;
    let ready: Value = parse_text(next(&mut socket).await?)?;
    if ready["status"] != "ready" {
        return Err("upload did not open".into());
    }
    socket
        .send(Message::Binary(vec![1, 2].into()))
        .await
        .map_err(|e| e.to_string())?;
    let _: Value = parse_text(next(&mut socket).await?)?;
    socket.close(None).await.map_err(|e| e.to_string())
}

async fn send_stream(streams: &Streams, socket: &mut Socket, name: &str) -> Result<()> {
    let ticket = streams.take(name)?;
    streams.activity(
        "stream.opened",
        "Stream service opened the separate binary channel",
        &ticket,
    );
    let result: Result<()> = async {
        send_json(socket, &json!({"status":"opened","size":ticket.size})).await?;
        let file = ticket.file.try_clone().map_err(|e| e.to_string())?;
        let mut reader = smol::Unblock::new(file);
        let mut buffer = vec![0; CHUNK_BYTES];
        let mut total = 0u64;
        loop {
            let credit: Value = parse_text(next(socket).await?)?;
            if credit != json!({"next":true}) {
                return Err("expected one chunk credit".into());
            }
            let count = deadline(IO_TIMEOUT, async {
                reader.read(&mut buffer).await.map_err(|e| e.to_string())
            })
            .await?;
            if count == 0 {
                if total != ticket.size {
                    return Err("file length changed during transfer".into());
                }
                send_json(socket, &json!({"status":"end","bytes":total})).await?;
                return Ok(());
            }
            total += count as u64;
            if total > ticket.size {
                return Err("file grew during transfer".into());
            }
            deadline(IO_TIMEOUT, async {
                socket
                    .send(Message::Binary(buffer[..count].to_vec().into()))
                    .await
                    .map_err(|e| e.to_string())
            })
            .await?;
        }
    }
    .await;
    match &result {
        Ok(()) => streams.terminal(
            &ticket,
            true,
            "Source reached EOF and sent end; reader consumption is separately verified",
        ),
        Err(error) => streams.terminal(&ticket, false, error),
    }
    result
}

/// Native instrumentation pauses only the maintained interruption scenario after
/// one chunk. The parent kills the producer and releases stdin; no timed sleep.
#[derive(Clone, Default)]
pub struct ReadOptions {
    pub first_chunk_barrier: Option<smol::channel::Sender<()>>,
}

pub async fn read_stream(
    endpoint: &str,
    name: &str,
    options: ReadOptions,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>> {
    let mut socket = deadline(IO_TIMEOUT, dial(endpoint)).await?;
    send_json(&mut socket, &Hello::Stream { name: name.into() }).await?;
    let opened: Value = parse_text(next(&mut socket).await?)?;
    if opened["status"] != "opened" {
        return Err(format!("stream unavailable: {opened}"));
    }
    let size = opened["size"].as_u64().ok_or("missing stream size")?;
    // The demo reader collects at most 16 MiB. Transfer itself is chunked.
    if size > 16 * 1024 * 1024 {
        return Err("demo reader limit is 16 MiB".into());
    }
    let mut bytes = Vec::new();
    let mut first = true;
    loop {
        send_json(&mut socket, &json!({"next":true}))
            .await
            .map_err(|e| format!("stream interrupted: {e}"))?;
        match next(&mut socket).await? {
            Message::Binary(chunk) => {
                bytes.extend_from_slice(&chunk);
                if bytes.len() as u64 > size {
                    return Err("stream exceeded declared length".into());
                }
                progress(bytes.len() as u64);
                if let Some(barrier) = options.first_chunk_barrier.as_ref().filter(|_| first) {
                    barrier.send(()).await.map_err(|e| e.to_string())?;
                    smol::unblock(|| {
                        let mut line = String::new();
                        std::io::stdin()
                            .read_line(&mut line)
                            .map_err(|e| e.to_string())?;
                        if line.trim() != "continue" {
                            return Err("interruption harness did not release reader".into());
                        }
                        Ok::<_, String>(())
                    })
                    .await?;
                }
                first = false;
            }
            Message::Text(text) => {
                let terminal: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                if terminal["status"] != "end" {
                    return Err(format!("stream failed: {terminal}"));
                }
                if terminal["bytes"].as_u64() != Some(bytes.len() as u64)
                    || bytes.len() as u64 != size
                {
                    return Err("terminal byte count mismatch".into());
                }
                return Ok(bytes);
            }
            _ => return Err("stream interrupted before explicit end".into()),
        }
    }
}

/// Exercise producer disconnect reporting through the real stream service.
pub async fn abandon_stream(endpoint: &str, name: &str) -> Result<()> {
    let mut socket = dial(endpoint).await?;
    send_json(&mut socket, &Hello::Stream { name: name.into() }).await?;
    let opened: Value = parse_text(next(&mut socket).await?)?;
    if opened["status"] != "opened" {
        return Err("abandoned stream did not open".into());
    }
    socket.close(None).await.map_err(|e| e.to_string())
}

/// Drain queued control messages and send WebSocket close before client exit.
pub async fn shutdown(host: &Host, connection: Connection) -> Result<()> {
    host.close_peer(&connection.alias);
    let finished = connection.finished;
    deadline(IO_TIMEOUT, async {
        finished.recv().await.map_err(|e| e.to_string())
    })
    .await
}
