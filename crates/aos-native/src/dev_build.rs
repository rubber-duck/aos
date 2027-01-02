//! Operator-only entry point. The actor can build in a private staging area,
//! but has no handle to the supervisor, installed releases or operator state.
use crate::{
    app,
    packages::Build,
    process_actor::Profile,
    process_sandbox::{Limits, Mount, Policy, Sandbox},
    runtime::{Host, Result},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

// The host and the supervisor must agree on which trees to freeze. Neither
// the workspace nor the build actor can add mounts to the running host.
#[derive(Deserialize)]
struct Inputs {
    aos: Vec<String>,
    ipp: Vec<String>,
    browser: Vec<String>,
    bindgen: String,
    v8: String,
    fonts: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    version: u8,
    workspace: PathBuf,
    ipp_root: PathBuf,
    rust_sysroot: PathBuf,
    cargo_home: PathBuf,
    build_sysroot: Option<PathBuf>,
    profile: String,
    features: Vec<String>,
    renderer: String,
    #[serde(default)]
    browser: bool,
    jobs: u8,
    source_date_epoch: u64,
}

impl Config {
    fn load(file: &Path) -> Result<Self> {
        let config: Self = serde_json::from_slice(&fs::read(file).map_err(|e| e.to_string())?)
            .map_err(|e| format!("Invalid native build configuration: {e}"))?;
        if config.version != 1
            || config.profile != "dev"
            || config.features != ["window"]
            || config.renderer != "gles-host"
            || !(1..=8).contains(&config.jobs)
            || !config.workspace.is_absolute()
            || !config.ipp_root.is_absolute()
            || !config.rust_sysroot.is_absolute()
            || !config.cargo_home.is_absolute()
            || config
                .build_sysroot
                .as_ref()
                .is_some_and(|p| !p.is_absolute())
        {
            return Err("Unsupported native build configuration".into());
        }
        Ok(config)
    }
}

fn profiles(config: &Config, cache: &Path, stage: &Path) -> Result<BTreeMap<String, Profile>> {
    let mut inputs: Inputs =
        serde_json::from_str(include_str!("dev_inputs.json")).map_err(|e| e.to_string())?;
    let toolchain = &config.rust_sysroot;
    let ipp = &config.ipp_root;
    let mut policy = Policy::offline();
    policy.limits = Some(Limits {
        memory_bytes: 16 << 30,
        processes: 1024,
    });
    let mut mount = |source: PathBuf, target: &str, writable| {
        policy.mounts.push(Mount {
            source,
            target: target.into(),
            writable,
        });
    };
    if config.browser {
        inputs.aos.extend(inputs.browser);
        mount(
            config.workspace.join(inputs.bindgen),
            "/wasm-bindgen",
            false,
        );
        mount(ipp.join("source-metadata"), "/ipp/.git", false);
    }
    for (root, target, entries) in [
        (&config.workspace, "/work", inputs.aos),
        (ipp, "/ipp", inputs.ipp),
    ] {
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        for entry in entries {
            let item = root.join(&entry);
            if item
                .canonicalize()
                .map_err(|e| format!("{}: {e}", item.display()))?
                != item
            {
                return Err(format!("Expected ordinary source path: {}", item.display()));
            }
            mount(item, &format!("{target}/{entry}"), false);
        }
    }
    for dir in [
        "/usr/include",
        "/usr/libexec/gcc",
        "/usr/share/cmake",
        "/usr/share/pkgconfig",
        "/etc/alternatives/ld",
    ] {
        if Path::new(dir).exists() {
            mount(dir.into(), dir, false);
        }
    }
    mount(
        config.cargo_home.join("registry"),
        "/home/actor/.cargo/registry",
        false,
    );
    mount(toolchain.clone(), "/rust", false);
    mount(config.workspace.join(inputs.v8), "/v8.a", false);
    let mut caches = vec![
        ("aos", "/work/target"),
        ("ipp", "/ipp/target"),
        ("tmp", "/scratch"),
    ];
    if config.browser {
        caches.push(("browser", "/work/work"));
    }
    for (name, target) in caches {
        let dir = cache.join(name);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        if !dir.symlink_metadata().map_err(|e| e.to_string())?.is_dir() {
            return Err("Invalid build cache directory".into());
        }
        mount(dir, target, true);
    }
    mount(stage.into(), "/output", true);
    // Keep host environment and provider credentials out of build scripts.
    let mut environment: BTreeMap<String, Option<String>> = [
        ("PATH", "/rust/bin:/usr/bin:/bin"),
        ("TMPDIR", "/scratch"),
        ("CARGO_NET_OFFLINE", "true"),
        ("CARGO_PROFILE_DEV_DEBUG", "0"),
        ("RUSTY_V8_ARCHIVE", "/v8.a"),
        ("IPP_ROOT", "/ipp"),
        ("PYTHONDONTWRITEBYTECODE", "1"),
    ]
    .into_iter()
    .map(|(k, v)| (k.into(), Some(v.into())))
    .collect();
    environment.insert("CARGO_BUILD_JOBS".into(), Some(config.jobs.to_string()));
    if config.browser {
        environment.insert("WASM_BINDGEN".into(), Some("/wasm-bindgen".into()));
    }
    // Turso would otherwise embed the dependency compilation time, making
    // a clean rebuild differ from a build that reused the Cargo cache.
    environment.insert(
        "SOURCE_DATE_EPOCH".into(),
        Some(config.source_date_epoch.to_string()),
    );
    if let Some(sysroot) = &config.build_sysroot {
        mount(sysroot.into(), "/deps", false);
        for (k, v) in [
            ("PATH", "/rust/bin:/deps/usr/bin:/usr/bin:/bin"),
            ("LIBRARY_PATH", "/deps/usr/lib64"),
            ("LD_LIBRARY_PATH", "/deps/usr/lib64"),
            ("PKG_CONFIG_PATH", "/deps/usr/lib64/pkgconfig"),
        ] {
            environment.insert(k.into(), Some(v.into()));
        }
    }
    // IPP's generated assets are input to packaging only. Do not mount a
    // file through a writable target directory owned by a previous build.
    for font in &inputs.fonts {
        let name = font.rsplit('/').next().unwrap_or(font);
        mount(ipp.join(font), &format!("/fonts/{name}"), false);
    }
    Ok([
        ("dev-cargo", toolchain.join("bin/cargo")),
        ("dev-ipp", "python3".into()),
        ("dev-package", "node".into()),
    ]
    .into_iter()
    .map(|(name, program)| {
        (
            name.into(),
            Profile {
                program,
                arguments: vec![],
                cwd: ".".into(),
                private_cwd: false,
                sandbox: Sandbox::Required(policy.clone()),
                environment: environment.clone(),
            },
        )
    })
    .collect())
}

pub async fn run(
    file: &Path,
    bundle: &Path,
    builder: &Path,
    cache: &Path,
    stage: &Path,
) -> Result<()> {
    let config = Config::load(file)?;
    let build: Build = serde_json::from_slice(&fs::read(builder).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if build.package != "@app/native-builder" {
        return Err("Expected native development actor".into());
    }
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let runtime = app::start_local(Host::new("/local"), bundle, None, temp.path(), |_| {
        profiles(&config, cache, stage)
    })
    .await?;
    let address = "/local/builder";
    runtime
        .service
        .spawn_scoped(
            address.into(),
            build,
            json!({"features":config.features,"renderer":config.renderer,"browser":config.browser}),
            runtime.backend.clone(),
            vec!["dev-cargo".into(), "dev-ipp".into(), "dev-package".into()],
            None,
        )
        .await?;
    let result = async {
        let mut steps = vec!["build.host", "build.renderer"];
        if config.browser {
            steps.extend(["build.browser-host", "build.browser-renderer"]);
        }
        steps.push("build.package");
        for step in steps {
            eprintln!("{step}");
            let reply = runtime
                .driver
                .call_with_timeout(address, step, json!({}), None, Duration::from_secs(1840))
                .await?;
            let payload = reply.message.payload;
            if payload["exit"]["success"] != true {
                return Err(format!(
                    "{step} failed: {}\n{}\n{}",
                    payload["exit"],
                    payload["stdout"].as_str().unwrap_or(""),
                    payload["stderr"].as_str().unwrap_or("")
                ));
            }
            println!("{}", json!({"step":step,"exit":payload["exit"]}));
        }
        Ok(())
    }
    .await;
    runtime.service.stop_all().await?;
    result
}
