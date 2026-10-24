//! Message-driven acceptance scenario; send never waits for these later assertions.
use crate::{
    registry,
    runtime::{Context, Result},
    workers,
};
use serde_json::{Value, json};
fn ensure(condition: bool, message: &str) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}
async fn state(driver: &Context, address: &str) -> Result<Value> {
    Ok(driver
        .call(address, "get-state", json!({}), None)
        .await?
        .message
        .payload["state"]
        .clone())
}
async fn list(driver: &Context, host: &str) -> Result<Vec<Value>> {
    Ok(driver
        .call(
            &format!("{host}/_registry"),
            "registry.list",
            json!({}),
            None,
        )
        .await?
        .message
        .payload["actors"]
        .as_array()
        .ok_or("invalid registry list")?
        .clone())
}
async fn count(driver: &Context, address: &str, tag: &str, expected: u64) -> Result<()> {
    let observed = state(driver, address).await?;
    ensure(
        observed["counts"][tag].as_u64().unwrap_or(0) == expected,
        &format!("unexpected {tag} count at {address}: {observed}"),
    )
}
pub async fn run(driver: &Context, alias: &str) -> Result<Value> {
    let host = &driver.host;
    let peer = host.peer(alias)?;
    ensure(
        peer.namespace == host.namespace,
        "collision scenario requires identical native host names",
    )?;
    ensure(
        alias != host.namespace && peer.remote_alias != peer.namespace,
        "aliases did not avoid host-name collision",
    )?;
    ensure(
        host.register(&host.address("invalid"), false, Value::Null, json!({}))
            .is_err(),
        "registration accepted a missing description",
    )?;
    let local_before = list(driver, &host.namespace).await?;
    for invalid in [json!(null), json!("invalid"), json!({"address": 1})] {
        ensure(
            driver
                .call(
                    &format!("{alias}/_registry"),
                    "registry.describe",
                    invalid,
                    None,
                )
                .await
                .is_err(),
            "malformed registry lookup was accepted",
        )?;
    }
    // Malformed address-bearing requests must not interrupt the shared link.
    let remote_before = list(driver, alias).await?;
    ensure(
        local_before.iter().all(|r| {
            r["address"]
                .as_str()
                .unwrap()
                .starts_with(&format!("{}/", host.namespace))
        }),
        "local registry leaked remote actors",
    )?;
    ensure(
        remote_before.iter().all(|r| {
            r["address"]
                .as_str()
                .unwrap()
                .starts_with(&format!("{alias}/"))
        }),
        "remote registry did not return requester-relative aliases",
    )?;
    let a = format!("{alias}/jobs/a");
    let b = format!("{alias}/jobs/b");
    let c = format!("{alias}/jobs/nested/c");
    let registered = remote_before
        .iter()
        .find(|r| r["address"] == a)
        .ok_or("worker missing from remote registry")?;
    let health = driver
        .call(
            registered["address"].as_str().unwrap(),
            "health",
            json!({}),
            None,
        )
        .await?;
    ensure(
        health.from.id == registered["id"].as_str().unwrap(),
        "registry alias changed actor identity",
    )?;
    let local_a = local_before
        .iter()
        .find(|r| r["address"] == host.address("jobs/a"))
        .ok_or("local worker missing")?;
    ensure(
        local_a["id"] != registered["id"],
        "colliding host namespaces conflated actor identity",
    )?;
    let opaque = json!({"address":format!("{}/jobs/a",host.namespace),"name":format!("{}/_streams/1",host.namespace)});
    driver.send(&a, "record", json!({"tag":"exact","opaque":opaque}), None)?;
    count(driver, &a, "exact", 1).await?;
    count(driver, &b, "exact", 0).await?;
    ensure(
        state(driver, &a).await?["lastPayload"]["opaque"] == opaque,
        "arbitrary actor payload was rewritten",
    )?;
    driver.send(
        &format!("{alias}/jobs/*"),
        "record",
        json!({"tag":"one"}),
        None,
    )?;
    count(driver, &a, "one", 1).await?;
    count(driver, &b, "one", 1).await?;
    count(driver, &c, "one", 0).await?;
    driver.send(
        &format!("{alias}/jobs/**"),
        "record",
        json!({"tag":"recursive"}),
        None,
    )?;
    for address in [&a, &b, &c] {
        count(driver, address, "recursive", 1).await?;
    }
    driver.send(
        &format!("{alias}/**"),
        "record",
        json!({"tag":"whole-host"}),
        None,
    )?;
    for address in [&a, &b, &c] {
        count(driver, address, "whole-host", 1).await?;
    }
    for name in ["jobs/a", "jobs/b", "jobs/nested/c"] {
        count(driver, &host.address(name), "whole-host", 0).await?;
    }
    driver.send(
        &format!("{}/jobs/*", host.namespace),
        "record",
        json!({"tag":"local"}),
        None,
    )?;
    count(driver, &host.address("jobs/a"), "local", 1).await?;
    count(driver, &host.address("jobs/b"), "local", 1).await?;
    count(driver, &host.address("jobs/nested/c"), "local", 0).await?;
    for address in [&a, &b, &c] {
        count(driver, address, "local", 0).await?;
    }
    for invalid in ["/*", "/**", "/*/jobs/**", "jobs/*", "/source"] {
        ensure(
            driver
                .send(invalid, "record", json!({"tag":"invalid"}), None)
                .is_err(),
            "invalid host pattern was accepted",
        )?;
    }
    ensure(
        driver
            .request(&format!("{alias}/jobs/*"), "health", json!({}), None)
            .await
            .is_err(),
        "request helper accepted a wildcard",
    )?;
    let mut description = registry::lookup(driver, &a).await?;
    ensure(
        description["messages"].get("describe").is_none(),
        "describe remains an actor inbox obligation",
    )?;
    description["description"] = json!(format!(
        "Updated worker; opaque literal {}/jobs/a",
        host.namespace
    ));
    driver
        .call(
            &a,
            "set-description",
            json!({"description":description}),
            None,
        )
        .await?;
    ensure(
        registry::lookup(driver, &a).await? == description,
        "runtime update missing from host-owned registry",
    )?;
    let invalid = driver
        .request(&a, "set-description", json!({"description":null}), None)
        .await?;
    ensure(
        invalid.message.kind == "error" && registry::lookup(driver, &a).await? == description,
        "invalid update replaced current host record",
    )?;
    driver.call(&a, "hold", json!({}), None).await?;
    driver.send(&a, "record", json!({"tag":"queued-while-busy"}), None)?;
    // Lookup must complete before release. No target inbox service is available.
    ensure(
        registry::lookup(driver, &a).await? == description,
        "busy target blocked description lookup",
    )?;
    driver
        .call(
            &format!("{alias}/_workers"),
            "workers.release",
            json!({"name":"jobs/a"}),
            None,
        )
        .await?;
    count(driver, &a, "queued-while-busy", 1).await?;
    driver
        .call(
            &format!("{alias}/_workers"),
            "workers.remove",
            json!({"name":"jobs/b"}),
            None,
        )
        .await?;
    driver
        .call(
            &format!("{alias}/_workers"),
            "workers.spawn",
            json!({"name":"jobs/d"}),
            None,
        )
        .await?;
    let after = list(driver, alias).await?;
    ensure(
        !after.iter().any(|r| r["address"] == b)
            && after
                .iter()
                .any(|r| r["address"] == format!("{alias}/jobs/d")),
        "host registration/removal did not refresh registry",
    )?;
    ensure(
        registry::lookup(driver, &b).await.is_err(),
        "removed actor still discoverable",
    )?;
    driver.send(
        &format!("{alias}/jobs/*"),
        "record",
        json!({"tag":"later"}),
        None,
    )?;
    count(driver, &a, "later", 1).await?;
    count(driver, &format!("{alias}/jobs/d"), "later", 1).await?;
    count(driver, &c, "later", 0).await?;
    ensure(
        driver.call(&b, "get-state", json!({}), None).await.is_err(),
        "removed actor still routable",
    )?;
    for address in [&a, &c] {
        count(driver, address, "invalid", 0).await?;
    }
    let expected = workers::description();
    ensure(
        expected["actorType"] == description["actorType"],
        "actor type changed unexpectedly",
    )?;
    Ok(
        json!({"nativeHost":host.namespace,"remoteNativeHost":peer.namespace,"alias":alias,"reverseAlias":peer.remote_alias,"localBefore":local_before,"remoteBefore":remote_before,"remoteAfter":after,"updatedDescription":description,"busyLookupCompleted":true,"opaquePayloadPreserved":true,"wildcardsVerified":true,"requiredDescriptionVerified":true}),
    )
}
