use super::*;
use crate::{
    authorization_scenario::{assign, role, scope},
    registry, runtime,
};

const ADDRESS: &str = "/lab/databases/notes";

async fn call(caller: &Context, kind: &str, params: Value) -> Result<Value> {
    let reply = caller
        .call(ADDRESS, kind, json!({"params":params}), None)
        .await?;
    assert_eq!(reply.message.kind, "sql.result");
    Ok(reply.message.payload)
}

#[test]
fn configured_statements_are_scoped_and_persist_across_reopen() -> Result<()> {
    smol::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let config = state.path().join("notes.json");
        fs::write(
            &config,
            json!({
                "name":"notes",
                "init":"CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, label TEXT)",
                "statements":{
                    "add":{"sql":"INSERT INTO notes VALUES (?1, ?2)", "params":2},
                    "get":{"sql":"SELECT label FROM notes WHERE id = ?1", "params":1},
                    "large":{"sql":"SELECT printf('%070000d',1)"}
                }
            })
            .to_string(),
        )
        .unwrap();

        let host = Host::new("/lab");
        registry::start(&host)?;
        let (db, _) = start_configured(&host, state.path(), root.path(), &config).await?;
        assert_eq!(db.actor.address, ADDRESS);
        let desc = schema::description("caller", "SQL test caller", BTreeMap::new());
        let (admin, inbox) = host.register("/lab/admin", false, desc.clone(), json!({}))?;
        runtime::start_standard(admin.clone(), inbox);
        let health = admin.call(ADDRESS, "health", json!({}), None).await?;
        assert_eq!(health.message.payload["status"], "ok");
        let (reader, inbox) =
            host.register_with_authority("/lab/reader", false, desc.clone(), json!({}), false)?;
        runtime::start_standard(reader.clone(), inbox);
        let resource = host.authorization.resource(&db.actor);
        let read = role(
            &admin,
            "reader",
            json!([{"resourceType":resource.resource_type,"action":"sql.get"}]),
        )
        .await?;
        assign(&admin, &reader.actor.id, &read, scope(&resource)).await?;
        let label = "O'Brien'); DROP TABLE notes; --";
        let insert = json!([1, label]);
        assert!(
            call(&reader, "sql.add", insert.clone())
                .await
                .unwrap_err()
                .contains("PermissionDenied")
        );
        assert_eq!(
            call(&admin, "sql.add", insert.clone()).await?,
            json!({"changes":1})
        );
        assert!(
            call(&admin, "sql.add", insert)
                .await
                .unwrap_err()
                .contains("database operation failed")
        );
        assert!(call(&admin, "sql.add", json!([2])).await.is_err());
        assert!(
            admin
                .call(
                    ADDRESS,
                    "sql.get",
                    json!({"params":[1],"sql":"DELETE FROM notes"}),
                    None
                )
                .await
                .is_err()
        );
        assert!(
            call(&admin, "sql.large", json!([]))
                .await
                .unwrap_err()
                .contains("control message limit")
        );
        let saved = json!({"columns":["label"],"rows":[[label]]});
        assert_eq!(call(&reader, "sql.get", json!([1])).await?, saved);
        assert_eq!(
            call(&reader, "sql.get", json!([2])).await?["rows"],
            json!([])
        );
        assert!(!db.description()?.to_string().contains("SELECT"));
        assert!(!db.state_view().to_string().contains(label));

        host.remove(&db.actor)?;
        let restarted = Host::new("/lab");
        registry::start(&restarted)?;
        start_configured(&restarted, state.path(), root.path(), &config).await?;
        let (caller, inbox) = restarted.register("/lab/owner", false, desc, json!({}))?;
        runtime::start_standard(caller.clone(), inbox);
        assert_eq!(call(&caller, "sql.get", json!([1])).await?, saved);
        Ok(())
    })
}

#[test]
fn rejects_exported_state_unsafe_names_and_invalid_sql_before_registration() {
    smol::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let host = Host::new("/lab");
        let config = state.path().join("config.json");
        for (dir, name, sql) in [
            (root.path(), "notes", "SELECT 1"),
            (state.path(), "../notes", "SELECT 1"),
            (state.path(), "notes", "SELECT * FROM missing"),
        ] {
            fs::write(
                &config,
                json!({"name":name,"statements":{"get":{"sql":sql}}}).to_string(),
            )
            .unwrap();
            assert!(
                start_configured(&host, dir, root.path(), &config)
                    .await
                    .is_err()
            );
            assert!(host.record(ADDRESS).is_err());
        }
        assert!(!root.path().join("turso").exists());
    })
}
