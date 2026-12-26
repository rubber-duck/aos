//! Provider profiles are host configuration, separate from model-supplied args.
use super::{Limits, Mount, Network, Policy, resolve_program};
use crate::{process_actor::Profile, runtime::Result};
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
};

/// Only a native actor's own data directory is writable. Never mount the
/// operator's HOME. The profile still supplies isolated settings and auth.
pub(crate) fn session_mount(package: &str, home: &Path) -> Result<(&'static str, Mount)> {
    let (profile, relative) = match package {
        "@aos/codex" => ("codex", ".codex/sessions"),
        "@aos/claude" => ("claude-stream", ".claude/projects"),
        "@aos/agy" => ("agy", ".gemini/antigravity-cli"),
        "@aos/muse" => ("muse", ".local/share/muse"),
        _ => return Err("Unsupported native provider".into()),
    };
    let source = home.join(relative);
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    let base = home
        .parent()
        .and_then(Path::parent)
        .ok_or("Missing provider root")?;
    let mut dir = base.to_owned();
    for component in source
        .strip_prefix(base)
        .map_err(|e| e.to_string())?
        .components()
    {
        dir.push(component);
        if let Err(e) = builder.create(&dir)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(e.to_string());
        }
        if !dir.symlink_metadata().map_err(|e| e.to_string())?.is_dir() {
            return Err("Invalid private provider mount".into());
        }
    }
    Ok((
        profile,
        Mount {
            source,
            target: PathBuf::from("/home/actor").join(relative),
            writable: true,
        },
    ))
}

fn policy(repository: &Path, name: &str, fixture: bool, program: &Path) -> Result<Policy> {
    let mut policy = Policy::offline();
    let mut readonly = |source: PathBuf, target: PathBuf| {
        policy.mounts.push(Mount {
            source,
            target,
            writable: false,
        });
    };
    let fixture_files: &[&str] = match name {
        "codex" => &[
            "scripts/codex/fixture.mjs",
            "scripts/agents/model-inbox-fixture.mjs",
            "scripts/agents/stop-fixture.mjs",
            "scripts/codex/voice-fixture.mjs",
            "scripts/codex/policy.mjs",
            "scripts/agent-tools/filesystem.mjs",
        ],
        "claude" => &[
            "scripts/claude/fixture.mjs",
            "scripts/agents/model-inbox-fixture.mjs",
            "scripts/agents/stop-fixture.mjs",
        ],
        "agy" | "muse" => &[
            "scripts/agents/fixture.mjs",
            "scripts/agents/model-inbox-fixture.mjs",
            "scripts/agents/stop-fixture.mjs",
        ],
        _ => return Err(format!("Unknown provider profile: {name}")),
    };
    if name == "muse" {
        readonly(
            repository.join("scripts/agents/muse-settings.json"),
            PathBuf::from("/home/actor/.config/muse/settings.json"),
        );
    }
    if name == "agy" {
        readonly(
            repository.join("scripts/agents/aos-agent.md"),
            PathBuf::from("/home/actor/.gemini/config/agents/aos.md"),
        );
        readonly(
            repository.join("scripts/agents/agy-mcp.json"),
            PathBuf::from("/home/actor/.gemini/config/mcp_config.json"),
        );
        readonly(
            repository.join("scripts/agents/agy-settings.json"),
            PathBuf::from("/home/actor/.gemini/antigravity-cli/settings.json"),
        );
    }
    if fixture {
        for relative in fixture_files {
            readonly(repository.join(relative), repository.join(relative));
        }
        return Ok(policy);
    }
    // Helpers are installed alongside Codex; only that immutable installation is shared.
    if name == "codex" {
        if let Ok(executable) = resolve_program(program)
            && let Some(parent) = executable.parent()
        {
            for helper in ["codex-code-mode-host", "codex-exec-server"] {
                let path = parent.join(helper);
                if path.is_file() {
                    readonly(path.clone(), path);
                }
            }
        }
        for relative in [
            "scripts/codex/deny-tools.mjs",
            "scripts/agent-tools/filesystem.mjs",
        ] {
            readonly(
                repository.join(relative),
                Path::new("/opt/aos").join(relative),
            );
            readonly(repository.join(relative), repository.join(relative));
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let (source, target) = match name {
            "codex" => (
                std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".codex"))
                    .join("auth.json"),
                PathBuf::from("/home/actor/.codex/auth.json"),
            ),
            "claude" => (
                std::env::var_os("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".claude"))
                    .join(".credentials.json"),
                PathBuf::from("/home/actor/.claude/.credentials.json"),
            ),
            "agy" => {
                let path = ".gemini/antigravity-cli/antigravity-oauth-token";
                (home.join(path), Path::new("/home/actor").join(path))
            }
            "muse" => (
                std::env::var_os("XDG_CONFIG_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".config"))
                    .join("muse/auth.json"),
                PathBuf::from("/home/actor/.config/muse/auth.json"),
            ),
            _ => unreachable!(),
        };
        if source.is_file() {
            readonly(source, target);
        }
    }
    policy.network = Network::Https {
        hosts: match name {
            "codex" => vec!["chatgpt.com", "api.openai.com", "auth.openai.com"],
            "claude" => vec![
                "api.anthropic.com",
                "claude.ai",
                "console.anthropic.com",
                "platform.claude.com",
            ],
            "agy" => vec![
                "daily-cloudcode-pa.googleapis.com",
                "oauth2.googleapis.com",
                "www.googleapis.com",
            ],
            "muse" => vec!["api.meta.ai", "auth.meta.com"],
            _ => unreachable!(),
        }
        .into_iter()
        .map(String::from)
        .collect(),
    };
    policy.limits = resource_limits(std::env::var_os("AOS_SANDBOX_LIMITS").as_deref())?;
    Ok(policy)
}

/// Off unless the operator opts in. Once requested, limits are required: a host
/// that cannot apply them refuses the launch.
fn resource_limits(setting: Option<&OsStr>) -> Result<Option<Limits>> {
    match setting.map(|value| value.to_str()) {
        None | Some(Some("" | "0")) => Ok(None),
        Some(Some("1")) => Ok(Some(Limits {
            memory_bytes: 4 * 1024 * 1024 * 1024,
            processes: 512,
        })),
        Some(_) => Err("AOS_SANDBOX_LIMITS must be 0 or 1".into()),
    }
}

// Muse's official launcher keeps its active release beside itself. Pin just
// the executable for this host lifetime. Never share the user's bin directory.
fn muse_release(program: &Path) -> PathBuf {
    let Some(parent) = program.parent() else {
        return program.into();
    };
    if program.file_name().and_then(|v| v.to_str()) == Some("muse")
        && let Ok(version) = std::fs::read_to_string(parent.join(".muse-version"))
    {
        let version = version.trim();
        if !version.is_empty()
            && version.len() < 128
            && version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
        {
            return parent.join(format!("muse-bin-{version}"));
        }
    }
    program.into()
}

fn mcp_profile(repository: &Path, root: &Path, profile: &str, fixture: bool) -> Result<Profile> {
    // Antigravity lists its models only when it is not started for a chat.
    let listing = profile == "agy-models";
    let name = if listing { "agy" } else { profile };
    let node = PathBuf::from("node");
    let mut sandbox = policy(repository, name, fixture, &node)?;
    for file in ["bridge.mjs", "mcp.mjs"] {
        sandbox.mounts.push(Mount {
            source: repository.join("scripts/agents").join(file),
            target: Path::new("/opt/aos-agent").join(file),
            writable: false,
        });
    }
    if name == "claude" {
        sandbox.mounts.push(Mount {
            source: repository.join("scripts/claude/tool-guard.mjs"),
            target: PathBuf::from("/opt/aos-agent/claude-tool-guard.mjs"),
            writable: false,
        });
    }
    let mut arguments = vec!["/opt/aos-agent/bridge.mjs".to_owned()];
    if fixture {
        arguments.push("/usr/bin/node".into());
        if name == "claude" {
            arguments.push(
                repository
                    .join("scripts/claude/fixture.mjs")
                    .display()
                    .to_string(),
            );
        } else {
            arguments.push(
                repository
                    .join("scripts/agents/fixture.mjs")
                    .display()
                    .to_string(),
            );
            arguments.push(name.into());
            if listing {
                arguments.push("models".into());
            }
        }
    } else {
        let configured = std::env::var_os(format!("AOS_{}_BINARY", name.to_uppercase()))
            .map(PathBuf::from)
            .unwrap_or_else(|| name.into());
        // Optional CLIs may be absent. Keep the missing mount on the required
        // profile so opening that provider fails without breaking other actors.
        let executable = resolve_program(&configured).unwrap_or_else(|_| {
            if configured.is_absolute() || configured.components().count() > 1 {
                configured
            } else {
                // A missing bare name must never resolve against the host cwd.
                Path::new("/usr/bin").join(configured)
            }
        });
        let source = if name == "muse" {
            muse_release(&executable)
        } else {
            executable
        };
        let target = Path::new("/opt/aos-agent").join(name);
        sandbox.mounts.push(Mount {
            source,
            target: target.clone(),
            writable: false,
        });
        arguments.push(target.display().to_string());
        let flags: &[&str] = match name {
            "agy" if listing => &["--output-format", "stream-json", "models"],
            "agy" => &[
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--agent",
                "aos",
                "--disable-slash-commands",
            ],
            "muse" => &[
                "serve",
                "--provider",
                "meta",
                "--trust-workspace",
                "-c",
                "run.toolset=[\"mcp__aos__*\"]",
                "--disable-write",
                "--disable-shell",
            ],
            _ => &[],
        };
        arguments.extend(flags.iter().map(|s| s.to_string()));
    }
    Ok(Profile {
        program: node,
        arguments,
        cwd: root.into(),
        private_cwd: true,
        sandbox: super::Sandbox::Required(sandbox),
        environment: provider_environment(name),
    })
}

fn provider_environment(name: &str) -> std::collections::BTreeMap<String, Option<String>> {
    let mut environment = std::collections::BTreeMap::new();
    if name == "claude" {
        for (key, value) in [
            ("ENABLE_TOOL_SEARCH", "false"),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
        ] {
            environment.insert(key.into(), Some(value.into()));
        }
    }
    environment
}

pub fn profile(repository: &Path, root: &Path, name: &str, fixture: bool) -> Result<Profile> {
    let (provider, variable, script) = match name {
        "codex" => ("codex", "AOS_CODEX_BINARY", "scripts/codex/fixture.mjs"),
        "codex-voice" => (
            "codex",
            "AOS_VOICE_CODEX_BINARY",
            "scripts/codex/voice-fixture.mjs",
        ),
        "claude" => ("claude", "AOS_CLAUDE_BINARY", "scripts/claude/fixture.mjs"),
        "agy" | "agy-models" | "muse" => return mcp_profile(repository, root, name, fixture),
        "claude-stream" => return mcp_profile(repository, root, "claude", fixture),
        _ => return Err(format!("Unknown provider profile: {name}")),
    };
    let program: PathBuf = if fixture {
        "node".into()
    } else {
        std::env::var_os(variable)
            .map(Into::into)
            .unwrap_or_else(|| provider.into())
    };
    let arguments = if fixture {
        vec![repository.join(script).display().to_string()]
    } else if provider == "codex" {
        vec!["app-server".into()]
    } else {
        vec![]
    };
    // The launcher clears the entire environment. Only these Claude runtime
    // controls are configured; no provider credentials are taken from env.
    Ok(Profile {
        sandbox: super::Sandbox::Required(policy(repository, provider, fixture, &program)?),
        program,
        arguments,
        cwd: root.into(),
        private_cwd: true,
        environment: provider_environment(provider),
    })
}

/// The retained native comparison harness controls its provider on stdio too.
/// Its trace writer stays in the trusted harness, outside the provider scope.
pub async fn codex_stdio(repository: &Path, fixture: bool, extra: &[String]) -> Result<()> {
    let mut profile = profile(repository, repository, "codex", fixture)?;
    if !fixture {
        profile.arguments.extend_from_slice(extra);
    }
    let super::Sandbox::Required(policy) = profile.sandbox else {
        return Err("Codex requires a sandbox".into());
    };
    let sandbox = super::Prepared::new(
        &policy,
        super::Launch {
            program: profile.program,
            args: profile.arguments,
            environment: profile.environment,
            proxy: false,
        },
    )
    .await?;
    let mut child = smol::process::Command::from(sandbox.command()?)
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    sandbox.ready(child.id()).await?;
    let status = child.status().await.map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Sandboxed Codex exited with {status}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_limits_are_opt_in() {
        let limits = |value: Option<&str>| resource_limits(value.map(OsStr::new));
        for off in [None, Some(""), Some("0")] {
            assert!(limits(off).unwrap().is_none());
        }
        let on = limits(Some("1")).unwrap().unwrap();
        assert_eq!((on.memory_bytes, on.processes), (4 << 30, 512));
        assert!(limits(Some("yes")).is_err());
    }
}
