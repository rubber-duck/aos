//! An actor for tests with provider fixtures. It takes a call and never
//! answers, or goes away with it, refuses one, and describes one in a hostile
//! way.
use super::*;

pub(super) fn start(host: &Arc<Host>) -> Result<InitialGrant> {
    let actions = ["import.run", "import.check", "import.undo", "import.odd"];
    let descriptions = [
        "Run the nightly import. It never answers.",
        "Check the last import",
        "Undo the last import",
        "**Run**\u{202e} it\n\n# Now\u{200b} <b>please</b> and then keep going for a very long time",
    ];
    let messages = std::iter::zip(actions, descriptions)
        .map(|(action, text)| {
            let shape = json!({"type":"object"});
            (
                action.to_owned(),
                schema::definition(&["incoming"], shape, text),
            )
        })
        .chain([(
            "import.result".into(),
            schema::definition(&["outgoing"], json!({"type":"object"}), "What came of it"),
        )])
        .collect();
    let (actor, inbox) = host.register_with_authority(
        &host.address("importer"),
        true,
        schema::description("importer", "Imports for tests", messages),
        json!({}),
        false,
    )?;
    let grant = actor_role(
        host,
        &actor.actor,
        "importer",
        &[&actions[..], &["discover", "describe"]].concat(),
    )?;
    let host = Arc::downgrade(host);
    smol::spawn(async move {
        let mut waiting = Vec::new();
        while let Ok(request) = inbox.recv().await {
            match request.message.kind.as_str() {
                "import.run" if request.message.payload["late"] == true => {
                    let actor = actor.clone();
                    smol::spawn(async move {
                        smol::Timer::after(Duration::from_secs(2)).await;
                        let _ = actor.reply(&request, "import.result", json!({"late":true}));
                    })
                    .detach();
                }
                "import.run" if request.message.payload["leave"] == true => {
                    if let Some(host) = host.upgrade() {
                        let _ = host.remove_actor(&actor.actor, false);
                    }
                    return;
                }
                "import.run" => waiting.push(request),
                "import.undo" => {
                    let sent = &request.message.payload;
                    actor.error(&request, "failed", format!("deadline expired for {sent}"));
                }
                _ => {
                    let result = request.message.payload.clone();
                    let _ = actor.reply(&request, "import.result", result);
                }
            }
        }
    })
    .detach();
    Ok(grant)
}
