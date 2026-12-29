import {
  Work,
  type WorkOptions,
  type WorkStore,
  workInitial,
  workRetain,
  workView,
} from "./work";

export {
  Work,
  type WorkOptions,
  type WorkRecord,
  type WorkStatus,
  workInstructions,
  workProgressTool,
} from "./work";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export {
  Audio,
  type AudioFormat,
  type DataContract,
  type MediaContract,
  opusContract,
  type StreamContract,
  type StreamRef,
  Streams,
} from "./media";
export type ObjectValue = { [key: string]: Json };
/** One registration, including on a mounted host. Addresses alone follow name reuse. */
export type ActorRef = { id: string; address: string };
export type ActorReply = { from: ActorRef; type: string; payload: ObjectValue };
export type Signal = "state" | "activity" | "metrics" | "traces" | "logs";
export type Watch = {
  source: ActorRef;
  watch: string;
  request: string;
  signal: Signal;
  sequence: number;
  cursor: number;
  metrics?: ObjectValue;
};
export type Observation = Message & {
  message: {
    type: "_observation";
    payload: Omit<Watch, "cursor" | "metrics"> & {
      provenance: "host" | "actor";
      record: ObjectValue;
    };
  };
};
export interface Message {
  trace?: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    flags: number;
  };
  id: string;
  to: string;
  to_id?: string;
  from: ActorRef;
  message: { type: string; payload: ObjectValue };
  correlation: string;
  reply_to?: string | null;
  causation: string | null;
}
export interface Description {
  actorType: string;
  description: string;
  messages: Record<
    string,
    {
      directions: ("incoming" | "outgoing")[];
      schema: ObjectValue | boolean;
      description?: string;
    }
  >;
}
export interface Actor<S extends ObjectValue = ObjectValue> {
  description: Description;
  initialState: S;
  stateVersion?: number;
  /** Opt into the shared work view and persisted, bounded task history. */
  work?: WorkOptions;
  inspect?(state: S): ObjectValue;
  migrate?(state: ObjectValue, fromVersion: number): S;
  start?(ctx: Context<S>): Promise<void>;
  receive(message: Message, ctx: Context<S>): Promise<void>;
  /** One message for each accepted `ctx.dispatch`: the direct reply, or a notice
   * from the host that no reply will come. */
  receiveReply?(message: Message): void;
  receiveObservation?(message: Observation, ctx: Context<S>): Promise<void>;
  stop?(ctx: Context<S>): Promise<void>;
}
declare const __aosHost: {
  op(op: string, args: ObjectValue, cause?: string): Promise<Json>;
};
export function defineActor<S extends ObjectValue>(actor: Actor<S>): Actor<S> {
  if (!actor.work) return actor;
  for (const name of [
    "work.list",
    "work.list.result",
    "work.get",
    "work.get.result",
  ])
    if (actor.description.messages[name])
      throw new Error(`Reserved work message: ${name}`);
  return {
    ...actor,
    description: {
      ...actor.description,
      messages: {
        ...actor.description.messages,
        "work.list": message(
          ["incoming"],
          "List retained work, newest first; offsets are not a frozen snapshot",
          {
            type: "object",
            properties: {
              offset: { type: "integer", minimum: 0 },
              limit: { type: "integer", minimum: 1, maximum: 8 },
            },
            additionalProperties: false,
          },
        ),
        "work.list.result": message(
          ["outgoing"],
          "Work IDs/objectives/status and explicit retention information",
        ),
        "work.get": message(
          ["incoming"],
          "Read a retained work summary and outcome",
          {
            type: "object",
            properties: {
              id: { type: "string", minLength: 1, maxLength: 256 },
            },
            required: ["id"],
            additionalProperties: false,
          },
        ),
        "work.get.result": message(
          ["outgoing"],
          "Persisted compact work record, not a transcript or a resumed session",
        ),
      },
    },
    async receive(request, ctx) {
      if (request.message.type === "work.list") {
        await ctx.reply(
          request,
          "work.list.result",
          ctx.work.list(
            Number(request.message.payload.offset ?? 0),
            Number(request.message.payload.limit ?? 8),
          ),
        );
      } else if (request.message.type === "work.get") {
        await ctx.reply(
          request,
          "work.get.result",
          ctx.work.get(request.message.payload.id as string),
        );
      } else await actor.receive(request, ctx);
    },
    async stop(ctx) {
      try {
        await actor.stop?.(ctx);
      } finally {
        await ctx.work.interrupt(
          "Actor stopped; unfinished work was not completed or resumed.",
        );
      }
    },
  };
}
export function message(
  directions: ("incoming" | "outgoing")[],
  description: string,
  schema: ObjectValue = { type: "object" },
) {
  return { directions, description, schema };
}
/** Host-owned resource identity. Possession of a reference grants no access. */
export interface ResourceRef {
  id: string;
  owner: string;
  key: string;
  resourceType: string;
  typeVersion: string;
  parent: string | null;
}
export interface ResourceTypeRef {
  id: string;
  owner: string;
  name: string;
  version: string;
  actions: string[];
}
export interface Permission {
  resourceType: string;
  action: string;
}
export type ResourceScope =
  | { kind: "all" }
  | { kind: "resource"; id: string; descendants?: boolean };
export interface RoleDefinition {
  id: string;
  owner: string;
  name: string;
  activeRevision: number | null;
  invalidatedRevisions: number[];
  revisions: Record<string, Permission[]>;
}
export type LaunchGrant = {
  role: string;
  expectedRevision: number;
  scope: ResourceScope;
};
export type EffectiveRoleBinding = RoleBinding & { effectiveActions: string[] };
export type InvalidationPreview = {
  role: string;
  revision: number;
  policyVersion: number;
  clearsDefault: boolean;
  total: number;
  affected: {
    id: string;
    subject: string;
    roleRevision: number;
    parent: string | null;
    retired: boolean;
    externallyManaged: boolean;
    scope: ResourceScope;
  }[];
};
export interface RoleBinding {
  id: string;
  subject: string;
  role: string;
  roleRevision: number;
  externallyManaged?: boolean;
  scope: ResourceScope;
  delegable?: boolean;
  delegation?: {
    parent: string;
    issuedBy: string;
    recipient: ActorRef;
    resourceType: string;
    actions: string[];
  };
  retired?: boolean;
}
export type GrantRef = { issuer: ActorRef; id: string };
export type DelegableGrant = GrantRef & {
  role: string;
  roleRevision: number;
  scope: ResourceScope;
  resource: ResourceRef;
  actions: string[];
  constraints: { parent: string | null };
};
export interface AuthDecision {
  status: "allowed" | "denied" | "unavailable";
  reason: string;
  policyVersion: number;
}
export class PermissionDenied extends Error {
  constructor(readonly decision: AuthDecision) {
    super(decision.reason);
    this.name = "PermissionDenied";
  }
}
export class AuthorizationUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorizationUnavailable";
  }
}
type AuthOperation = (operation: string, args: ObjectValue) => Promise<Json>;
export class SubjectAuth {
  constructor(
    private readonly invoke: AuthOperation,
    private readonly subject: "self" | "caller",
  ) {}
  async check(action: string, resource: ResourceRef): Promise<AuthDecision> {
    return (await this.invoke("check", {
      as: this.subject,
      action,
      resource: resource.id,
    })) as unknown as AuthDecision;
  }
  async can(action: string, resource: ResourceRef): Promise<boolean> {
    const decision = await this.check(action, resource);
    if (decision.status === "unavailable")
      throw new AuthorizationUnavailable(decision.reason);
    return decision.status === "allowed";
  }
  async require(action: string, resource: ResourceRef): Promise<void> {
    const decision = await this.check(action, resource);
    if (decision.status === "unavailable")
      throw new AuthorizationUnavailable(decision.reason);
    if (decision.status !== "allowed") throw new PermissionDenied(decision);
  }
  async roles(resource: ResourceRef): Promise<EffectiveRoleBinding[]> {
    return (await this.invoke("roles", {
      as: this.subject,
      resource: resource.id,
    })) as unknown as EffectiveRoleBinding[];
  }
}
type AuthRequest = (
  to: string | ActorRef,
  type: string,
  payload: ObjectValue,
) => Promise<ActorReply>;

async function queryAuth(
  request: AuthRequest,
  to: string | ActorRef,
  operation: string,
  args: ObjectValue,
) {
  const reply = await request(to, "auth." + operation, args);
  if (reply.type !== "auth.result")
    throw new Error(
      String(reply.payload.message ?? "Unexpected authorization reply"),
    );
  return reply;
}

export class SelfAuth extends SubjectAuth {
  constructor(
    invoke: AuthOperation,
    private readonly request: AuthRequest,
    private readonly hosts?: () => Promise<string[]>,
  ) {
    super(invoke, "self");
  }
  /** Current candidates only. Choose a single parent when delegating. */
  async delegableGrants(
    target: string | { issuer: ActorRef; resource: ResourceRef },
    options: { actions?: string[] } = {},
  ): Promise<DelegableGrant[]> {
    let issuer: string | ActorRef;
    if (typeof target === "string") {
      if (!target.startsWith("/"))
        throw new Error("Expected an absolute actor address");
      const mount = "/" + target.split("/")[1];
      const hosts = await this.hosts?.();
      issuer = (hosts && !hosts.includes(mount) ? hosts[0] : mount) + "/_auth";
    } else issuer = target.issuer;
    const { from, payload } = await queryAuth(
      this.request,
      issuer,
      "delegable-grants",
      {
        ...(typeof target === "string"
          ? { address: target }
          : { resource: target.resource.id }),
        ...(options.actions ? { actions: options.actions } : {}),
      },
    );
    return (payload.grants as unknown as Omit<DelegableGrant, "issuer">[]).map(
      (g) => ({ ...g, issuer: from }),
    );
  }
}
export class Auth {
  readonly self: SelfAuth;
  readonly caller: SubjectAuth;
  readonly resources;
  readonly admin;
  constructor(
    private readonly invoke: AuthOperation,
    private readonly request: AuthRequest = async () => {
      throw new Error("Authorization messaging unavailable");
    },
    hosts?: () => Promise<string[]>,
  ) {
    this.self = new SelfAuth(invoke, request, hosts);
    this.caller = new SubjectAuth(invoke, "caller");
    this.resources = {
      defineType: async (definition: {
        name: string;
        version: string;
        actions: string[];
      }): Promise<ResourceTypeRef> =>
        (await invoke(
          "types.define",
          definition,
        )) as unknown as ResourceTypeRef,
      register: async (definition: {
        type: ResourceTypeRef;
        key: string;
        parent?: string;
      }): Promise<ResourceRef> =>
        (await invoke(
          "resources.register",
          definition as unknown as ObjectValue,
        )) as unknown as ResourceRef,
      update: async (change: {
        resource: string;
        version: string;
        expectedVersion: string;
      }): Promise<ResourceRef> =>
        (await invoke("resources.update", change)) as unknown as ResourceRef,
    };
    this.admin = {
      publishRole: async (definition: {
        name: string;
        permissions: Permission[];
        expectedRevision: number;
      }): Promise<RoleDefinition> =>
        (await invoke(
          "roles.publish",
          definition as unknown as ObjectValue,
        )) as unknown as RoleDefinition,
      activateRole: async (change: {
        role: string;
        revision: number;
        expectedActiveRevision: number | null;
      }): Promise<RoleDefinition> =>
        (await invoke("roles.activate", change)) as unknown as RoleDefinition,
      migrate: async (change: {
        binding: string;
        revision: number;
        expectedRevision: number;
      }): Promise<RoleBinding> =>
        (await invoke("roles.migrate", change)) as unknown as RoleBinding,
      previewInvalidation: async ({
        role,
        revision,
      }: {
        role: string;
        revision: number;
      }): Promise<InvalidationPreview> => {
        type Page = InvalidationPreview & { nextOffset: number | null };
        const read = async (args: ObjectValue) =>
          (await invoke("roles.preview-invalidation", args)) as unknown as Page;
        let { nextOffset, ...preview } = await read({ role, revision });
        while (nextOffset !== null) {
          if (!nextOffset || nextOffset !== preview.affected.length)
            throw Error("Invalid preview page");
          const page = await read({
            role,
            revision,
            offset: nextOffset,
            expectedPolicyVersion: preview.policyVersion,
          });
          preview.affected.push(...page.affected);
          nextOffset = page.nextOffset;
        }
        if (preview.affected.length !== preview.total)
          throw Error("Incomplete invalidation preview");
        return preview;
      },
      invalidateRevision: async ({
        role,
        revision,
        policyVersion,
      }: InvalidationPreview): Promise<void> => {
        await invoke("roles.invalidate", {
          role,
          revision,
          expectedPolicyVersion: policyVersion,
        });
      },
      assign: async (
        binding: {
          subject: string;
          role: string;
          scope: ResourceScope;
          delegable?: boolean;
        } & (
          | { expectedRevision: number; useActiveRevision?: never }
          | { useActiveRevision: true; expectedRevision?: never }
        ),
      ): Promise<RoleBinding> =>
        (await invoke(
          "roles.assign",
          binding as unknown as ObjectValue,
        )) as unknown as RoleBinding,
      revoke: async (
        binding: string,
        mode: "future" | "queued" | "running" = "future",
        reason?: string,
      ): Promise<{
        mode: string;
        dropped: number;
        cancellationRequested: number;
      }> =>
        (await invoke("roles.revoke", {
          binding,
          mode,
          ...(reason ? { reason } : {}),
        })) as unknown as {
          mode: string;
          dropped: number;
          cancellationRequested: number;
        },
      catalog: async (
        options: { subject?: string } = {},
      ): Promise<ObjectValue> =>
        (await invoke("catalog", options)) as ObjectValue,
      tokens: async (
        options: { token?: string; offset?: number; limit?: number } = {},
      ): Promise<ObjectValue> =>
        (await invoke("tokens", options)) as ObjectValue,
    };
  }
  async delegate({
    from,
    to,
    actions,
    scope,
    delegable,
  }: {
    from: DelegableGrant;
    to: ActorRef;
    actions?: string[];
    scope?: ResourceScope;
    delegable?: boolean;
  }): Promise<GrantRef> {
    const reply = await queryAuth(this.request, from.issuer, "delegate", {
      binding: from.id,
      resource: from.resource.id,
      to,
      ...(actions ? { actions } : {}),
      ...(scope ? { scope } : {}),
      delegable: delegable ?? false,
    });
    return { issuer: reply.from, id: reply.payload.id as string };
  }
  /** Revoke a delegation this actor issued. Administration is separate. */
  async revoke(
    grant: GrantRef,
    mode: "future" | "queued" | "running" = "future",
  ): Promise<void> {
    await queryAuth(this.request, grant.issuer, "revoke-delegation", {
      binding: grant.id,
      mode,
    });
  }
  async deliveries(all = false): Promise<ObjectValue> {
    return (await this.invoke("deliveries", { all })) as ObjectValue;
  }
  async identity(): Promise<{
    self: { id: string; address: string };
    subject: string;
    resource: ResourceRef;
    hostResource: string;
  }> {
    return (await this.invoke("identity", {})) as unknown as {
      self: { id: string; address: string };
      subject: string;
      resource: ResourceRef;
      hostResource: string;
    };
  }
  /** Bind an incoming message to an additional host-enforced resource action. */
  async guard(
    message: string,
    action: string,
    resource: ResourceRef,
  ): Promise<void> {
    await this.invoke("guard", { message, action, resource: resource.id });
  }
}

let instanceGrantSerial = 0;
/** Trusted factories explicitly grant the opener use of one created actor.
 * Requires policy administration; grants no access to siblings or other services.
 */
export async function grantActorAccess(
  ctx: Context,
  target: string | ActorRef,
  subject: string,
): Promise<RoleBinding> {
  const described = await ctx.describe(
    typeof target === "string" ? target : target.address,
  );
  if (
    typeof target !== "string" &&
    (described.actor as ActorRef).id !== target.id
  )
    throw Error("ActorGone");
  const resource = (described.authorization as ObjectValue)
    .resource as unknown as ResourceRef;
  const description = described.description as unknown as Description;
  const actions = [
    "discover",
    "describe",
    ...Object.entries(description.messages)
      .filter(([, spec]) => spec.directions.includes("incoming"))
      .map(([kind]) => kind),
  ];
  const role = await ctx.auth.admin.publishRole({
    name: `instance-${++instanceGrantSerial}`,
    expectedRevision: 0,
    permissions: actions.map((action) => ({
      resourceType: resource.resourceType,
      action,
    })),
  });
  await ctx.auth.admin.activateRole({
    role: role.id,
    revision: 1,
    expectedActiveRevision: null,
  });
  return ctx.auth.admin.assign({
    subject,
    role: role.id,
    expectedRevision: 1,
    scope: { kind: "resource", id: resource.id, descendants: false },
  });
}

let spanSerial = 0;
export class Context<S extends ObjectValue = ObjectValue> {
  static readonly bridgeVersion = 2;
  readonly auth: Auth;
  readonly work: Work;
  readonly address: string;
  readonly options: ObjectValue;
  private managed: {
    state: S;
    work: WorkStore;
    version: number;
    serial: Promise<void>;
  };
  private cause?: string;
  private definition: Actor<S>;
  constructor(
    address: string,
    options: ObjectValue,
    definition: Actor<S>,
    managed?: Context<S>["managed"],
    cause?: string,
  ) {
    this.auth = new Auth(
      (operation, args) => this.op("auth", { operation, ...args }),
      (to, type, payload) => this.request(to, type, payload),
      () => this.hosts(),
    );
    this.address = address;
    this.options = options;
    this.definition = definition;
    this.cause = cause;
    this.managed = managed ?? {
      state: JSON.parse(JSON.stringify(definition.initialState)),
      work: workInitial(),
      version: 0,
      serial: Promise.resolve(),
    };
    this.work = new Work(
      () => {
        if (!this.definition.work)
          throw new Error("Actor has not enabled work tracking");
        return JSON.parse(JSON.stringify(this.managed.work));
      },
      (change) => {
        if (!this.definition.work)
          return Promise.reject(
            new Error("Actor has not enabled work tracking"),
          );
        return this.save((_, work) => change(work));
      },
      (phase, detail, data) => this.emit(phase, detail, data),
    );
  }
  forMessage(message: Message): Context<S> {
    return new Context(
      this.address,
      this.options,
      this.definition,
      this.managed,
      message.id,
    );
  }
  /** Cooperatively observe revocation of this accepted delivery. */
  readonly cancellation = {
    requested: async (): Promise<boolean> =>
      (await this.op("cancellation-status")) as boolean,
    wait: async (): Promise<void> => {
      await this.op("cancellation-wait");
    },
  };
  /** Retain responsibility for this delivery while background work continues. */
  async retain(): Promise<void> {
    await this.op("retain-cause");
  }
  async release(): Promise<void> {
    await this.op("release-cause");
  }
  private op(op: string, args: ObjectValue = {}): Promise<Json> {
    return __aosHost.op(op, args, this.cause);
  }
  get state(): S {
    return JSON.parse(JSON.stringify(this.managed.state));
  }
  async restore(): Promise<void> {
    const record = (await this.op("restore")) as ObjectValue;
    this.managed.version = record.version as number;
    const value = record.value as ObjectValue | null;
    if (value) {
      const version = this.definition.stateVersion ?? 1;
      if (value.schemaVersion !== version) {
        if (!this.definition.migrate)
          throw new Error("Stored state requires an explicit migration");
        this.managed.state = this.definition.migrate(
          value.state as ObjectValue,
          value.schemaVersion as number,
        );
      } else this.managed.state = value.state as S;
      if (this.definition.work && value.work) {
        if ((value.work as ObjectValue).version !== 1)
          throw new Error("Unsupported stored work version");
        this.managed.work = value.work as WorkStore;
      }
    }
    if (this.definition.work) await this.work.interrupt();
    await this.op("view", {
      state: this.inspection(this.state, this.managed.work),
    });
  }
  async update(change: (state: S) => void): Promise<void> {
    return this.save((state) => change(state));
  }
  private inspection(state: S, work: WorkStore): ObjectValue {
    const view = this.definition.inspect?.(state) ?? state;
    if (!this.definition.work) return view;
    if ("work" in view || "workHistory" in view)
      throw new Error("work and workHistory are reserved inspection fields");
    return { ...view, ...workView(work, this.definition.work) };
  }
  private async save(
    change: (state: S, work: WorkStore) => void,
  ): Promise<void> {
    const next = this.managed.serial.then(async () => {
      const state = this.state;
      const work: WorkStore = JSON.parse(JSON.stringify(this.managed.work));
      change(state, work);
      if (this.definition.work) workRetain(work, this.definition.work);
      const saved = (await this.op("checkpoint", {
        expectedVersion: this.managed.version,
        value: {
          schemaVersion: this.definition.stateVersion ?? 1,
          state,
          ...(this.definition.work ? { work } : {}),
        },
        view: this.inspection(state, work),
      })) as ObjectValue;
      this.managed.state = JSON.parse(JSON.stringify(state));
      this.managed.work = work;
      this.managed.version = saved.version as number;
    });
    this.managed.serial = next.catch(() => {});
    return next;
  }
  async observe(
    source: ActorRef,
    signal: Signal,
    filter: ObjectValue = {},
  ): Promise<Watch> {
    const reply = await this.request(source, "_observe." + signal, { filter });
    if (
      reply.type !== "_observed" ||
      reply.from.id !== source.id ||
      reply.payload.signal !== signal
    )
      throw Error(String(reply.payload.message ?? "Observation failed"));
    return reply.payload as Watch;
  }
  async unobserve({ source, watch }: Pick<Watch, "source" | "watch">) {
    await this.call(source, "_unobserve", { watch });
  }
  async log(name: string, severity: number, attributes: ObjectValue = {}) {
    await this.op("instrument", { type: "log", name, severity, attributes });
  }
  async measure(
    type: "counter" | "gauge" | "histogram",
    name: string,
    value: number,
    unit = "1",
  ) {
    await this.op("instrument", { type, name, value, unit });
  }
  async span<T>(
    name: string,
    run: () => Promise<T>,
    attributes: ObjectValue = {},
  ): Promise<T> {
    const data = {
      name,
      attributes,
      id: String(++spanSerial),
      startTime: Date.now(),
    };
    await this.op("instrument", { ...data, type: "span.started" });
    let outcome = "failed";
    try {
      const value = await run();
      outcome = "returned";
      return value;
    } finally {
      await this.op("instrument", {
        ...data,
        type: "span.ended",
        outcome,
      }).catch(() => {});
    }
  }
  /** A caller deadline limits waiting for a reply. Expiry cannot undo effects. */
  async call(
    to: string | ActorRef,
    type: string,
    payload: ObjectValue = {},
    options: { timeoutMs?: number } = {},
  ): Promise<ObjectValue> {
    return (await this.op("call", {
      to,
      type,
      payload,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    })) as ObjectValue;
  }
  async request(
    to: string | ActorRef,
    type: string,
    payload: ObjectValue = {},
  ): Promise<ActorReply> {
    return (await this.op("request", { to, type, payload })) as ActorReply;
  }
  /** Native local dispatch. One authenticated direct reply goes to receiveReply,
   * independent of the command mailbox and the lifetime of this delivery.
   *
   * If the delivery ends without a reply, the host sends `_ended` instead. Its
   * `reply_to` is the returned message ID and its payload is
   * `{outcome, actor}`. The outcome is `completed`, `failed` or `actor-gone`,
   * and the actor is the recipient. Retained work and work that a native
   * service continues belong to the delivery, so a later reply still arrives.
   * Revoked work ends at once with the host `error` `delivery-cancelled`. No
   * actor can send a type that starts with an underscore. */
  async dispatch(
    to: ActorRef,
    type: string,
    payload: ObjectValue = {},
  ): Promise<string> {
    if (!this.definition.receiveReply)
      throw Error("Dispatch requires a receiveReply handler");
    return (await this.op("dispatch", { to, type, payload })) as string;
  }
  /** Sending to an ActorRef confirms mailbox acceptance. ActorGone means the
   * original registration has retired, even if its address is in use again. */
  async sendTracked(
    to: string | ActorRef,
    type: string,
    payload: ObjectValue = {},
  ): Promise<string> {
    return (await this.op("send", { to, type, payload })) as string;
  }
  async send(
    to: string | ActorRef,
    type: string,
    payload: ObjectValue = {},
  ): Promise<void> {
    await this.op("send", { to, type, payload });
  }
  async reply(
    request: Message,
    type: string,
    payload: ObjectValue = {},
  ): Promise<void> {
    await __aosHost.op("reply", { type, payload }, request.id);
  }
  async emit(phase: string, detail: string, data: Json = null): Promise<void> {
    await this.op("event", { phase, detail, data });
  }
  async hosts(): Promise<string[]> {
    return (await this.op("hosts")) as string[];
  }
  async describe(address: string): Promise<ObjectValue> {
    const host = `/${address.split("/")[1]}`;
    return this.call(`${host}/_registry`, "registry.describe", { address });
  }
  async updateDescription(description: Description): Promise<void> {
    await this.op("description", {
      description: description as unknown as Json,
    });
  }
  /** Long-lived consumers wait for bytes, EOF or failure. Interactive reads
   * return pending after 250 ms unless wait is requested. */
  async readBytes(
    name: string,
    options: { wait?: boolean } = {},
  ): Promise<ObjectValue> {
    return (await this.op("pipe", {
      name,
      operation: options.wait ? "read-wait" : "read",
    })) as ObjectValue;
  }
  async writeBytes(name: string, bytes: number[]): Promise<void> {
    await this.op("pipe", { name, operation: "write", bytes });
  }
  async closeStream(name: string): Promise<void> {
    await this.op("pipe", { name, operation: "close" });
  }
  async readText(
    name: string,
    options: { maxBytes?: number } = {},
  ): Promise<ObjectValue> {
    return (await this.op("read-text", { name, ...options })) as ObjectValue;
  }
  /** Consume a finite binary stream. Process pipes use readBytes instead. */
  async readBinary(
    name: string,
    options: { maxBytes?: number } = {},
  ): Promise<ObjectValue> {
    return (await this.op("read-binary", { name, ...options })) as ObjectValue;
  }
  async consumeUpload(name: string): Promise<ObjectValue> {
    return (await this.op("consume-text", { name })) as ObjectValue;
  }
  async stop(): Promise<void> {
    await this.managed.serial;
    await this.op("stop-self");
  }
  async publishText(
    text: string,
    options: { chunked?: boolean } = {},
  ): Promise<ObjectValue> {
    // At most three UTF-8 bytes per UTF-16 code unit. Each host operation
    // fits the existing 2 MiB transfer budget, including non-ASCII text.
    const units = Math.floor((2 * 1024 * 1024) / 3);
    if (!options.chunked || text.length <= units)
      return (await this.op("publish-text", { text })) as ObjectValue;
    let offset = 0;
    for (;;) {
      let end = Math.min(offset + units, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const last = end === text.length;
      const result = await this.op("publish-text-part", {
        text: text.slice(offset, end),
        first: offset === 0,
        last,
      });
      if (last) return result as ObjectValue;
      offset = end;
    }
  }
  async uploadText(host: string, text: string): Promise<ObjectValue> {
    return (await this.op("upload-text", { host, text })) as ObjectValue;
  }
  async sleep(ms: number): Promise<void> {
    await this.op("sleep", { ms });
  }
  /** Administrative factory launch. The child receives only the specified
   * assignments and process profiles. Browser factories pass an empty profiles
   * array. Identity comes from registration itself. */
  async spawnScoped(spec: {
    name: string;
    package: string;
    version: string;
    export?: string;
    options?: ObjectValue;
    grants: LaunchGrant[];
    profiles: string[];
  }): Promise<ActorRef> {
    return (await this.op("spawn", {
      ...spec,
      scoped: true,
    } as unknown as ObjectValue)) as ActorRef;
  }
  async spawn(spec: {
    /** Native session. Close when the authenticated caller retires locally
     * or the caller's mounted connection ends. */
    stopWithCaller?: boolean;
    name: string;
    package: string;
    version: string;
    export?: string;
    options?: ObjectValue;
  }): Promise<string> {
    return (await this.op("spawn", spec as unknown as ObjectValue)) as string;
  }
  async publish(source: ObjectValue): Promise<ObjectValue> {
    const text = JSON.stringify(source);
    const payload: ObjectValue =
      text.length > 8192
        ? { stream: await this.publishText(text) }
        : { package: source };
    return this.call(
      `/${this.address.split("/")[1]}/_packages`,
      "packages.publish",
      payload,
    );
  }
  async restart(build?: string): Promise<void> {
    await this.managed.serial;
    await this.op("restart", { build: build ?? null });
  }
}
export {
  LatencyWatchdog,
  OtlpExporter,
  ObservedState,
  otlp,
} from "./observation";
