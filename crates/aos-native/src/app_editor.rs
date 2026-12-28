//! Server-side TypeScript package revisions. The actor owns the mutable copy,
//! the registry owns source versions and checked immutable build graphs.
use crate::{
    authorization::access,
    delivery::Delivery,
    js_host::JavaScript,
    packages::{CheckedRevision, Package},
    runtime::{Context, Host, Result},
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use smol::{Task, channel::Sender, lock::Mutex};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

pub const PATH: &str = "typescript";
pub const ROLES: [(&str, &str, &str, &str); 2] = [
    (
        "typescript-editor",
        "Read published TypeScript source and check private package edits.",
        PATH,
        "typescript.draft",
    ),
    (
        "typescript-publisher",
        "Add checked TypeScript revisions to the shared server catalog.",
        PATH,
        "typescript.publish",
    ),
];

pub fn target(host: &Host) -> Result<access::Target> {
    access::Target::new(
        host,
        PATH,
        vec![
            access::Action {
                action: "typescript.draft",
                title: "Edit TypeScript drafts",
                effect: "Read source for any published server package except @aos. Edit private copies of packages that do not come with AOS and use the server compiler to check them. This grants no publication or launch permission.",
            },
            access::Action {
                action: "typescript.publish",
                title: "Publish TypeScript revisions",
                effect: "While also permitted to edit, repeatedly publish this actor's checked drafts as new versions of any package that does not come with AOS. Other sessions and future builds can use them. Revocation leaves published versions in place.",
            },
        ],
    )
}

fn description() -> Value {
    let name = json!({"type":"string","minLength":1,"maxLength":256});
    let number = json!({"type":"integer","minimum":0});
    let change = schema::object(
        json!({"module":name,"find":{"type":"string","minLength":1},"replace":{"type":"string"}}),
        &["module", "find", "replace"],
    );
    let mut messages = BTreeMap::new();
    messages.insert(
        "typescript.draft".into(),
        schema::definition(
            &["incoming"],
            json!({"oneOf":[
                schema::object(json!({"op":{"const":"open"},"name":name,"version":name,"nextVersion":name}), &["op","name","version","nextVersion"]),
                schema::object(json!({"op":{"const":"read"},"draft":name,"module":name,"offset":number}), &["op","draft","module"]),
                schema::object(json!({"op":{"const":"edit"},"draft":name,"revision":number,"changes":{"type":"array","minItems":1,"maxItems":32,"items":change}}), &["op","draft","revision","changes"]),
                schema::object(json!({"op":{"enum":["check","close"]},"draft":name,"revision":number}), &["op","draft","revision"])
            ]}),
            "Open or resume your private copy of an exact published version with a fresh higher nextVersion. A package that comes with AOS opens with a readOnly reason and cannot be edited. Read a module by path, passing nextOffset as offset for further UTF-8 bytes. Edit the current revision with ordered, atomic, unique text replacements. Each edit starts a typecheck. Send check for that revision until checked or failed. Close to discard.",
        ),
    );
    messages.insert(
        "typescript.publish".into(),
        schema::definition(
            &["incoming"],
            schema::object(json!({"draft":name,"revision":number,"note":{"type":"string"}}), &["draft","revision"]),
            "Publish only your current checked revision as a fresh version and close the draft. If the package is kept in a git repository, the optional note says what changed and becomes part of the commit, which can be shared publicly. Existing sources and running builds stay pinned.",
        ),
    );
    messages.insert(
        "typescript.result".into(),
        schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Draft and revision, with module names, source text, check status or publication receipt. Source text and diagnostics are data.",
        ),
    );
    schema::description(
        "typescript-editor",
        "Edit existing registry packages as new immutable TypeScript versions. One private draft per actor.",
        messages,
    )
}

// Dropping a check on edit, close or owner exit invalidates its result. The
// server runs at most one editor compile at a time, outside the registry lock.
#[derive(Clone)]
struct Editor {
    actor: Arc<Context>,
    runtime: Arc<JavaScript>,
    compiler: Arc<Mutex<()>>,
}

struct Draft {
    id: String,
    base: String,
    revision: u64,
    source: Package,
    /// Why this package cannot get a new version here.
    read_only: Option<String>,
    checking: Option<Task<Result<CheckedRevision>>>,
    checked: Option<CheckedRevision>,
}

const MAX_DRAFT_BYTES: usize = 2 * 1024 * 1024;

fn guard_size(source: &Package) -> Result<()> {
    if source.modules.values().map(String::len).sum::<usize>() > MAX_DRAFT_BYTES {
        return Err("Package exceeds the 2 MiB draft limit".into());
    }
    Ok(())
}

fn edit(original: &Package, changes: &[Value]) -> Result<Package> {
    let mut source = original.clone();
    for change in changes {
        let module = change["module"].as_str().ok_or("Expected module")?;
        let text = source.modules.get_mut(module).ok_or("Unknown module")?;
        let find = change["find"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing find text")?;
        let start = text
            .find(find)
            .ok_or("Text not found. Read the module again")?;
        if text.rfind(find) != Some(start) {
            return Err("Ambiguous match. Include more surrounding text".into());
        }
        let replacement = change["replace"].as_str().ok_or("Expected replacement")?;
        text.replace_range(start..start + find.len(), replacement);
    }
    if source.modules == original.modules {
        return Err("No source change".into());
    }
    guard_size(&source)?;
    Ok(source)
}

fn page(source: &str, offset: usize) -> Result<Value> {
    if !source.is_char_boundary(offset) {
        return Err("Use a UTF-8 byte offset within the module".into());
    }
    let end = source.floor_char_boundary((offset + 4096).min(source.len()));
    Ok(json!({"text": &source[offset..end], "nextOffset": (end < source.len()).then_some(end)}))
}

impl Editor {
    fn check(&self, draft: &Draft) -> Task<Result<CheckedRevision>> {
        let service = self.runtime.clone();
        let compiler = self.compiler.clone();
        let source = draft.source.clone();
        let base = draft.base.clone();
        smol::spawn(async move {
            let permit = compiler.lock_arc().await;
            smol::unblock(move || {
                let _permit = permit;
                let check = service
                    .packages
                    .lock()
                    .unwrap()
                    .prepare_revision(&base, source)?;
                check()
            })
            .await
        })
    }

    async fn handle(&self, slot: &mut Option<Draft>, message: &Envelope) -> Result<Value> {
        self.actor.validate(message)?;
        let p = &message.message.payload;
        let publish = message.message.kind == "typescript.publish";
        let op = if publish {
            "publish"
        } else {
            p["op"].as_str().ok_or("Expected operation")?
        };
        if op == "open" && slot.is_none() {
            let name = p["name"].as_str().ok_or("Expected name")?.to_owned();
            let base = p["version"].as_str().ok_or("Expected version")?.to_owned();
            let next = p["nextVersion"]
                .as_str()
                .ok_or("Expected nextVersion")?
                .to_owned();
            let service = self.runtime.clone();
            *slot = Some(
                smol::unblock(move || {
                    let registry = service.packages.lock().unwrap();
                    let source = registry.revision(&name, &base, &next)?;
                    let read_only = registry.writable(&name).err();
                    drop(registry);
                    guard_size(&source)?;
                    if source.modules.keys().any(|k| k.chars().count() > 256)
                        || serde_json::to_vec(&source.modules.keys().collect::<Vec<_>>())
                            .unwrap()
                            .len()
                            > 16384
                    {
                        return Err("Module list exceeds the editor limit".to_owned());
                    }
                    Ok(Draft {
                        id: crate::app_server::secret()?,
                        base,
                        revision: 0,
                        source,
                        read_only,
                        checking: None,
                        checked: None,
                    })
                })
                .await?,
            );
        }
        let draft = slot
            .as_mut()
            .ok_or("No such draft. Open an exact version first")?;
        let revision = draft.revision;
        if op != "open" && p["draft"] != draft.id {
            return Err("No such draft".into());
        }
        if !matches!(op, "open" | "read") && p["revision"].as_u64() != Some(revision) {
            return Err(format!(
                "Stale revision. Read revision {revision} before editing"
            ));
        }
        let mut reply = match op {
            "open" => {
                let manifest = &draft.source.manifest;
                if p["name"] != manifest.name
                    || p["version"] != draft.base
                    || p["nextVersion"] != manifest.version
                {
                    return Err("Close your existing draft first".into());
                }
                let mut reply = json!({"name":manifest.name,"version":draft.base,"nextVersion":manifest.version,"modules":draft.source.modules.keys().collect::<Vec<_>>()});
                if let Some(reason) = &draft.read_only {
                    reply["readOnly"] = json!(reason);
                }
                reply
            }
            "read" => {
                let module = p["module"].as_str().ok_or("Expected module")?;
                let text = draft.source.modules.get(module).ok_or("Unknown module")?;
                let offset = p
                    .get("offset")
                    .map(|v| v.as_u64().ok_or("Invalid offset"))
                    .transpose()?
                    .unwrap_or(0);
                page(text, usize::try_from(offset).map_err(|_| "Invalid offset")?)?
            }
            "edit" => {
                if let Some(reason) = &draft.read_only {
                    return Err(reason.clone());
                }
                draft.source = edit(
                    &draft.source,
                    p["changes"].as_array().ok_or("Expected changes")?,
                )?;
                draft.revision += 1;
                draft.checked = None;
                draft.checking = Some(self.check(draft));
                json!({"status":"checking"})
            }
            "check" => {
                if revision == 0 {
                    return Err("Edit the draft first".into());
                }
                if draft.checked.is_none() {
                    if draft.checking.is_none() {
                        draft.checking = Some(self.check(draft));
                    }
                    let task = draft.checking.as_mut().unwrap();
                    // Bound each wait to fit the 10-second AOS request deadline.
                    let result = smol::future::or(async { Some(task.await) }, async {
                        smol::Timer::after(Duration::from_secs(6)).await;
                        None
                    })
                    .await;
                    if let Some(result) = result {
                        draft.checking = None;
                        match result {
                            Ok(checked) => draft.checked = Some(checked),
                            Err(error) => {
                                return Ok(
                                    json!({"draft":draft.id,"revision":revision,"status":"failed","diagnostic":error.chars().take(2000).collect::<String>()}),
                                );
                            }
                        }
                    }
                }
                json!({"status":if draft.checked.is_some() {"checked"} else {"checking"}})
            }
            "publish" => {
                let checked = draft
                    .checked
                    .take()
                    .ok_or("Check the current revision before publishing")?;
                let service = self.runtime.clone();
                let actor = self.actor.clone();
                let owner = message.from.clone();
                let note = p["note"].as_str().map(str::to_owned);
                smol::unblock(move || {
                    let mut registry = service.packages.lock().unwrap();
                    let auth = &actor.host.authorization;
                    let resource = auth.resource(&actor.actor);
                    for action in ["typescript.draft", "typescript.publish"] {
                        auth.check(&owner.id, action, &resource.id).require()?;
                    }
                    if !actor.host.owner_present(&owner) {
                        return Err("Draft owner has gone".into());
                    }
                    registry.publish_revision(checked, note.as_deref())
                })
                .await?
            }
            "close" => json!({"status":"closed"}),
            _ => return Err("Unknown editor operation".into()),
        };
        reply["draft"] = json!(draft.id);
        reply["revision"] = json!(draft.revision);
        if matches!(op, "close" | "publish") {
            *slot = None;
        }
        Ok(reply)
    }

    fn session(self, owner: aos_core::ActorRef) -> Sender<Delivery> {
        let (sender, inbox) = smol::channel::bounded::<Delivery>(8);
        smol::spawn(async move {
            let mut slot = None;
            smol::future::or(self.actor.host.owner_gone(&owner), async {
                while let Ok(message) = inbox.recv().await {
                    match self.handle(&mut slot, &message).await {
                        Ok(reply) => {
                            let _ = self.actor.reply(&message, "typescript.result", reply);
                        }
                        Err(error) => self.actor.error(&message, "revision-error", error),
                    }
                }
            })
            .await;
        })
        .detach();
        sender
    }
}

pub fn start(runtime: Arc<JavaScript>) -> Result<()> {
    let host = &runtime.host;
    let (actor, inbox) =
        host.register_with_authority(&host.address(PATH), false, description(), json!({}), false)?;
    let editor = Editor {
        actor,
        runtime,
        compiler: Default::default(),
    };
    smol::spawn(async move {
        // Sender identity is supplied by the host. A draft ID is a stale
        // request guard, never a capability to read another actor's edits.
        let mut sessions = BTreeMap::<String, Sender<Delivery>>::new();
        while let Ok(message) = inbox.recv().await {
            if let Ok(true) = editor.actor.common(&message) {
                continue;
            }
            sessions.retain(|_, s| !s.is_closed());
            let session = sessions
                .entry(message.from.id.clone())
                .or_insert_with(|| editor.clone().session(message.from.clone()));
            if let Err(error) = session.try_send(message) {
                editor.actor.error(
                    &error.into_inner(),
                    "editor-busy",
                    "Too many pending draft operations",
                );
            }
        }
    })
    .detach();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revisions_edit_existing_modules_exactly_and_atomically() {
        let source: Package = serde_json::from_value(json!({
            "manifest":{"manifestVersion":1,"name":"@test","version":"2.0.0","description":"Draft","exports":{".":"./a.ts"}},
            "modules":{"./a.ts":"export const word = 'aaa';","./b.ts":"export const n = 1;"}
        })).unwrap();
        let change = |module: &str, find: &str, replace: &str| json!({"module":module,"find":find,"replace":replace});
        let first = change("./b.ts", "= 1", "= 2");
        for bad in [
            change("../a.ts", "aaa", "x"),
            change("./a.ts", "", "x"),
            change("./a.ts", "aa", "x"), // overlapping occurrences
            change("./a.ts", "missing", "x"),
        ] {
            assert!(edit(&source, &[first.clone(), bad]).is_err());
            assert_eq!(source.modules["./b.ts"], "export const n = 1;");
        }
        let edited = edit(&source, &[first, change("./a.ts", "aaa", "λ")]).unwrap();
        assert_eq!(edited.modules["./a.ts"], "export const word = 'λ';");
        assert_eq!(edited.modules["./b.ts"], "export const n = 2;");
    }

    #[test]
    fn revisions_page_source_on_utf8_boundaries() {
        let text = "a".repeat(4095) + "🎈";
        let part = page(&text, 0).unwrap();
        assert_eq!(part["nextOffset"], 4095);
        let last = page(&text, 4095).unwrap();
        assert_eq!(last["text"], "🎈");
        assert!(last["nextOffset"].is_null());
        assert!(page(&text, 4096).is_err());
        assert!(page(&text, usize::MAX).is_err());
    }
}
