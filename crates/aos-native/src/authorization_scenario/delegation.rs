//! Three independent host instances. Only the owner's policy can authorize
//! file access. The assistant uses the public SDK from a scoped V8 isolate.
use super::*;
use crate::{
    filesystem, registry,
    runtime::{Host, start_standard},
};

fn participant(host: &Arc<Host>, name: &str) -> Result<Arc<Context>> {
    let (ctx, inbox) = host.register(
        &host.address(name),
        false,
        schema::description("participant", "Delegation participant", BTreeMap::new()),
        json!({}),
    )?;
    start_standard(ctx.clone(), inbox);
    Ok(ctx)
}

async fn permit(
    admin: &Context,
    subject: &str,
    target: &Resource,
    name: &str,
    actions: &[&str],
) -> Result<()> {
    let permissions: Vec<_> = actions
        .iter()
        .map(|action| json!({"action":action,"resourceType":target.resource_type}))
        .collect();
    let role = role(admin, name, json!(permissions)).await?;
    assign(admin, subject, &role, scope(target)).await?;
    Ok(())
}

pub(super) async fn run(admin: &Context, assistant: &Context) -> Result<()> {
    let owner = Host::new("/owner");
    registry::start(&owner)?;
    let operator = participant(&owner, "operator")?;
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    std::fs::write(dir.path().join("review.txt"), "read access").map_err(|e| e.to_string())?;
    let listener = smol::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
    let streams = filesystem::start(&owner, dir.path(), endpoint.clone(), false)?;
    let _server = smol::spawn(transport::serve(owner.clone(), listener, streams));
    let workers = Host::new("/workers");
    let registry = registry::start(&workers)?;
    let worker = participant(&workers, "reviewer")?;
    let link_a = transport::connect(admin.host.clone(), &endpoint, "/server").await?;
    let link_b = transport::connect(workers.clone(), &endpoint, "/project").await?;
    let authority = owner.record("/owner/_auth")?.actor;
    let fs = owner
        .authorization
        .resource(&owner.record("/owner/filesystem")?.actor);
    let host_ops = admin.host.authorization.policy.lock().unwrap().resources
        [&admin.host.authorization.host_resource]
        .clone();
    permit(
        admin,
        &assistant.actor.id,
        &host_ops,
        "peer-access",
        &["peer.send"],
    )
    .await?;
    permit(
        &operator,
        &assistant.actor.id,
        &owner.authorization.resource(&authority),
        "delegation-api",
        &[
            "auth.delegable-grants",
            "auth.delegate",
            "auth.revoke-delegation",
        ],
    )
    .await?;
    permit(
        &worker,
        &authority.id,
        &workers.authorization.resource(&registry.actor),
        "lookup",
        &["registry.describe"],
    )
    .await?;
    permit(
        &worker,
        &authority.id,
        &workers.authorization.resource(&worker.actor),
        "verify",
        &["describe"],
    )
    .await?;
    let files = role(
        &operator,
        "project-files",
        json!([
            {"resourceType":fs.resource_type,"action":"list"},
            {"resourceType":fs.resource_type,"action":"open"}
        ]),
    )
    .await?;
    let parent = auth(
        &operator,
        "roles.assign",
        json!({"subject":assistant.actor.id,"role":files,"expectedRevision":1,"scope":scope(&fs),"delegable":true}),
    )
    .await?;
    let list = || worker.call("/project/filesystem", "list", json!({}), None);
    denied(list().await)?;
    let mut recipient = worker.actor.clone();
    recipient.address = "/different-alias/reviewer".into();
    let delegate = |revoke: bool| {
        admin.call(
            &assistant.actor,
            "delegate-files",
            json!({"to":recipient,"revoke":revoke}),
            None,
        )
    };
    delegate(true).await?;
    denied(list().await)?;
    let child = delegate(false).await?.message.payload;
    if child["parent"] != parent["id"]
        || list().await?.message.payload["entries"] != json!(["review.txt"])
    {
        return Err("delegated project lookup failed".into());
    }
    denied(
        worker
            .call(
                "/project/filesystem",
                "open",
                json!({"entry":"review.txt"}),
                None,
            )
            .await,
    )?;
    transport::shutdown(&admin.host, link_a).await?;
    // Force renewal without the assistant. The worker keeps its own identity.
    transport::shutdown(&workers, link_b).await?;
    let link_b = transport::connect(workers.clone(), &endpoint, "/project").await?;
    list().await?;
    auth(&operator, "roles.revoke", json!({"binding":parent["id"]})).await?;
    denied(list().await)?;
    transport::shutdown(&workers, link_b).await
}
