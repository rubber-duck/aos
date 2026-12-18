use super::{Launch, Limits, Network, Policy, proxy, resolve_program};
use crate::runtime::Result;
use serde_json::{Value, json};
use smol::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::unix::UnixListener,
};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::{
        fd::AsRawFd,
        unix::{fs::PermissionsExt, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

const ROOT: &str = "/aos";
fn runtime_directory() -> PathBuf {
    // SAFETY: getuid has no preconditions.
    PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() }))
}
pub fn capabilities() -> Value {
    json!({"platform":"linux","backend":"bubblewrap","supported":resolve_program(Path::new("bwrap")).is_ok(),"checksAtLaunch":true,"filesystem":true,"network":["denied","https-allowlist"],"processNamespace":true,"syscallFilter":cfg!(any(target_arch="x86_64",target_arch="aarch64")),"resourceLimits":{"backend":"systemd-user-cgroup-v2","candidateAvailable":runtime_directory().join("bus").exists() && resolve_program(Path::new("systemd-run")).is_ok()}})
}
struct Cgroup {
    unit: String,
    limits: Limits,
    runner: PathBuf,
    controller: PathBuf,
}
impl Cgroup {
    fn new(name: &str, limits: &Limits) -> Result<Self> {
        if limits.memory_bytes < 64 * 1024 * 1024 || limits.processes < 8 {
            return Err("Invalid sandbox resource limits".into());
        }
        if !runtime_directory().join("bus").exists() {
            return Err(
                "Required resource limits need a systemd user manager with cgroup-v2 delegation"
                    .into(),
            );
        }
        Ok(Self {
            unit: format!("{name}.scope"),
            limits: limits.clone(),
            runner: resolve_program(Path::new("systemd-run"))?,
            controller: resolve_program(Path::new("systemctl"))?,
        })
    }
    fn command(&self) -> Command {
        let mut command = Command::new(&self.runner);
        command
            .args([
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--unit",
                &self.unit,
                "--property",
                "MemorySwapMax=0",
                "--property",
                "KillMode=control-group",
                "--property",
                "TimeoutStopSec=2s",
            ])
            .arg("--property")
            .arg(format!("MemoryMax={}", self.limits.memory_bytes))
            .arg("--property")
            .arg(format!("TasksMax={}", self.limits.processes))
            .arg("--");
        command
    }
    fn verify(&self, pid: u32) -> Result<()> {
        let groups =
            fs::read_to_string(format!("/proc/{pid}/cgroup")).map_err(|e| e.to_string())?;
        let path = groups
            .lines()
            .find_map(|line| line.strip_prefix("0::"))
            .ok_or("Required cgroup-v2 membership absent")?;
        let path = Path::new("/sys/fs/cgroup").join(path.trim_start_matches('/'));
        if path.file_name().and_then(|p| p.to_str()) != Some(&self.unit) {
            return Err("Process did not enter its resource scope".into());
        }
        for (name, expected) in [
            ("memory.max", self.limits.memory_bytes.to_string()),
            ("pids.max", self.limits.processes.to_string()),
            ("memory.swap.max", "0".into()),
        ] {
            if fs::read_to_string(path.join(name))
                .map_err(|e| e.to_string())?
                .trim()
                != expected
            {
                return Err(format!("Required resource limit not enforced: {name}"));
            }
        }
        Ok(())
    }
    fn kill(&self) {
        // The scope also owns descendants that changed sessions or process groups.
        if let Ok(mut command) = smol::process::Command::new(&self.controller)
            .args(["--user", "--no-block", "stop", &self.unit])
            .env_clear()
            .env("XDG_RUNTIME_DIR", runtime_directory())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            // Drop is synchronous. Wait for the OS exit signal with a hard
            // limit so a stalled systemd cannot hang sandbox cleanup.
            smol::block_on(async {
                if crate::runtime::deadline(Duration::from_millis(200), async {
                    command.status().await.map_err(|e| e.to_string())
                })
                .await
                .is_err()
                {
                    let _ = command.kill();
                    let _ = command.status().await;
                }
            });
        }
    }
}
impl Drop for Cgroup {
    fn drop(&mut self) {
        self.kill();
    }
}
pub struct Prepared {
    directory: tempfile::TempDir,
    ready: UnixListener,
    command: Vec<String>,
    launcher: File,
    cgroup: Option<Cgroup>,
    _proxy: Option<smol::Task<()>>,
}
fn text(path: &Path) -> Result<String> {
    path.to_str()
        .map(String::from)
        .ok_or_else(|| "Sandbox paths must be UTF-8".into())
}
fn mount(args: &mut Vec<String>, from: &Path, to: &Path, writable: bool) -> Result<()> {
    let from = from
        .canonicalize()
        .map_err(|e| format!("Sandbox mount unavailable: {e}"))?;
    if !to.is_absolute()
        || to
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("Sandbox mount target must be an absolute normalized path".into());
    }
    args.extend([
        if writable { "--bind" } else { "--ro-bind" }.into(),
        text(&from)?,
        text(to)?,
    ]);
    Ok(())
}
impl Prepared {
    pub async fn new(policy: &Policy, mut launch: Launch) -> Result<Self> {
        let bwrap = resolve_program(Path::new("bwrap"))?;
        let directory = tempfile::Builder::new()
            .prefix("aos-sandbox-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let ready =
            UnixListener::bind(directory.path().join("ready")).map_err(|e| e.to_string())?;
        let cgroup = policy
            .limits
            .as_ref()
            .map(|limits| {
                Cgroup::new(
                    directory.path().file_name().unwrap().to_str().unwrap(),
                    limits,
                )
            })
            .transpose()?;
        let proxy = match &policy.network {
            Network::Denied => None,
            Network::Https { hosts } => Some(proxy::start(
                &directory.path().join("proxy"),
                hosts.clone(),
            )?),
        };
        launch.proxy = proxy.is_some();
        let program = resolve_program(&launch.program)?;
        launch.program = program.clone();
        let config = directory.path().join("launch.json");
        fs::write(
            &config,
            serde_json::to_vec(&launch).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        fs::set_permissions(&config, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        let filter_path = directory.path().join("seccomp");
        fs::write(&filter_path, seccomp()?).map_err(|e| e.to_string())?;

        let mut args = vec![
            text(&bwrap)?,
            "--unshare-user".into(),
            "--unshare-pid".into(),
            "--unshare-ipc".into(),
            "--unshare-uts".into(),
            "--unshare-net".into(),
            "--unshare-cgroup".into(),
            "--disable-userns".into(),
            "--cap-drop".into(),
            "ALL".into(),
            "--die-with-parent".into(),
            "--new-session".into(),
            "--clearenv".into(),
        ];
        // Expose the distribution runtime without sharing local installations,
        // source trees, administrator configuration, or arbitrary /usr data.
        let runtime = [
            "/usr/bin",
            "/usr/lib",
            "/usr/lib64",
            "/usr/share/nodejs",
            "/usr/share/zoneinfo",
            "/lib",
            "/lib64",
        ];
        for p in runtime {
            if Path::new(p).exists() {
                mount(&mut args, Path::new(p), Path::new(p), false)?;
            }
        }
        args.extend(
            [
                "--symlink",
                "usr/bin",
                "/bin",
                "--symlink",
                "usr/sbin",
                "/sbin",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--size",
                "134217728",
                "--tmpfs",
                "/tmp",
                "--size",
                "268435456",
                "--tmpfs",
                "/home",
                "--dir",
                "/home/actor",
                "--size",
                "67108864",
                "--tmpfs",
                "/work",
                "--dir",
                ROOT,
            ]
            .map(String::from),
        );
        for p in [
            "/etc/ssl/certs",
            "/etc/pki/tls/certs",
            "/etc/pki/ca-trust/extracted",
        ] {
            if Path::new(p).exists() {
                mount(&mut args, Path::new(p), Path::new(p), false)?;
            }
        }
        if !runtime.iter().any(|root| program.starts_with(root)) {
            mount(&mut args, &program, &program, false)?;
        }
        for m in &policy.mounts {
            // Profiles may add runtime/project resources, but never replace the launcher or isolation infrastructure.
            if ["/aos", "/proc", "/dev"]
                .iter()
                .any(|p| m.target.starts_with(p))
                || m.target == Path::new("/")
            {
                return Err("Reserved sandbox mount target".into());
            }
            mount(&mut args, &m.source, &m.target, m.writable)?;
        }
        // Open in the host namespace: the sandbox cannot inspect host /proc.
        // The fd also pins this version if a build replaces the executable path.
        let launcher = File::open("/proc/self/exe").map_err(|e| e.to_string())?;
        args.extend([
            "--ro-bind-fd".into(),
            launcher.as_raw_fd().to_string(),
            "/aos/launcher".into(),
        ]);
        mount(&mut args, &config, Path::new("/aos/launch.json"), false)?;
        mount(
            &mut args,
            &directory.path().join("ready"),
            Path::new("/aos/ready"),
            false,
        )?;
        if proxy.is_some() {
            mount(
                &mut args,
                &directory.path().join("proxy"),
                Path::new("/aos/proxy"),
                false,
            )?;
        }
        mount(&mut args, &filter_path, Path::new("/aos/seccomp"), false)?;
        args.extend([
            "--remount-ro".into(),
            "/".into(),
            "--chdir".into(),
            "/work".into(),
            "--".into(),
            "/aos/launcher".into(),
            "sandbox-entry".into(),
        ]);
        Ok(Self {
            directory,
            ready,
            command: args,
            launcher,
            cgroup,
            _proxy: proxy,
        })
    }
    pub fn command(&self) -> Result<Command> {
        let mut command = if let Some(group) = &self.cgroup {
            let mut command = group.command();
            command.arg(&self.command[0]);
            command
        } else {
            Command::new(&self.command[0])
        };
        command.args(&self.command[1..]).env_clear();
        let fd = self.launcher.as_raw_fd();
        // SAFETY: fcntl is async-signal-safe; Prepared keeps this fd open until
        // bwrap consumes it. It is the only extra descriptor deliberately passed.
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        if self.cgroup.is_some() {
            command.env("XDG_RUNTIME_DIR", runtime_directory());
        }
        Ok(command)
    }
    pub async fn ready(&self, pid: u32) -> Result<()> {
        crate::runtime::deadline(Duration::from_secs(10), async {
            let (mut stream, _) = self.ready.accept().await.map_err(|e| e.to_string())?;
            let mut byte = [0];
            stream
                .read_exact(&mut byte)
                .await
                .map_err(|e| e.to_string())?;
            if byte != [0x42] {
                return Err("Invalid sandbox setup handshake".into());
            }
            if let Some(group) = &self.cgroup {
                group.verify(pid)?;
            }
            stream.write_all(&[1]).await.map_err(|e| e.to_string())?;
            stream
                .read_exact(&mut byte)
                .await
                .map_err(|e| e.to_string())?;
            if byte != [1] {
                return Err("Sandbox target failed to start".into());
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Sandbox setup failed (no unrestricted fallback): {e}"))
    }
    pub fn terminate(&self) {
        if let Some(group) = &self.cgroup {
            group.kill();
        }
    }
}
impl Drop for Prepared {
    fn drop(&mut self) {
        self.terminate();
        let _ = &self.directory;
    }
}

/// Invoked before V8 or the AOS host starts. The only host connection is the
/// explicit proxy Unix socket. Proxy variables are convenience, not enforcement.
pub fn entry() -> Result<()> {
    // No inherited descriptor may become an alternate path to the host.
    let descriptors = fs::read_dir("/proc/self/fd")
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
        .filter(|fd| *fd > 2)
        .collect::<Vec<_>>();
    for fd in descriptors {
        unsafe {
            libc::close(fd);
        }
    }
    install_filter()?;
    let launch: Launch =
        serde_json::from_slice(&fs::read("/aos/launch.json").map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let mut command = Command::new(&launch.program);
    command
        .args(&launch.args)
        .current_dir("/work")
        .env_clear()
        .env("HOME", "/home/actor")
        .env("USER", "actor")
        .env("LOGNAME", "actor")
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("TMPDIR", "/tmp")
        .env("CODEX_HOME", "/home/actor/.codex")
        .env("CLAUDE_CONFIG_DIR", "/home/actor/.claude")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (k, v) in launch.environment {
        if let Some(v) = v {
            command.env(k, v);
        } else {
            command.env_remove(k);
        }
    }
    if launch.proxy {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let url = format!(
            "http://{}",
            listener.local_addr().map_err(|e| e.to_string())?
        );
        for key in [
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "https_proxy",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
        ] {
            command.env(key, &url);
        }
        command.env("NO_PROXY", "").env("no_proxy", "");
        std::thread::spawn(move || {
            use std::sync::{
                Arc,
                atomic::{AtomicUsize, Ordering},
            };
            let active = Arc::new(AtomicUsize::new(0));
            for client in listener.incoming().flatten() {
                if active.fetch_add(1, Ordering::Relaxed) >= 64 {
                    active.fetch_sub(1, Ordering::Relaxed);
                    continue;
                }
                let active = active.clone();
                std::thread::spawn(move || {
                    struct Active(Arc<AtomicUsize>);
                    impl Drop for Active {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::Relaxed);
                        }
                    }
                    let _active = Active(active);
                    if let Ok(upstream) = std::os::unix::net::UnixStream::connect("/aos/proxy")
                        && let (Ok(mut a), Ok(mut b)) = (client.try_clone(), upstream.try_clone())
                    {
                        std::thread::spawn(move || {
                            let _ = std::io::copy(&mut a, &mut b);
                            let _ = b.shutdown(std::net::Shutdown::Write);
                        });
                        let _ = std::io::copy(&mut &upstream, &mut &client);
                        let _ = client.shutdown(std::net::Shutdown::Both);
                    }
                });
            }
        });
    }
    let mut signal =
        std::os::unix::net::UnixStream::connect("/aos/ready").map_err(|e| e.to_string())?;
    signal.write_all(&[0x42]).map_err(|e| e.to_string())?;
    let mut accepted = [0];
    signal
        .read_exact(&mut accepted)
        .map_err(|e| e.to_string())?;
    if accepted != [1] {
        return Err("Host rejected sandbox setup".into());
    }
    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = signal.write_all(&[0]);
            return Err(format!("Sandbox target launch failed: {e}"));
        }
    };
    signal.write_all(&[1]).map_err(|e| e.to_string())?;
    drop(signal);
    let status = child.wait().map_err(|e| e.to_string())?;
    std::process::exit(status.code().unwrap_or(1));
}

fn seccomp() -> Result<Vec<u8>> {
    #[cfg(target_arch = "x86_64")]
    let architecture = 0xc000003e;
    #[cfg(target_arch = "aarch64")]
    let architecture = 0xc00000b7;
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    return Err("Sandbox syscall filter unsupported on this CPU".into());
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    {
        // Classic BPF: verify ABI, then deny dangerous administration/introspection
        // calls. A namespace/private mount boundary remains the filesystem policy.
        let mut code = vec![
            (0x20u16, 0u8, 0u8, 4u32),
            (0x15, 1, 0, architecture),
            (0x06, 0, 0, 0x80000000),
            (0x20, 0, 0, 0),
        ];
        #[cfg(target_arch = "x86_64")]
        code.extend([(0x35, 0, 1, 0x40000000), (0x06, 0, 0, 0x80000000)]); // reject x32 ABI
        for number in [
            libc::SYS_ptrace,
            libc::SYS_process_vm_readv,
            libc::SYS_process_vm_writev,
            libc::SYS_pidfd_getfd,
            libc::SYS_io_uring_setup,
            libc::SYS_io_uring_enter,
            libc::SYS_io_uring_register,
            libc::SYS_mount,
            libc::SYS_umount2,
            libc::SYS_pivot_root,
            libc::SYS_setns,
            libc::SYS_unshare,
            libc::SYS_bpf,
            libc::SYS_perf_event_open,
            libc::SYS_keyctl,
            libc::SYS_add_key,
            libc::SYS_request_key,
            libc::SYS_open_by_handle_at,
            libc::SYS_userfaultfd,
            libc::SYS_reboot,
            libc::SYS_kexec_load,
        ] {
            code.extend([
                (0x15, 0, 1, number as u32),
                (0x06, 0, 0, 0x00050000 | libc::EPERM as u32),
            ]);
        }
        code.push((0x06, 0, 0, 0x7fff0000));
        let mut bytes = vec![];
        for (op, jt, jf, k) in code {
            bytes.extend(op.to_ne_bytes());
            bytes.extend([jt, jf]);
            bytes.extend(k.to_ne_bytes());
        }
        Ok(bytes)
    }
}

fn install_filter() -> Result<()> {
    let bytes = fs::read("/aos/seccomp").map_err(|e| e.to_string())?;
    if bytes.is_empty() || bytes.len() % 8 != 0 || bytes.len() / 8 > 4096 {
        return Err("Invalid sandbox syscall policy".into());
    }
    let mut code: Vec<libc::sock_filter> = bytes
        .as_chunks::<8>()
        .0
        .iter()
        .map(|v| libc::sock_filter {
            code: u16::from_ne_bytes([v[0], v[1]]),
            jt: v[2],
            jf: v[3],
            k: u32::from_ne_bytes([v[4], v[5], v[6], v[7]]),
        })
        .collect();
    let policy = libc::sock_fprog {
        len: code.len() as u16,
        filter: code.as_mut_ptr(),
    };
    // SAFETY: the validated filter buffer lives through prctl, which copies it;
    // no application threads or untrusted processes have started yet.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            || libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &policy) != 0
        {
            return Err(format!(
                "Required syscall filter failed: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}
