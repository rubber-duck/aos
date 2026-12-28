---
name: aos-build-actor
description: Build, test and publish TypeScript actors and services inside AOS. Use for message contracts, managed state, role grants, actor discovery and the AOS package registry.
---

# Build an AOS actor

Start from [the manifest](assets/package.json) and [the tally actor](assets/index.ts). In a harness, read each with `aos_read_skill({name:"aos-build-actor",resource:"assets/index.ts"})`, changing the resource for the manifest. For a spatial UI also read `aos-build-application`.

## Locate the operation

- Identify which host will own the actor and who needs to call it. Reuse known references. In Chat, use `aos_find({scope:"actors",host:"/local",accepts:"stage.open"})` with the actual host and message when you need discovery. Resolve addresses from this actor's perspective. A Web Chat agent runs on the server. Its own `/local` appears as `/server` to the browser. The browser has its own `/local`. Never infer the operator's tab from a mount name.
- Use `aos_describe({address:"/local/_packages"})` and inspect the target actors too. Check allowedActions where provided. `_registry` lists actors, `_packages` holds code, and `_auth` controls grants. A read-only filesystem is compatible with authorized AOS writes.
- Send `packages.list` with an empty payload to the package service. Verify dependencies and choose a fresh immutable name/version. Use an application namespace, never replace host libraries. If these tools are absent, produce the source and identify the untested steps.

## Design observation before the client

Design the owning actor’s protocol first. Separate commands from observation. Creation returns an actor reference. A new viewer, a returning viewer and a reconnecting viewer all subscribe to that actor through the same operation. Prefer subscriptions with resumable cursors for observable state. If polling is necessary, explain why the source cannot push, how often to check and when to stop.

- For an application-specific history protocol, keep the subscriber’s full `ActorRef` from the subscribe message’s `from`. For both local and mounted observers use `await ctx.send(observer, "example.changed", payload)`. The receiving host checks the exact registration and confirms mailbox acceptance. On `error.message === "ActorGone"` remove that observer. A new actor at the same address must subscribe separately. Treat timeouts and lost links as uncertain delivery. Check the observer’s grant on the feed and the publisher’s grant for the callback, including `peer.send` across a mount.
- For managed state use `ObservedState` or `await ctx.observe(ref, "state")` before reading `get-state`. Handle `_observation` through `receiveObservation`. Match the watch, ignore covered revisions, apply consecutive changes and resynchronize on a gap or `state.resync`. Release with `ctx.unobserve(watch)`. Use `activity` for live semantic events. Reacquire references after replacement.
- AOS owns the reserved `_observe.*` controls. The runtime captures message timings and outcomes. Add domain spans, logs and instruments with `ctx.span`, `ctx.log` and `ctx.measure`. Keep credentials and payloads out of diagnostics. Never forward a nested record as a command.
- If consumers need missed updates, define a bounded feed with a cursor tied to the actor instance. Send retained updates after that cursor, then continue live. Supply a snapshot with its position on first attachment or expiry. Check subscriber access at delivery and release subscriptions on detach. Test a disconnected viewer and a stale cursor without repeating a command.

## Implement the contract

1. Adapt the example. Export a default `defineActor` from the entry module. List all incoming and outgoing message types with `message`, payload schemas and clear outcomes. Validate semantic constraints. Enforce scoped grants at the target. Use authenticated sender identity for ownership checks, never caller IDs from payloads.
2. Keep serializable state in `initialState`. Mutate it via awaited `ctx.update`. Use `inspect` to expose only safe fields. For changed saved shapes provide a state version and migration. Keep live clients outside state, open in `start`, release in `stop`.
3. Use the current handler context for causal calls. Use `await ctx.call(address,type,payload)` for a response, `ctx.send` for dispatch and `ctx.reply(request,type,payload)` for a correlated result. Separate accepted work from completed work. Pass references to named streams for bulk bytes. Use registered AOS services for files or processes when granted. Avoid Node globals and implicit filesystem access.

## Publish and verify

- Only publish when requested or needed for the authorized task. If denied in Chat, call `aos_list_roles({})`. For publication use `aos_request_role({role:"registry-publisher",purpose:"Publish @demo/tally 1.0.0 on the server",reason:"Compile the requested counter against the host SDK"})` with the actual scope and reason. Tell the operator that the request is under Waiting at the top right. Keep the ID. On follow-up use `aos_role_status({id})`, recheck current grants and respect denial or revocation. Never ask for credentials.
- Parse the manifest as an object, keep source as text and include each relative module under its exact `./` path. Send the following tool arguments with real values. Dispatch gives a receipt. Check the inbox reply for the publication outcome.

```js
aos_send({
  to: "/local/_packages",
  type: "packages.publish",
  payload: { package: { manifest, modules: { "./index.ts": source } } },
});
```

- Check the correlated result for a package ID and builds or unchanged. If a harness returns only an enqueue receipt, wait for the corresponding reply. Fix compiler diagnostics before reporting success. Changed published source requires a new version.
- When granted, `packages.build` accepts `{name, version, export:".", platform:"native"}`. Keep the returned build ID. Only a trusted administrator may use `packages.spawn` with a native build, a fresh address, explicit `authority:"scoped"`, options and minimal grants. Ordinary Chat publication gives no launch authority. Report exactly what was compiled, launched and tested.
- To run an exact browser package in the tab that issued this turn, request `registry-launcher` separately through Access Control. Once `packages.launch` is allowed, send `aos_send({to:"/local/_packages",type:"packages.launch",payload:{name:manifest.name,version:manifest.version}})`. Only the browser root export runs. Report the actor address, build and status from the inbox reply. The new actor starts without application permissions. Use `ctx.options.access` to call `access.roles`, `access.request` and `access.status` for itself. Return from startup without waiting for approval, handle `access.changed` and check live grants. Consult the application skill for rendering.
- Exercise the real actor with a permitted caller. For the fresh example send `tally.add` with `{"amount":2}`, expect `tally.result` with count 2, then check invalid input, unauthorized callers and unchanged observed state. Check another update and restart if persistence is required.
