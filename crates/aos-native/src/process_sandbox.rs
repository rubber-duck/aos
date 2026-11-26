//! Host-owned policies. Actor messages select a profile, never these settings.
use crate::runtime::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf};

#[cfg(target_os = "linux")]
mod linux;
pub mod providers;
#[cfg(target_os = "linux")]
mod proxy;
#[cfg(target_os = "linux")]
pub use linux::{Prepared, entry};

#[derive(Clone, Default)]
pub enum Sandbox {
    #[default]
    Unrestricted,
    Required(Policy),
}
#[derive(Clone)]
pub struct Mount {
    pub source: PathBuf,
    pub target: PathBuf,
    pub writable: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum Network {
    Denied,
    Https { hosts: Vec<String> },
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Limits {
    pub memory_bytes: u64,
    pub processes: u32,
}
#[derive(Clone)]
pub struct Policy {
    pub mounts: Vec<Mount>,
    pub network: Network,
    pub limits: Option<Limits>,
}
impl Policy {
    pub fn offline() -> Self {
        Self {
            mounts: vec![],
            network: Network::Denied,
            limits: None,
        }
    }
    pub fn summary(&self) -> Value {
        json!({"required":true,"filesystem":"private","network":self.network,"limits":self.limits})
    }
}
pub fn capabilities() -> Value {
    #[cfg(target_os = "linux")]
    {
        linux::capabilities()
    }
    #[cfg(not(target_os = "linux"))]
    {
        json!({"platform":std::env::consts::OS,"backend":null,"supported":false,"reason":"No process sandbox backend for this platform"})
    }
}
pub fn resolve_program(path: &std::path::Path) -> Result<PathBuf> {
    if path.components().count() > 1 {
        return path.canonicalize().map_err(|e| e.to_string());
    }
    for root in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        let candidate = root.join(path);
        if candidate.is_file() {
            return candidate.canonicalize().map_err(|e| e.to_string());
        }
    }
    Err(format!("Executable not found: {}", path.display()))
}

/// Common launch description, consumed only by the trusted in-sandbox launcher.
#[derive(Serialize, Deserialize)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub environment: BTreeMap<String, Option<String>>,
    pub proxy: bool,
}

#[cfg(not(target_os = "linux"))]
pub struct Prepared;
#[cfg(not(target_os = "linux"))]
impl Prepared {
    pub async fn new(_: &Policy, _: Launch) -> Result<Self> {
        Err("Required process sandbox unsupported on this platform".into())
    }
    pub fn command(&self) -> Result<std::process::Command> {
        Err("Required process sandbox unsupported on this platform".into())
    }
    pub async fn ready(&self, _: u32) -> Result<()> {
        Err("Required process sandbox unsupported on this platform".into())
    }
    pub fn terminate(&self) {}
}
