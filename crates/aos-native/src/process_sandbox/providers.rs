//! Provider profiles are host configuration, separate from model-supplied args.
use super::{Limits, Mount, Network, Policy, resolve_program};
use crate::runtime::Result;
use std::path::{Path, PathBuf};

pub fn policy(repository: &Path, name: &str, fixture: bool, program: &Path) -> Result<Policy> {
    let mut policy = Policy::offline();
    let mut readonly = |source: PathBuf, target: PathBuf| {
        policy.mounts.push(Mount {
            source,
            target,
            writable: false,
        });
    };
    if fixture {
        for relative in if name == "codex" {
            vec![
                "scripts/codex/fixture.mjs",
                "scripts/codex/voice-fixture.mjs",
                "scripts/codex/policy.mjs",
                "scripts/agent-tools/filesystem.mjs",
            ]
        } else {
            vec!["scripts/claude/fixture.mjs"]
        } {
            readonly(repository.join(relative), repository.join(relative));
        }
        return Ok(policy);
    }
    // Helpers are installed alongside Codex; only that immutable installation is shared.
    if name == "codex" {
        if let Ok(executable) = resolve_program(program)
            && let Some(parent) = executable.parent()
        {
            readonly(parent.to_owned(), parent.to_owned());
        }
        for relative in [
            "scripts/codex/deny-tools.mjs",
            "scripts/agent-tools/filesystem.mjs",
        ] {
            readonly(repository.join(relative), repository.join(relative));
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let (source, target) = if name == "codex" {
            (
                std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".codex"))
                    .join("auth.json"),
                PathBuf::from("/home/actor/.codex/auth.json"),
            )
        } else {
            (
                std::env::var_os("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".claude"))
                    .join(".credentials.json"),
                PathBuf::from("/home/actor/.claude/.credentials.json"),
            )
        };
        if source.is_file() {
            readonly(source, target);
        }
    }
    policy.network = Network::Https {
        hosts: if name == "codex" {
            vec!["chatgpt.com", "api.openai.com", "auth.openai.com"]
        } else {
            vec![
                "api.anthropic.com",
                "claude.ai",
                "console.anthropic.com",
                "platform.claude.com",
            ]
        }
        .into_iter()
        .map(String::from)
        .collect(),
    };
    policy.limits = Some(Limits {
        memory_bytes: 4 * 1024 * 1024 * 1024,
        processes: 512,
    });
    Ok(policy)
}
