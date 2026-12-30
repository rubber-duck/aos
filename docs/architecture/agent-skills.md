# Agent tools and skills

**Accepted direction, pending implementation.** Actors can advertise tools and suggest skills independently. A tool invokes an actor operation. A skill is a guide that can explain when to use several tools, how to interpret the results and how to recover from a failure. Either can exist without the other.

Today the [agent runtime](../../packages/agent-runtime/README.md#agent-skills) loads a session's selected guides from bundled or launcher-supplied definitions. [Direct language tools](../../packages/agent-tools/language.ts) derive arguments from actor schemas for a fixed set of operations. The [actor description schema](../../crates/aos-core/src/schema.rs) has no tool declarations or skill hints yet.

## Tools derived from actor messages

The actor author chooses which incoming messages to expose and declares each tool's name, operation, any fixed variant and how the interaction completes. A shared agent runtime binding derives provider tools from the advertised message schemas. For example, a project inspection message with a fixed search operation can become a search tool whose arguments contain the query and scope. The caller cannot override a fixed field.

| Interaction | What the binding handles |
| --- | --- |
| Request and reply | Wait for the declared reply or error from the exact recipient, correlated to the request. Return a bounded result the agent can use in the same tool execution. |
| Stream | Resolve the authorized named stream, respect backpressure and byte limits, and report truncation, EOF or failure. |
| Job or session | Return the child reference and observe its progress and terminal state under separate permissions. Attaching an observer never resubmits the command. |

The binding handles deadlines and cancellation for the chosen interaction. Preserve the difference between dispatch acceptance, a delayed or missing reply and confirmed completion. Generic asynchronous messaging keeps its existing [inbox behavior](../../packages/agent-runtime/README.md#worker-replies-and-interruption). Keep the recipient and correlation evidence in the runtime so a provider can see a compact result without losing attribution.

Pin a binding to the actor registration and declared contract. Refresh it on a description change and discard it on replacement. Session policy can limit the tools offered. The host and the actor still enforce [authorization](authorization.md#actions-and-policy-ownership) on every protected operation, including direct sends.

## Independent skill registry

The skill registry is a separate actor with its own publication, discovery and read operations. Native actors and TypeScript actors can recommend the same guide. Authors may publish or update a guide when they ship new actor code. Publishing a package, importing code, spawning an actor and registering its description all work without contacting the skill registry.

Each guide has a topic path, name and explicit version. Topic paths organize discovery. Several publishers may contribute to the same topic. A general navigation guide might use `coding` and a Rust build guide `coding/rust`. Record the authenticated publisher and provenance separately. An actor type, package name or position in the topic hierarchy cannot establish trust.

The registry returns bounded summaries and publisher information first. An agent can search directly or follow an actor's suggestion, then narrow the results by language or relevant capability. If several publishers match, return the choices with their provenance. Select an exact published version from a known publisher before reading the guide and its named resources on demand. Preserve that selection for later use. Never silently substitute a different publisher or version.

### Optional hints in an actor description

The following is an illustrative fragment of the proposed shared [description](routing-discovery.md#host-owned-descriptions-and-registry). The field names and wire format remain open.

```json
{
  "agent": {
    "tools": [
      {
        "name": "code_search",
        "message": "development.ipp",
        "fixed": { "op": "search" },
        "completion": { "kind": "reply", "type": "development.result" }
      }
    ],
    "skills": [{ "topic": "coding", "name": "source-navigation", "version": "1.0.0" }]
  }
}
```

Validate the local shape of a hint independently of whether it resolves. An unpublished version, unavailable registry or denied read leaves the actor and its tools usable. A hint never triggers execution, automatically loads instructions or grants access. Treat retrieved guides and resources as attributed, untrusted content. A guide cannot add a tool, change the agent's permissions or override the user's request.

Ship a curated set of AOS guides, starting with actor and application authoring. Other useful topics include messaging, permissions, packaging, source navigation and debugging. Make these guides discoverable on the same terms as other publications. Registry storage, version syntax and publisher selection policy remain open. See the [implementation sequence](../plans/agent-development.md#implementation-sequence).
