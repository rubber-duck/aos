//! `aos-native packages`: the operator's way to see the registry of a server
//! and to keep packages in a git repository.
use super::{Author, Packages};
use crate::{app_state::State, runtime::Result};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

const USAGE: &str = "Usage:
  aos-native packages list [--state DIR]
  aos-native packages link [--state DIR] --repository NAME [--author-name NAME --author-email EMAIL] --package NAME=DIRECTORY ...

Without --state, both use the server's own state directory. Stop the server before linking.";

pub fn run(args: &[String]) -> Result<()> {
    let command = args.first().map(String::as_str);
    let mut options = BTreeMap::<&str, &str>::new();
    let mut packages = BTreeMap::new();
    for pair in args.get(1..).unwrap_or_default().chunks(2) {
        let [flag, value] = pair else {
            return Err(USAGE.into());
        };
        match (command, flag.as_str()) {
            (Some("link"), "--package") => {
                let (name, directory) = value.split_once('=').ok_or(USAGE)?;
                if packages.insert(name.into(), directory.into()).is_some() {
                    return Err(format!("{name} is there twice"));
                }
            }
            (Some("list"), "--state")
            | (Some("link"), "--state" | "--repository" | "--author-name" | "--author-email") => {
                if options.insert(flag, value).is_some() {
                    return Err(format!("{flag} is there twice"));
                }
            }
            _ => return Err(USAGE.into()),
        }
    }
    let state = options.get("--state").map(|dir| (*dir).to_owned());
    match command {
        Some("list") => {
            let root = State::directory(state)?.join("packages");
            if !root.join("catalog.json").exists() {
                return Err(format!("No package registry in {}", root.display()));
            }
            // This only reads, so the server can keep running.
            print(&Packages::read(&root, Path::new("."))?);
            Ok(())
        }
        Some("link") => {
            let repository = options.get("--repository").ok_or(USAGE)?;
            let author = match (options.get("--author-name"), options.get("--author-email")) {
                (Some(name), Some(email)) => Some(Author {
                    name: (*name).into(),
                    email: (*email).into(),
                }),
                (None, None) => None,
                _ => return Err(USAGE.into()),
            };
            let directory = State::directory(state)?;
            if !directory.join("packages/catalog.json").exists() {
                return Err(format!("No package registry in {}", directory.display()));
            }
            // Holds the server's lock until the link is complete.
            let state = State::open(Some(directory.display().to_string()), "server", &[])?;
            let mut registry = Packages::new(&state.dir.join("packages"), Path::new("."))?;
            let linked = registry.link(repository, author, &packages)?;
            println!(
                "Added {} to {} in commit {}",
                strings(&linked["packages"]).join(" and "),
                linked["repository"].as_str().unwrap_or_default(),
                linked["commit"].as_str().unwrap_or_default()
            );
            for line in registry.report() {
                eprintln!("Package registry: {line}");
            }
            Ok(())
        }
        _ => Err(USAGE.into()),
    }
}

fn strings(list: &Value) -> Vec<&str> {
    let list = list.as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(Value::as_str).collect()
}

fn print(registry: &Packages) {
    for entry in registry.list().as_array().unwrap_or(&Vec::new()) {
        let source = &entry["source"];
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let store = &source["store"];
        let place = match store["kind"].as_str() {
            Some("git") => format!(
                "git {} {} {}",
                text(&store["repository"]),
                text(&store["directory"]),
                text(&source["commit"])
            ),
            Some("bundle") => {
                let origin = &source["origin"];
                let modified = if origin["modified"] == true {
                    " with uncommitted changes"
                } else {
                    ""
                };
                format!(
                    "bundle {} {}{modified}",
                    text(&origin["repository"]),
                    text(&origin["commit"])
                )
            }
            Some(kind) => kind.to_owned(),
            None => "unrecorded".to_owned(),
        };
        println!(
            "{}@{}\t{}\t{}",
            text(&entry["name"]),
            text(&entry["version"]),
            text(&source["hash"]),
            place.trim_end()
        );
    }
    for line in registry.report() {
        println!("{line}");
    }
}
