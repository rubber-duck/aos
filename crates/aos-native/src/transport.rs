use crate::{
    filesystem::Streams,
    runtime::{Host, Result, deadline},
};
use aos_core::{Envelope, MAILBOX_CAPACITY, PROTOCOL_VERSION, Peer};
use async_tungstenite::{
    WebSocketStream, accept_async_with_config, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use smol::{
    channel::bounded,
    io::{AsyncReadExt, AsyncWrite, AsyncWriteExt},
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auth: Option<aos_core::tokens::Issuer>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nonce: Option<String>,
    },
    Stream {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        name: String,
    },
    Pipe {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        name: String,
        operation: String,
    },
    Packet {
        ticket: String,
        name: String,
        operation: String,
    },
    Upload {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        name: String,
    },
}
fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(aos_core::tokens::MAX_FRAME))
        .max_frame_size(Some(aos_core::tokens::MAX_FRAME))
        .max_write_buffer_size(2 * aos_core::tokens::MAX_FRAME)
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
    deadline(IO_TIMEOUT, next_frame(socket)).await
}
async fn next_frame(socket: &mut Socket) -> Result<Message> {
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
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).expect("peer challenge entropy unavailable");
    Hello::Control {
        version: PROTOCOL_VERSION.into(),
        namespace: host.namespace.clone(),
        instance: host.instance.clone(),
        mount_alias: mount_alias.into(),
        auth: Some(host.authorization.tokens.lock().unwrap().issuer.clone()),
        nonce: Some(nonce.iter().map(|b| format!("{b:02x}")).collect()),
    }
}
pub struct Connection {
    pub alias: String,
    ready: smol::channel::Receiver<()>,
    pub(crate) finished: smol::channel::Receiver<()>,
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
        auth,
        ..
    } = peer
    else {
        return Err("expected control handshake".into());
    };
    if version != PROTOCOL_VERSION {
        return Err("unsupported protocol version".into());
    }
    // Consecutive control frames (e.g. a lifetime watch and the first state
    // delta) must not wait for the peer's delayed TCP acknowledgement. The
    // delivery writer already waits for an application-level receipt.
    socket
        .get_ref()
        .set_nodelay(true)
        .map_err(|e| e.to_string())?;
    let (sender, receiver) = bounded::<crate::runtime::Outbound>(MAILBOX_CAPACITY);
    let peer = Peer {
        alias: alias.clone(),
        namespace,
        instance,
        remote_alias: mount_alias,
    };
    host.mount(peer, sender)?;
    let returned_alias = alias.clone();
    let (finished_tx, finished_rx) = bounded(1);
    let issuer = auth
        .map(|issuer| {
            host.authorization
                .tokens
                .lock()
                .unwrap()
                .trust(issuer.clone())?;
            Ok::<_, String>(issuer.id)
        })
        .transpose()
        .inspect_err(|_| host.disconnect(&alias))?;
    let (wire_tx, wire_rx) = bounded::<String>(MAILBOX_CAPACITY);
    let (ready_tx, ready_rx) = bounded(1);
    if issuer.is_some() {
        wire_tx
            .try_send(
                serde_json::to_string(&aos_core::tokens::Frame::Ready)
                    .map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
    } else {
        let _ = ready_tx.try_send(());
    }
    let waiting = Arc::new(std::sync::Mutex::new(std::collections::BTreeMap::<
        String,
        smol::channel::Sender<aos_core::tokens::Frame>,
    >::new()));
    let (mut sink, mut source) = socket.split();
    smol::spawn(async move {
        use aos_core::tokens::{Frame, Grant};
        let write = async {
            while let Ok(text) = wire_rx.recv().await {
                if text.len() > aos_core::tokens::MAX_FRAME {
                    return Err("token control frame exceeds bound".into());
                }
                deadline(IO_TIMEOUT, async {
                    sink.send(Message::Text(text.into()))
                        .await
                        .map_err(|e| e.to_string())
                })
                .await?;
            }
            Ok::<_, String>(())
        };
        let send = async {
            let mut cache = std::collections::BTreeMap::<_, Grant>::new();
            let exchange = |frame: String, key: String| {
                let wire = &wire_tx;
                let waiting = &waiting;
                async move {
                    let (tx, rx) = bounded(1);
                    waiting.lock().unwrap().insert(key.clone(), tx);
                    let result = async {
                        wire.send(frame).await.map_err(|e| e.to_string())?;
                        deadline(IO_TIMEOUT, async {
                            rx.recv().await.map_err(|e| e.to_string())
                        })
                        .await
                    }
                    .await;
                    waiting.lock().unwrap().remove(&key);
                    result
                }
            };
            let acquire = async |outbound: &crate::wire::OutboundFrame| {
                let envelope = &outbound.envelope;
                let frame = exchange(outbound.acquire(), envelope.id.clone()).await?;
                let Frame::Granted { grants, error, .. } = frame else {
                    return Err("invalid acquisition response".into());
                };
                let mut tokens = host.authorization.tokens.lock().unwrap();
                let issuer = issuer.as_deref().ok_or("missing issuer")?;
                if let Some(error) = error {
                    return Err(error);
                }
                if let Some(id) = &envelope.to_id
                    && envelope.reply_to.is_none()
                    && (grants.len() != 1 || &grants[0].actor.id != id || grants[0].actor.address != envelope.to)
                {
                    return Err("invalid grant for ActorRef".into());
                }
                for grant in &grants {
                    tokens.import(
                        &grant.token,
                        issuer,
                        &envelope.from.id,
                        &grant.actor.id,
                        envelope.reply_to.as_deref(),
                        crate::authorization::token_time(),
                    )?;
                }
                Ok::<_, String>(grants)
            };
            while let Ok(crate::runtime::Outbound { frame, accepted }) = receiver.recv().await {
                let envelope = &frame.envelope;
                // This is the sole consumer. Only a dequeue from a full
                // channel can unblock a state producer. Concurrent senders
                // may already have filled the slot again.
                if receiver.len() >= MAILBOX_CAPACITY - 1 {
                    host.link_writable(&alias);
                }
                let finish = |result:Result<()>| {
                    if let Some(tx) = &accepted {
                        let _ = tx.try_send(result);
                    } else if let Err(error) = result {
                        host.transport_error(envelope, &alias, error);
                    }
                };
                let Some(issuer) = issuer.as_deref() else {
                    // Explicitly trusted fixture links use raw envelopes.
                    // They still confirm pinned publications by ID and path.
                    if accepted.is_some() {
                        let key = format!("{}|{}",envelope.id,envelope.to);
                        finish(match exchange(frame.text,key).await {
                            Ok(Frame::Accepted {error,..}) => error.map_or(Ok(()),Err),
                            Ok(_) => Err("invalid acceptance response".into()),
                            Err(e) => Err(e),
                        });
                        continue;
                    }
                    wire_tx
                        .send(frame.text)
                        .await
                        .map_err(|e| e.to_string())?;
                    continue;
                };
                let cache_key = (envelope.from.id.clone(), envelope.to.clone(), envelope.to_id.clone(), envelope.message.kind.clone());
                let exact = !envelope.to.contains('*') && envelope.reply_to.is_none();
                let cached = if exact {
                    cache
                        .get(&cache_key)
                        .filter(|g| {
                            host.authorization
                                .tokens
                                .lock()
                                .unwrap()
                                .import(
                                    &g.token,
                                    issuer,
                                    &envelope.from.id,
                                    &g.actor.id,
                                    None,
                                    crate::authorization::token_time(),
                                )
                                .is_ok()
                        })
                        .cloned()
                } else {
                    None
                };
                let grants = if let Some(g) = cached {
                    vec![g]
                } else {
                    match acquire(&frame).await {
                        Ok(g) => g,
                        Err(e) => {
                            finish(Err(e));
                            continue;
                        }
                    }
                };
                let mut failure = None;
                for mut grant in grants {
                    let delivery = match frame.for_target(&grant.actor.address) {
                        Ok(delivery) => delivery,
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    };
                    for attempt in 0..2 {
                        let key = format!("{}|{}", delivery.envelope.id, delivery.envelope.to);
                        let result = exchange(delivery.delivery(&grant.token), key).await;
                        match result {
                            Ok(Frame::Accepted { error: None, .. }) => {
                                if exact {
                                    if cache.len() >= 1024 {
                                        cache.clear();
                                    }
                                    cache.insert(cache_key.clone(), grant);
                                }
                                break;
                            }
                            Ok(Frame::Accepted {
                                error: Some(_),
                                retry: true,
                                ..
                            }) if attempt == 0 => {
                                cache.remove(&cache_key);
                                match acquire(&delivery).await {
                                    Ok(mut g) if g.len() == 1 && g[0].actor == grant.actor => grant = g.remove(0),
                                    Ok(_) => {
                                        failure = Some("recipient changed during token renewal".into());
                                        break;
                                    },
                                    Err(e) => {
                                        failure = Some(e);
                                        break;
                                    }
                                }
                            }
                            Ok(Frame::Accepted { error: Some(e), .. }) | Err(e) => {
                                failure = Some(e);
                                break;
                            }
                            _ => return Err("invalid acceptance response".into()),
                        }
                    }
                }
                finish(failure.map_or(Ok(()), Err));
            }
            Ok::<_, String>(())
        };
        let heartbeat = async {
            if issuer.is_none() {
                return std::future::pending().await;
            }
            loop {
                wire_tx
                    .send(serde_json::to_string(&Frame::Snapshot {
                        snapshot: host.authorization.token_snapshot()?
                    }).map_err(|e| e.to_string())?)
                    .await
                    .map_err(|e| e.to_string())?;
                smol::Timer::after(Duration::from_secs(2)).await;
            }
            #[allow(unreachable_code)]
            Ok::<_, String>(())
        };
        let read = async {
            while let Some(message) = source.next().await {
                match message.map_err(|e| e.to_string())? {
                    Message::Text(text) => {
                        let value: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                        if value.get("auth").is_some() {
                            let frame = serde_json::from_value::<Frame>(value).map_err(|e| e.to_string())?;
                            if let Frame::Accepted {id, target, ..} = &frame {
                                let waiter = waiting.lock().unwrap().remove(&format!("{id}|{target}"));
                                if let Some(waiter) = waiter {
                                    let _ = waiter.try_send(frame);
                                }
                                continue;
                            }
                            let issuer = issuer
                                .as_deref()
                                .ok_or("token protocol was not negotiated")?;
                            match frame {
                                Frame::Ready => { let _=ready_tx.try_send(()); },
                                Frame::Acquire { id, envelope } => {
                                    let result = host.acquire_tokens(&envelope, &alias);
                                    let (grants, error) = match result {
                                        Ok(grants) => (grants, None),
                                        Err(e) => (vec![], Some(e)),
                                    };
                                    let snapshot = host.authorization.token_snapshot()?;
                                    let mut reply = serde_json::to_string(&Frame::Granted {
                                        id: id.clone(),
                                        grants,
                                        error,
                                        snapshot: snapshot.clone()
                                    }).map_err(|e| e.to_string())?;
                                    if reply.len() > aos_core::tokens::MAX_FRAME {
                                        reply = serde_json::to_string(&Frame::Granted {
                                            id, grants: vec![],
                                            error: Some("token fanout exceeds response bound; use a narrower pattern".into()),
                                            snapshot,
                                        }).map_err(|e| e.to_string())?;
                                    }
                                    wire_tx.send(reply).await.map_err(|e| e.to_string())?;
                                }
                                frame @ Frame::Granted { .. } => {
                                    let Frame::Granted {
                                        ref id,
                                        ref snapshot,
                                        ..
                                    } = frame
                                    else {
                                        unreachable!()
                                    };
                                    host.authorization.tokens.lock().unwrap().apply_snapshot(
                                        snapshot,
                                        issuer,
                                        crate::authorization::token_time(),
                                    )?;
                                    let waiter = waiting.lock().unwrap().remove(id);
                                    if let Some(waiter) = waiter {
                                        let _ = waiter.try_send(frame);
                                    }
                                }
                                Frame::Delivery { envelope, token } => {
                                    let id = envelope.id.clone();
                                    let target = envelope.to.clone();
                                    let error =
                                        host.accept_remote_token(envelope, &alias, &token).err();
                                    let retry = error.as_ref().is_some_and(|e| {
                                        e.contains("token revoked") || e.contains("token expired")
                                    });
                                    wire_tx
                                        .send(serde_json::to_string(&Frame::Accepted {
                                            id,
                                            target,
                                            error,
                                            retry
                                        }).map_err(|e| e.to_string())?)
                                        .await
                                        .map_err(|e| e.to_string())?;
                                }
                                Frame::Accepted { .. } => unreachable!(),
                                Frame::Snapshot { snapshot } => {
                                    host.authorization.tokens.lock().unwrap().apply_snapshot(
                                        &snapshot,
                                        issuer,
                                        crate::authorization::token_time(),
                                    )?
                                }
                            }
                        } else {
                            if issuer.is_some()
                                || !host
                                    .trusted_peers
                                    .load(std::sync::atomic::Ordering::Relaxed)
                            {
                                return Err("unsigned actor delivery is disabled on this link".into());
                            }
                            let envelope: Envelope =
                                serde_json::from_value(value).map_err(|e| e.to_string())?;
                            host.receive(envelope, &alias)?;
                        }
                    }
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => return Err("only JSON control frames belong on this channel".into()),
                }
            }
            Ok::<_, String>(())
        };
        let result = smol::future::race(
            smol::future::race(write, send),
            smol::future::race(read, heartbeat),
        )
        .await;
        if let Some(issuer) = issuer {
            host.authorization
                .tokens
                .lock()
                .unwrap()
                .disconnect(&issuer);
        }
        waiting.lock().unwrap().clear();
        host.disconnect(&alias);
        if let Err(error) = result {
            eprintln!("control link ended: {error}");
        }
        let _ = finished_tx.send(()).await;
    })
    .detach();
    Ok(Connection {
        alias: returned_alias,
        ready: ready_rx,
        finished: finished_rx,
    })
}

async fn authenticate_link(
    host: &Host,
    socket: &mut Socket,
    local: &Hello,
    remote: &Hello,
) -> Result<()> {
    let local = serde_json::to_value(local).map_err(|e| e.to_string())?;
    let remote = serde_json::to_value(remote).map_err(|e| e.to_string())?;
    if remote.get("auth").is_none() {
        if host
            .trusted_peers
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Ok(());
        }
        return Err("peer must support token authentication".into());
    }
    let proof = host
        .authorization
        .tokens
        .lock()
        .unwrap()
        .link_proof(&local, &remote)?;
    send_json(socket, &json!({"auth":"proof","proof":proof})).await?;
    let reply: Value = parse_text(next(socket).await?)?;
    if reply["auth"] != "proof" {
        return Err("expected peer proof".into());
    }
    host.authorization.tokens.lock().unwrap().verify_link(
        reply["proof"].as_str().ok_or("missing peer proof")?,
        &local,
        &remote,
    )
}

pub async fn connect(host: Arc<Host>, endpoint: &str, preferred_alias: &str) -> Result<Connection> {
    deadline(IO_TIMEOUT, async {
        let mut socket = dial(endpoint).await?;
        let alias = host.choose_alias(preferred_alias)?;
        let local = hello(&host, &alias);
        send_json(&mut socket, &local).await?;
        let peer = parse_text(next(&mut socket).await?)?;
        authenticate_link(&host, &mut socket, &local, &peer).await?;
        let connection = start_control(host, socket, peer, alias)?;
        connection.ready.recv().await.map_err(|e| e.to_string())?;
        Ok(connection)
    })
    .await
}

/// The application server has authenticated and upgraded this HTTP request.
/// The peer must still prove its key and own the controller's instance prefix.
pub(crate) async fn prepare_browser_link(
    host: Arc<Host>,
    tcp: TcpStream,
    controller: &str,
    delegate: &str,
    expected_namespace: &str,
) -> Result<impl FnOnce() -> Result<Connection> + use<>> {
    let mut socket = WebSocketStream::from_raw_socket(
        tcp,
        async_tungstenite::tungstenite::protocol::Role::Server,
        Some(config()),
    )
    .await;
    let peer: Hello = parse_text(next(&mut socket).await?)?;
    let Hello::Control {
        ref instance,
        ref namespace,
        ..
    } = peer
    else {
        return Err("Expected browser control channel".into());
    };
    if namespace != expected_namespace
        || instance.contains(':')
        || !instance.starts_with("browser-")
        || delegate == controller
        || ![controller, delegate].into_iter().all(|id| {
            id.strip_prefix(instance)
                .and_then(|tail| tail.strip_prefix(':'))
                .is_some_and(|id| id.parse::<u64>().is_ok())
        })
    {
        return Err("Controller does not belong to this browser".into());
    }
    let alias = host.choose_alias("/browser")?;
    let local = hello(&host, &alias);
    send_json(&mut socket, &local).await?;
    authenticate_link(&host, &mut socket, &local, &peer).await?;
    // Let the application install its grant before the peer can receive Ready.
    Ok(move || start_control(host, socket, peer, alias))
}

pub async fn serve(host: Arc<Host>, listener: TcpListener, streams: Arc<Streams>) -> Result<()> {
    listen(Some(host), listener, streams).await
}

/// A standalone app needs the stream endpoint for its own actor pipes only.
pub async fn serve_streams(listener: TcpListener, streams: Arc<Streams>) -> Result<()> {
    listen(None, listener, streams).await
}

async fn listen(
    host: Option<Arc<Host>>,
    listener: TcpListener,
    streams: Arc<Streams>,
) -> Result<()> {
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
                        let host = host.ok_or("control disabled on the stream endpoint")?;
                        let Hello::Control { ref namespace, .. } = peer else {
                            unreachable!()
                        };
                        let alias = host.choose_alias(namespace)?;
                        let local = hello(&host, &alias);
                        send_json(&mut socket, &local).await?;
                        authenticate_link(&host, &mut socket, &local, &peer).await?;
                        let _ = start_control(host, socket, peer, alias)?;
                    }
                    Hello::Stream { name, ticket } => {
                        let access = match streams.claim_access(&name, ticket.as_deref()) {
                            Ok(access) => access,
                            Err(error) => return send_json(&mut socket, &json!({"status":"failed","message":error})).await,
                        };
                        // Transfer has a deadline per credit/chunk, not a total file duration.
                        smol::spawn(async move {
                            if let Err(error) =
                                send_stream(&streams, &mut socket, &name, access.as_ref()).await
                            {
                                let _ = send_json(
                                    &mut socket,
                                    &json!({"status":"failed","message":error}),
                                )
                                .await;
                            }
                        })
                        .detach();
                    }
                    Hello::Pipe {
                        name,
                        operation,
                        ticket,
                    } => {
                        let access = streams.claim_access(&name, ticket.as_deref())?;
                        smol::spawn(async move {
                            if let Err(error) = pipe_operation(
                                &streams,
                                &mut socket,
                                &name,
                                &operation,
                                access.as_ref(),
                            )
                            .await
                            {
                                let _ = send_json(&mut socket, &json!({"error":error})).await;
                            }
                        })
                        .detach();
                    }
                    Hello::Upload { name, ticket } => {
                        let access = streams.claim_access(&name, ticket.as_deref())?;
                        smol::spawn(async move {
                            let result =
                                receive_upload(&streams, &mut socket, &name, access.as_ref()).await;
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
                    Hello::Packet { name, ticket, operation } => {
                        let access = streams.claim_access(&name, Some(&ticket))?.ok_or("packet access ticket required")?;
                        let resource = streams.media.check(&streams.context, &name, &access.subject)?;
                        let _lease = resource.lease()?;
                        if operation != resource.access { return Err("packet access mismatch".into()); }
                        if operation == "write" {
                            send_json(&mut socket, &json!({"ready":true})).await?;
                            let Message::Binary(data) = next(&mut socket).await? else { return Err("expected binary packet".into()); };
                            streams.authorize_access(&access)?;
                            let frame = aos_core::media::Frame::decode(&data)?;
                            if !resource.queue.try_send(frame)? { return send_json(&mut socket, &json!({"accepted":false,"backpressure":true})).await; }
                            send_json(&mut socket, &json!({"accepted":true})).await?;
                        } else {
                            streams.authorize_access(&access)?;
                            match resource.queue.read()? {
                                Some(frame) => socket.send(Message::Binary(frame.encode().into())).await.map_err(|e| e.to_string())?,
                                None => send_json(&mut socket, &json!({"pending":resource.queue.terminal().is_none(),"eof":resource.queue.terminal()==Some(crate::media::queue::End::Finished)})).await?,
                            }
                        }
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

async fn receive_upload(
    streams: &Streams,
    socket: &mut Socket,
    name: &str,
    access: Option<&crate::filesystem::StreamAccess>,
) -> Result<()> {
    let size = streams.begin_upload(name)?;
    let result = async {
        send_json(socket, &json!({"status":"ready","size":size})).await?;
        let mut bytes = Vec::with_capacity(size);
        loop {
            if let Some(access) = access {
                streams.authorize_access(access)?;
            }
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
                    if let Some(access) = access {
                        streams.authorize_access(access)?;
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
    upload_stream_authorized(endpoint, name, bytes, None).await
}
pub async fn upload_stream_authorized(
    endpoint: &str,
    name: &str,
    bytes: &[u8],
    ticket: Option<String>,
) -> Result<()> {
    let mut socket = deadline(IO_TIMEOUT, dial(endpoint)).await?;
    send_json(
        &mut socket,
        &Hello::Upload {
            name: name.into(),
            ticket,
        },
    )
    .await?;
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
    send_json(
        &mut socket,
        &Hello::Upload {
            name: name.into(),
            ticket: None,
        },
    )
    .await?;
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

async fn send_stream(
    streams: &Streams,
    socket: &mut Socket,
    name: &str,
    access: Option<&crate::filesystem::StreamAccess>,
) -> Result<()> {
    let ticket = streams.take(name, access)?;
    streams.activity(
        "stream.opened",
        "Stream service opened the separate binary channel",
        &ticket,
    );
    let transfer = async {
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
            if let Some(access) = access {
                streams.authorize_access(access)?;
            }
            let count = deadline(IO_TIMEOUT, async {
                reader.read(&mut buffer).await.map_err(|e| e.to_string())
            })
            .await?;
            if let Some(access) = access {
                streams.authorize_access(access)?;
            }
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
    };
    let result: Result<()> = match access.and_then(|access| access.consumer_link.as_ref()) {
        Some(link) => {
            smol::future::race(transfer, async {
                link.closed().await;
                Err("stream consumer disconnected".into())
            })
            .await
        }
        None => transfer.await,
    };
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
    pub ticket: Option<String>,
    pub first_chunk_barrier: Option<smol::channel::Sender<()>>,
}

pub async fn read_stream(
    endpoint: &str,
    name: &str,
    options: ReadOptions,
    progress: impl FnMut(u64),
) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    read_stream_into(
        endpoint,
        name,
        options,
        &mut bytes,
        Some(16 * 1024 * 1024),
        progress,
    )
    .await?;
    Ok(bytes)
}

/// Write a credited transfer to a caller-owned sink. Only a verified end frame
/// completes the transfer. The caller discards partial output on error.
pub async fn read_stream_into(
    endpoint: &str,
    name: &str,
    options: ReadOptions,
    mut sink: impl AsyncWrite + Unpin,
    max_bytes: Option<u64>,
    mut progress: impl FnMut(u64),
) -> Result<u64> {
    let mut socket = deadline(IO_TIMEOUT, dial(endpoint)).await?;
    send_json(
        &mut socket,
        &Hello::Stream {
            name: name.into(),
            ticket: options.ticket.clone(),
        },
    )
    .await?;
    let opened: Value = parse_text(next(&mut socket).await?)?;
    if opened["status"] != "opened" {
        return Err(format!("stream unavailable: {opened}"));
    }
    let size = opened["size"].as_u64().ok_or("missing stream size")?;
    if max_bytes.is_some_and(|max| size > max) {
        return Err("stream exceeds reader byte budget".into());
    }
    let mut received = 0_u64;
    let mut first = true;
    loop {
        send_json(&mut socket, &json!({"next":true}))
            .await
            .map_err(|e| format!("stream interrupted: {e}"))?;
        match next(&mut socket).await? {
            Message::Binary(chunk) => {
                received = received
                    .checked_add(chunk.len() as u64)
                    .ok_or("stream length overflow")?;
                if received > size {
                    return Err("stream exceeded declared length".into());
                }
                sink.write_all(&chunk).await.map_err(|e| e.to_string())?;
                progress(received);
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
                if terminal["bytes"].as_u64() != Some(received) || received != size {
                    return Err("terminal byte count mismatch".into());
                }
                sink.flush().await.map_err(|e| e.to_string())?;
                return Ok(received);
            }
            _ => return Err("stream interrupted before explicit end".into()),
        }
    }
}

/// Exercise producer disconnect reporting through the real stream service.
pub async fn abandon_stream(endpoint: &str, name: &str) -> Result<()> {
    let mut socket = dial(endpoint).await?;
    send_json(
        &mut socket,
        &Hello::Stream {
            name: name.into(),
            ticket: None,
        },
    )
    .await?;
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

async fn pipe_operation(
    streams: &Streams,
    socket: &mut Socket,
    name: &str,
    operation: &str,
    access: Option<&crate::filesystem::StreamAccess>,
) -> Result<()> {
    if let Some(access) = access {
        streams.authorize_access(access)?;
    }
    let pipe = streams
        .pipes
        .lock()
        .unwrap()
        .get(name)
        .cloned()
        .ok_or("unknown pipe")?;
    match operation {
        "read" | "read-wait" => {
            let mut value = if operation == "read-wait" {
                // Acknowledge the ticket under the normal handshake deadline.
                // Afterwards a silent source is valid. Drop a blocked read
                // immediately if the consumer disappears or cancels.
                send_json(socket, &json!({"ready":true})).await?;
                let revoked = async {
                    let Some(access) = access else {
                        return std::future::pending().await;
                    };
                    loop {
                        let changed = streams.context.host.authorization.policy.listen();
                        streams.authorize_access(access)?;
                        if let Some(link) = &access.consumer_link {
                            smol::future::race(changed, link.closed()).await;
                        } else {
                            changed.await;
                        }
                    }
                };
                smol::future::race(smol::future::race(pipe.read(), revoked), async {
                    next_frame(socket).await?;
                    Err("pipe read interrupted by consumer".into())
                })
                .await?
            } else {
                smol::future::race(pipe.read(), async {
                    smol::Timer::after(Duration::from_millis(250)).await;
                    Ok(json!({"pending":true}))
                })
                .await?
            };
            if let Some(access) = access {
                streams.authorize_access(access)?;
            }
            if let Some(bytes) = value.as_object_mut().unwrap().remove("bytes") {
                let bytes: Vec<u8> = serde_json::from_value(bytes).map_err(|e| e.to_string())?;
                deadline(IO_TIMEOUT, async {
                    socket
                        .send(Message::Binary(bytes.into()))
                        .await
                        .map_err(|e| e.to_string())
                })
                .await
            } else {
                send_json(socket, &value).await
            }
        }
        "write" => {
            send_json(socket, &json!({"ready":true})).await?;
            let Message::Binary(bytes) = next(socket).await? else {
                return Err("expected binary stdin chunk".into());
            };
            if let Some(access) = access {
                streams.authorize_access(access)?;
            }
            pipe.write(&bytes).await?;
            send_json(socket, &json!({"written":bytes.len()})).await
        }
        "close" => {
            pipe.close().await?;
            send_json(socket, &json!({"closed":true})).await
        }
        _ => Err("unknown pipe operation".into()),
    }
}
/// Each operation carries at most one binary chunk. A disconnected write has
/// unknown outcome; callers must not retry it as if it were unaccepted.
pub async fn pipe_io_authorized(
    endpoint: &str,
    name: &str,
    operation: &str,
    bytes: Option<Vec<u8>>,
    ticket: Option<String>,
) -> Result<Value> {
    let mut socket = dial(endpoint).await?;
    send_json(
        &mut socket,
        &Hello::Pipe {
            ticket,
            name: name.into(),
            operation: operation.into(),
        },
    )
    .await?;
    if operation == "write" {
        let ready: Value = parse_text(next(&mut socket).await?)?;
        if ready["ready"] != true {
            return Err(ready.to_string());
        }
        let bytes = bytes.ok_or("write bytes required")?;
        if bytes.len() > CHUNK_BYTES {
            return Err("pipe chunk exceeds 32 KiB".into());
        }
        deadline(IO_TIMEOUT, async {
            socket
                .send(Message::Binary(bytes.into()))
                .await
                .map_err(|e| e.to_string())
        })
        .await?;
    }
    let response = if operation == "read-wait" {
        let ready: Value = parse_text(next(&mut socket).await?)?;
        if ready["ready"] != true {
            return Err(ready.to_string());
        }
        next_frame(&mut socket).await?
    } else {
        next(&mut socket).await?
    };
    let value: Value = match response {
        Message::Binary(bytes) => json!({"bytes":bytes.to_vec()}),
        message => parse_text(message)?,
    };
    if let Some(error) = value["error"].as_str() {
        return Err(error.into());
    }
    Ok(value)
}
