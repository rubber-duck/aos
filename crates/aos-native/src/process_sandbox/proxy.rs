//! CONNECT-only egress. DNS is resolved by the host and every chosen IP checked.
use crate::runtime::Result;
use smol::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        TcpStream,
        unix::{UnixListener, UnixStream},
    },
};
use std::{
    net::{IpAddr, ToSocketAddrs},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

pub fn valid_host(host: &str) -> bool {
    host.len() < 254
        && host.contains('.')
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
        && host
            .split('.')
            .all(|l| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-') && l.len() <= 63)
        && host.parse::<IpAddr>().is_err()
        && !host.ends_with(".localhost")
        && !host.ends_with(".local")
}
pub fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let b = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && b[0] != 0
                && b[0] < 224
                && !(b[0] == 100 && (64..128).contains(&b[1]))
                && !(b[0] == 198 && (18..20).contains(&b[1]))
                && !(b[0] == 192 && b[1] == 0 && b[2] == 0)
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return public(IpAddr::V4(v4));
            }
            let s = ip.segments();
            s[0] & 0xe000 == 0x2000 && !(s[0] == 0x2001 && (s[1] < 0x200 || s[1] == 0xdb8))
        }
    }
}
fn destination(header: &[u8], hosts: &[String]) -> Result<String> {
    let text = std::str::from_utf8(header).map_err(|_| "Invalid proxy request")?;
    let line = text.split("\r\n").next().ok_or("Missing request")?;
    let parts: Vec<_> = line.split(' ').collect();
    if parts.len() != 3 || parts[0] != "CONNECT" || parts[2] != "HTTP/1.1" {
        return Err("Only HTTPS CONNECT is allowed".into());
    }
    let host = parts[1]
        .strip_suffix(":443")
        .ok_or("Only port 443 is allowed")?;
    if !valid_host(host) || !hosts.iter().any(|h| h == host) {
        return Err("Destination is not allowed".into());
    }
    Ok(host.to_owned())
}
async fn connect(client: &mut UnixStream, hosts: &[String]) -> Result<TcpStream> {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() == 8192 {
            return Err("Proxy header too large".into());
        }
        let mut byte = [0];
        client
            .read_exact(&mut byte)
            .await
            .map_err(|e| e.to_string())?;
        header.push(byte[0]);
    }
    let host = destination(&header, hosts)?;
    let addresses = smol::unblock(move || {
        (host.as_str(), 443)
            .to_socket_addrs()
            .map(|v| v.collect::<Vec<_>>())
            .map_err(|e| e.to_string())
    })
    .await?;
    // Reject mixed public/private answers too; never let client-side DNS select an IP.
    if addresses.is_empty() || addresses.iter().any(|a| !public(a.ip())) {
        return Err("Destination resolved outside public network".into());
    }
    for address in addresses {
        if let Ok(stream) = TcpStream::connect(address).await {
            return Ok(stream);
        }
    }
    Err("Provider connection failed".into())
}
pub fn start(path: &Path, hosts: Vec<String>) -> Result<smol::Task<()>> {
    if hosts.is_empty() || hosts.iter().any(|h| !valid_host(h)) {
        return Err("Invalid HTTPS destination allowlist".into());
    }
    let listener = UnixListener::bind(path).map_err(|e| e.to_string())?;
    Ok(smol::spawn(async move {
        let count = Arc::new(AtomicUsize::new(0));
        let mut connections: Vec<smol::Task<()>> = vec![];
        while let Ok((mut client, _)) = listener.accept().await {
            connections.retain(|task| !task.is_finished());
            if count.load(Ordering::Relaxed) >= 64 {
                continue;
            }
            count.fetch_add(1, Ordering::Relaxed);
            let count = count.clone();
            let hosts = hosts.clone();
            connections.push(smol::spawn(async move {
                struct Active(Arc<AtomicUsize>);
                impl Drop for Active { fn drop(&mut self) { self.0.fetch_sub(1,Ordering::Relaxed); } }
                let _active = Active(count);
                let result = crate::runtime::deadline(Duration::from_secs(15),connect(&mut client,&hosts)).await;
                match result {
                    Ok(upstream) => {
                        if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_ok() {
                            let mut cr = client.clone(); let mut cw = client;
                            let mut ur = upstream.clone(); let mut uw = upstream;
                            smol::future::race(async { let _=smol::io::copy(&mut cr,&mut uw).await; },async { let _=smol::io::copy(&mut ur,&mut cw).await; }).await;
                        }
                    }
                    Err(_) => { let _=client.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await; }
                }
            }));
        }
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_https_destinations_and_public_addresses() {
        let hosts = vec!["api.openai.com".into()];
        assert_eq!(
            destination(b"CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n", &hosts).unwrap(),
            "api.openai.com"
        );
        for s in [
            "CONNECT api.openai.com.evil.test:443 HTTP/1.1",
            "CONNECT api.openai.com:80 HTTP/1.1",
            "CONNECT 127.0.0.1:443 HTTP/1.1",
            "GET https://api.openai.com/ HTTP/1.1",
            "CONNECT api.openai.com@evil.test:443 HTTP/1.1",
        ] {
            assert!(destination(s.as_bytes(), &hosts).is_err());
        }
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "192.168.0.1",
            "198.18.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "2001:db8::1",
            "64:ff9b::a00:1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        assert!(public("1.1.1.1".parse().unwrap()));
    }
}
