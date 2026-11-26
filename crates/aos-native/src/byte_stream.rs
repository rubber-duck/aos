//! Process-lifetime byte streams. One bounded output queue per pipe; no framing.
use crate::runtime::{Result, deadline};
use serde_json::{Value, json};
use smol::{
    channel::{Receiver, bounded},
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    lock::Mutex,
    process::ChildStdin,
};
use std::{sync::Arc, time::Duration};

pub enum Pipe {
    Input(Mutex<Option<ChildStdin>>),
    ChannelInput(Mutex<Option<smol::channel::Sender<Vec<u8>>>>),
    Output {
        receiver: Mutex<Receiver<Result<Vec<u8>>>>,
        pending: std::sync::Mutex<Option<Result<Vec<u8>>>>,
        failure: std::sync::Mutex<Option<String>>,
    },
}
impl Pipe {
    pub fn channel_input(sender: smol::channel::Sender<Vec<u8>>) -> Arc<Self> {
        Arc::new(Self::ChannelInput(Mutex::new(Some(sender))))
    }
    pub fn channel_output(receiver: Receiver<Result<Vec<u8>>>) -> Arc<Self> {
        Arc::new(Self::Output {
            receiver: Mutex::new(receiver),
            pending: Default::default(),
            failure: std::sync::Mutex::new(None),
        })
    }
    pub fn input(input: ChildStdin) -> Arc<Self> {
        Arc::new(Self::Input(Mutex::new(Some(input))))
    }
    pub fn output(reader: impl AsyncRead + Unpin + Send + 'static) -> (Arc<Self>, smol::Task<()>) {
        let (tx, rx) = bounded(8);
        let task = smol::spawn(async move {
            let mut reader = reader;
            loop {
                let mut buffer = vec![0; crate::transport::CHUNK_BYTES];
                let result = match reader.read(&mut buffer).await {
                    Ok(0) => break,
                    Ok(n) => {
                        buffer.truncate(n);
                        Ok(buffer)
                    }
                    Err(error) => Err(error.to_string()),
                };
                let failed = result.is_err();
                if tx.send(result).await.is_err() || failed {
                    break;
                }
            }
        });
        (
            Arc::new(Self::Output {
                receiver: Mutex::new(rx),
                pending: Default::default(),
                failure: std::sync::Mutex::new(None),
            }),
            task,
        )
    }
    pub async fn read(&self) -> Result<Value> {
        let Self::Output {
            receiver,
            pending,
            failure,
        } = self
        else {
            return Err("stdin is write-only".into());
        };
        let receiver = receiver.try_lock().ok_or("another read is pending")?;
        if let Some(error) = failure.lock().unwrap().clone() {
            return Err(error);
        }
        let buffered = pending.lock().unwrap().take();
        let received = if let Some(value) = buffered {
            Some(Ok(value))
        } else {
            smol::future::race(async { Some(receiver.recv().await) }, async {
                smol::Timer::after(Duration::from_millis(250)).await;
                None
            })
            .await
        };
        match received {
            None => Ok(json!({"pending":true})),
            Some(Err(_)) => Ok(json!({"eof":true})),
            Some(Ok(Ok(mut bytes))) => {
                // A byte stream has no producer-chunk boundaries. Drain already
                // queued data so authenticated remote reads can keep up with
                // frequent small frames, without waiting or exceeding one chunk.
                if bytes.len() > crate::transport::CHUNK_BYTES {
                    *pending.lock().unwrap() =
                        Some(Ok(bytes.split_off(crate::transport::CHUNK_BYTES)));
                } else {
                    for _ in 0..8 {
                        if bytes.len() == crate::transport::CHUNK_BYTES {
                            break;
                        }
                        let Ok(next) = receiver.try_recv() else {
                            break;
                        };
                        match next {
                            Ok(next)
                                if bytes.len() + next.len() <= crate::transport::CHUNK_BYTES =>
                            {
                                bytes.extend(next)
                            }
                            next => {
                                *pending.lock().unwrap() = Some(next);
                                break;
                            }
                        }
                    }
                }
                Ok(json!({"bytes": bytes}))
            }
            Some(Ok(Err(error))) => {
                *failure.lock().unwrap() = Some(error.clone());
                Err(error)
            }
        }
    }
    pub async fn write(&self, bytes: &[u8]) -> Result<()> {
        if bytes.len() > crate::transport::CHUNK_BYTES {
            return Err("pipe chunk exceeds 32 KiB".into());
        }
        if let Self::ChannelInput(input) = self {
            let mut input = input.try_lock().ok_or("another write is pending")?;
            let writer = input.take().ok_or("stream is closed")?;
            deadline(Duration::from_secs(5), async {
                writer.send(bytes.to_vec()).await.map_err(|e| e.to_string())
            })
            .await?;
            *input = Some(writer);
            return Ok(());
        }
        let Self::Input(input) = self else {
            return Err("output pipe is read-only".into());
        };
        let mut input = input
            .try_lock()
            .ok_or("another stdin operation is pending")?;
        let mut writer = input.take().ok_or("stdin is closed")?;
        let result = deadline(Duration::from_secs(5), async {
            writer.write_all(bytes).await.map_err(|e| e.to_string())?;
            writer.flush().await.map_err(|e| e.to_string())
        })
        .await;
        // Taking the pipe before awaiting also closes it if this future is
        // cancelled after a partial write. Restore it only on success.
        if result.is_ok() {
            *input = Some(writer);
        }
        result
    }
    pub async fn close(&self) -> Result<()> {
        if let Self::ChannelInput(input) = self {
            *input.try_lock().ok_or("another write is pending")? = None;
            return Ok(());
        }
        let Self::Input(input) = self else {
            return Err("only stdin can be closed by the writer".into());
        };
        let mut input = input
            .try_lock()
            .ok_or("another stdin operation is pending")?;
        *input = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };
    struct BrokenReader;
    impl AsyncRead for BrokenReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            _: &mut [u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Err(std::io::Error::other("pipe failed")))
        }
    }
    #[test]
    fn output_coalesces_ready_bytes_with_a_bound_and_preserves_errors() {
        smol::block_on(async {
            let (tx, rx) = bounded(8);
            let pipe = Pipe::channel_output(rx);
            tx.send(Ok(vec![1; 10])).await.unwrap();
            tx.send(Ok(vec![2; 20])).await.unwrap();
            tx.send(Ok(vec![3; crate::transport::CHUNK_BYTES]))
                .await
                .unwrap();
            tx.send(Ok(vec![4; 5])).await.unwrap();
            tx.send(Err("lost transport".into())).await.unwrap();
            assert_eq!(
                pipe.read().await.unwrap()["bytes"],
                json!([vec![1; 10], vec![2; 20]].concat())
            );
            assert_eq!(
                pipe.read().await.unwrap()["bytes"],
                json!(vec![3; crate::transport::CHUNK_BYTES])
            );
            assert_eq!(pipe.read().await.unwrap()["bytes"], json!(vec![4; 5]));
            for _ in 0..2 {
                assert_eq!(pipe.read().await.unwrap_err(), "lost transport");
            }
        });
    }
    #[test]
    fn output_failure_is_terminal_and_never_becomes_successful_eof() {
        smol::block_on(async {
            let (pipe, reader) = Pipe::output(BrokenReader);
            reader.await;
            for _ in 0..3 {
                assert_eq!(pipe.read().await.unwrap_err(), "pipe failed");
            }
        });
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn cancelling_a_backpressured_write_closes_stdin() {
        use smol::process::{Command, Stdio};
        use std::os::fd::AsRawFd;
        smol::block_on(async {
            let mut child = Command::new("node")
                .args(["-e", "setInterval(()=>{},1000)"])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let input = child.stdin.take().unwrap();
            // SAFETY: the live child pipe owns this FD. A small pipe guarantees
            // a partial write before waiting, independent of the OS default.
            assert!(unsafe { libc::fcntl(input.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) } > 0);
            let pipe = Pipe::input(input);
            let bytes = vec![1; crate::transport::CHUNK_BYTES];
            let mut write = Box::pin(pipe.write(&bytes));
            std::future::poll_fn(|cx| {
                assert!(write.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            drop(write);
            assert_eq!(pipe.write(b"retry").await.unwrap_err(), "stdin is closed");
            child.kill().unwrap();
            let _ = child.status().await;
        });
    }
}
