//! Real conversations in Chat and the real gateway. Only the two models are
//! simulated, by actors that do what their prompt says.
use super::*;
use crate::{app, app_screen, app_stages, app_state::Documents, authorization::access};
use std::time::Duration;

const ANN: &str = "ann";
const BEN: &str = "ben";

/// Just enough of `@aos` for these actors.
const SDK: &str = "exports.Context = class Context {
  static bridgeVersion = 2;
  constructor(address, options, actor, cause) { Object.assign(this, { address, options, actor, cause }); }
  async restore() {}
  forMessage(message) { return new Context(this.address, this.options, this.actor, message.id); }
  op(name, args) { return __aosHost.op(name, args, this.cause); }
};";
/// An agent in Chat.
const CHAT: &str = r#"
const any = { directions: ["incoming", "outgoing"], schema: { type: "object" }, description: "Test" };
exports.default = {
  description: { actorType: "agent", description: "Does what it is told", messages: {
    review: any, "review-accepted": any, "review-complete": any,
  } },
  initialState: {},
  async receive({ id, from, message: { payload } }, ctx) {
    const { prompt } = payload;
    await ctx.op("reply", { type: "review-accepted", payload: { request: id } });
    if (prompt === "wait") return;
    if (prompt === "slow") await ctx.op("sleep", { ms: 400 });
    if (prompt === "ask")
      await ctx.op("call", { to: "/local/_auth", type: "auth.access.request", payload: {
        role: "screen-reader", purpose: "See the chart", reason: "You asked about it",
      } });
    const status = prompt === "fail" ? "failed" : "completed";
    await ctx.op("send", { to: from.address, type: "review-complete", payload: { request: id, status, text: "Did " + prompt } });
  },
};"#;
/// The voice agent. It keeps what it was told, in order.
const VOICE: &str = r#"
const any = { directions: ["incoming", "outgoing"], schema: { type: "object" }, description: "Test" };
const names = ["offer", "connected", "status", "stop", "partner", "news", "result", "ask", "work", "history"];
const told = [];
let phase = "idle";
exports.default = {
  description: { actorType: "voice-agent", description: "Test", messages:
    Object.fromEntries([...names.map((name) => ["voice." + name, any]), ["test.ask", any]]) },
  initialState: {},
  async receive({ message: { type, payload } }, ctx) {
    const show = () => __aosHost.op("view", { state: { voice: { phase }, told } });
    if (type === "test.ask") {
      // A model calls a tool while messages go on.
      const { kind = "voice.ask", ...args } = payload;
      void __aosHost.op("call", { to: ctx.options.voice.partners, type: kind, payload: args })
        .catch((error) => ({ error: String(error) }))
        .then((result) => { told.push({ asked: args.prompt ?? kind, result }); return show(); });
    } else if (type === "voice.offer") phase = "connecting";
    else if (type === "voice.stop") phase = "idle";
    if (["voice.offer", "voice.partner", "voice.news"].includes(type)) told.push({ [type.slice(6)]: payload });
    await show();
    await ctx.op("reply", { type: "voice.result", payload: { phase, sdp: "v=0" } });
  },
};"#;

fn build(code: &str) -> Build {
    serde_json::from_value(json!({
        "id":format!("sha256:{:064}", code.len()),"package":"@aos/codex","version":"1.0.0",
        "platform":"native","entry":"main.ts","files":{"main.js":code,"aos.js":SDK},
        "imports":{"main.ts":{"@aos":"aos.ts"}},"graph":{}
    }))
    .unwrap()
}
fn worker(host: &Arc<crate::runtime::Host>, path: &str) -> (Arc<Context>, crate::delivery::Inbox) {
    let any = schema::definition(&["incoming"], json!({"type":"object"}), "Test");
    let messages = ["voice.ended", "voice.turn", "voice.lost"].map(|k| (k.to_owned(), any.clone()));
    let description = schema::description("test", "Test", messages.into());
    host.register_with_authority(&host.address(path), false, description, json!({}), false)
        .unwrap()
}

/// One browser of a login.
struct Browser {
    controller: Arc<Context>,
    events: crate::delivery::Inbox,
    callback: ActorRef,
    _access: Membership,
}
struct Setup {
    runtime: Arc<LocalHost>,
    chat: Arc<Chat>,
    session: Arc<Context>,
    launches: Arc<Launches>,
    _dirs: [tempfile::TempDir; 2],
}
impl Setup {
    async fn new() -> Result<Self> {
        let (state, bundle) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let host = crate::runtime::Host::with_registration_limit("/local", usize::MAX);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let runtime = app::start_runtime(
            host.clone(),
            &root,
            &["codex"],
            Default::default(),
            true,
            None,
            state.path(),
        );
        let runtime = Arc::new(runtime.await?);
        let launches = Arc::new(Launches::default());
        let service = runtime.service.clone();
        service.start_registry(Some(launches.clone()))?;
        for (dir, code) in [("chat", CHAT), ("voice", VOICE)] {
            let dir = bundle.path().join(dir);
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("codex.json"), json!(build(code)).to_string()).unwrap();
        }
        let entry = json!([{"id":"codex","label":"Codex","package":"codex","profiles":["codex"],
            "models":["model"],"efforts":["low"]}]);
        std::fs::write(bundle.path().join("chat/chat.json"), entry.to_string()).unwrap();
        let voice = bundle.path().join("voice");
        let voice = Voice::start(runtime.clone(), voice, true, launches.clone())?;
        let documents = |name| Documents::open(state.path(), name);
        app_screen::start(&host, launches.clone(), service.streams.clone())?;
        let stages = documents("stages").await?;
        let stages = Stages::start(&host, launches.clone(), stages)?;
        crate::app_editor::start(service)?;
        access::Manager::install(
            &host,
            documents("auth").await?,
            vec![app_screen::target(&host)?, app_stages::target(&host)?],
            &app_screen::ROLES[..3],
        )?;
        let chat = Chat::load(
            documents("chat").await?,
            state.path().into(),
            runtime.clone(),
            bundle.path().join("chat"),
            true,
            launches.clone(),
        )?;
        let (session, inbox) = host.register(
            &host.address("session"),
            false,
            description(true),
            json!({}),
        )?;
        chat.events.set(session.clone()).ok().unwrap();
        let heard = chat.clone();
        let manager = host.authorization.access.get().unwrap();
        let asks = Box::new(move |agent: &ActorRef| heard.asks(agent));
        manager.asks.set(asks).ok().unwrap();
        voice.show(stages, Some(chat.clone())).await?;
        let actor = session.clone();
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                if actor.common(&request) == Ok(true) {
                } else if request.message.kind == "_observation" {
                    voice.changed(&actor, &request).await;
                } else {
                    voice.reply(&actor, &request).await;
                }
            }
        })
        .detach();
        Ok(Self {
            runtime,
            chat,
            session,
            launches,
            _dirs: [state, bundle],
        })
    }
    fn host(&self) -> &Arc<crate::runtime::Host> {
        &self.runtime.driver.host
    }
    fn allow(&self, from: &Context, to: &ActorRef, actions: &[&str]) {
        let name = from.actor.address.replace('/', "-");
        let grant = actor_role(self.host(), to, &name[1..], actions).unwrap();
        let mut policy = self.host().authorization.policy.lock().unwrap();
        grant.install(&mut policy, &from.actor.id).unwrap();
    }
    fn browser(&self, login: &str) -> Browser {
        let host = self.host();
        let (controller, _) = worker(host, &format!("{login}/controller"));
        let (callback, events) = worker(host, &format!("{login}/voice-events"));
        let id = &controller.actor.id;
        self.launches
            .connect(id, &format!("/{login}"), login, login);
        self.chat.connect(id, login, login).unwrap();
        self.allow(&controller, &self.session.actor, &ACTIONS);
        let expires = std::time::Instant::now() + Duration::from_secs(600);
        let manager = host.authorization.access.get().unwrap();
        let access = manager.connect(host, login, id, expires, login).unwrap();
        Browser {
            callback: callback.actor.clone(),
            controller,
            events,
            _access: access,
        }
    }
    /// What the voice agent was told, once it is as many things as this.
    async fn told(&self, count: usize) -> Vec<Value> {
        let agent = self.runtime.service.context(AGENT).unwrap();
        for _ in 0..500 {
            let told = agent.state_view()["state"]["told"].clone();
            if told.as_array().is_some_and(|told| told.len() >= count) {
                return told.as_array().unwrap().clone();
            }
            smol::Timer::after(Duration::from_millis(10)).await;
        }
        panic!("{count} things in {}", agent.state_view());
    }
    /// The voice agent asks for something, as its model would.
    async fn ask(&self, payload: Value) {
        let driver = &self.runtime.driver;
        driver.call(AGENT, "test.ask", payload, None).await.unwrap();
    }
}
impl Browser {
    async fn call(&self, to: &str, kind: &str, payload: Value) -> Result<Value> {
        let to = format!("/local/{to}");
        let reply = self.controller.call(&to, kind, payload, None).await?;
        Ok(reply.message.payload)
    }
    async fn chat(&self) -> String {
        let settings = json!({"model":"model","effort":"low"});
        let made = self.call("codex", "chat.create", settings).await.unwrap();
        format!("codex/{}", made["chat"]["id"].as_str().expect("a chat"))
    }
    async fn offer(&self, partner: &str) -> Value {
        let offer =
            json!({"sdp":"v=0","session":"s","callbackId":self.callback.id,"partner":partner});
        self.call("session", "voice.offer", offer).await.unwrap()
    }
    async fn partner(&self, partner: Value) -> Value {
        let partner = json!({"partner":partner});
        let reply = self.call("session", "voice.partner", partner).await;
        reply.unwrap()["partner"].clone()
    }
    /// Who said what in a conversation, and what came by voice.
    async fn said(&self, path: &str) -> Vec<(String, bool)> {
        let history = self.call(path, "chat.history", json!({})).await.unwrap();
        let messages = history["messages"].as_array().unwrap();
        let prompts = messages.iter().filter_map(|m| {
            let prompt = m["prompt"].as_str()?;
            Some((prompt.to_owned(), m["spoken"] == true))
        });
        prompts.collect()
    }
}
fn news(told: &Value) -> [&str; 3] {
    let news = &told["news"];
    ["agent", "outcome", "text"].map(|name| news[name].as_str().unwrap_or_default())
}
fn status(told: &Value) -> [&str; 2] {
    let status = told["result"]["status"].as_str();
    [told["asked"].as_str().unwrap(), status.unwrap_or("denied")]
}

#[test]
fn a_voice_reaches_only_the_agent_its_caller_is_with_and_hears_each_outcome_once() {
    smol::block_on(async {
        let setup = Setup::new().await.unwrap();
        let (ann, ben) = (setup.browser(ANN), setup.browser(BEN));
        let (first, second) = (ann.chat().await, ann.chat().await);
        let foreign = ben.chat().await;

        // Another login's conversation is no partner, and gets no words.
        assert_eq!(ann.offer(&foreign).await["partner"], json!(null));
        assert!(setup.told(1).await[0]["offer"]["partner"].is_null());
        setup.ask(json!({"agent":foreign,"prompt":"Hello"})).await;
        assert_eq!(status(&setup.told(2).await[1]), ["Hello", "elsewhere"]);
        assert!(ben.said(&foreign).await.is_empty());
        assert_eq!(ben.offer(&foreign).await["phase"], "busy");
        ann.call("session", "voice.stop", json!({})).await.unwrap();

        // Its words arrive as the user's, and say how they came.
        assert_eq!(ann.offer(&first).await["partner"], first);
        let partner = setup.told(3).await[2]["offer"]["partner"].clone();
        assert_eq!(
            (&partner["agent"], &partner["name"]),
            (&json!(first), &json!("Codex"))
        );
        setup.ask(json!({"agent":first,"prompt":"Look"})).await;
        let told = setup.told(5).await;
        assert_eq!(status(&told[3]), ["Look", "accepted"]);
        assert_eq!(news(&told[4]), [&first, "completed", "Did Look"]);
        assert_eq!(ann.said(&first).await, [("Look".into(), true)]);
        // Nobody else can ask for them.
        let words = json!({"agent":first,"prompt":"Hello"});
        assert!(ann.call("voice", "voice.ask", words).await.is_err());

        // The partner's other turns are heard too, and what it asks for.
        for (prompt, count) in [("fail", 6), ("ask", 8)] {
            let prompt = json!({"prompt":prompt});
            ann.call(&first, "chat.send", prompt).await.unwrap();
            setup.told(count).await;
        }
        let told = setup.told(8).await;
        assert_eq!(news(&told[5])[..2], [&first, "failed"]);
        assert_eq!(told[6]["news"]["outcome"], "asks");
        assert_eq!(told[6]["news"]["asks"][0]["role"], "screen-reader");
        assert_eq!(news(&told[7]), [&first, "completed", "Did ask"]);

        // What waits is not done, and can be taken back.
        setup.ask(json!({"agent":first,"prompt":"slow"})).await;
        setup.told(9).await;
        setup.ask(json!({"agent":first,"prompt":"Later"})).await;
        assert_eq!(status(&setup.told(10).await[9]), ["Later", "queued"]);
        let queue = ann.call(&first, "chat.history", json!({})).await.unwrap();
        let waits = &queue["queue"][0];
        assert_eq!(waits["spoken"], true);
        let id = json!({"id":waits["id"]});
        ann.call(&first, "chat.queue.remove", id).await.unwrap();

        // With the next agent, an answer of the one before still arrives, but
        // no word goes back there.
        assert_eq!(ann.partner(json!(second)).await, second);
        setup.ask(json!({"agent":first,"prompt":"Late"})).await;
        setup.ask(json!({"agent":second,"prompt":"Go on"})).await;
        let told = setup.told(16).await[10..].to_vec();
        let once = |good: &dyn Fn(&Value) -> bool| told.iter().filter(|t| good(t)).count() == 1;
        assert!(
            once(&|t| t["partner"]["partner"]["agent"] == second),
            "{told:?}"
        );
        assert!(once(&|t| news(t) == [&first, "removed", ""]), "{told:?}");
        assert!(
            once(&|t| news(t) == [&first, "completed", "Did slow"]),
            "{told:?}"
        );
        assert!(
            once(&|t| news(t) == [&second, "completed", "Did Go on"]),
            "{told:?}"
        );
        assert!(
            once(&|t| t["asked"] == "Late" && status(t)[1] == "elsewhere"),
            "{told:?}"
        );
        assert_eq!(ann.said(&second).await, [("Go on".into(), true)]);

        // The words of a conversation that has ended reach nobody, and neither
        // does an answer that comes late.
        setup.ask(json!({"agent":second,"prompt":"slow"})).await;
        assert_eq!(status(&setup.told(17).await[16]), ["slow", "accepted"]);
        ann.call("session", "voice.stop", json!({})).await.unwrap();
        setup.ask(json!({"agent":second,"prompt":"After"})).await;
        assert_eq!(status(&setup.told(18).await[17]), ["After", "denied"]);
        smol::Timer::after(Duration::from_millis(700)).await;
        assert_eq!(setup.told(18).await.len(), 18);
        assert_eq!(ann.said(&second).await.len(), 2);
        setup.runtime.service.stop_all().await.unwrap();
    });
}

#[test]
fn a_voice_speaks_for_nobody_once_its_caller_cannot_send_there() {
    smol::block_on(async {
        let setup = Setup::new().await.unwrap();
        let ann = setup.browser(ANN);
        let (first, second) = (ann.chat().await, ann.chat().await);
        assert_eq!(ann.offer(&first).await["partner"], first);

        // The user deletes it while they talk, with a request still open.
        setup.ask(json!({"agent":first,"prompt":"wait"})).await;
        setup.told(2).await;
        ann.call(&first, "chat.delete", json!({})).await.unwrap();
        let told = setup.told(4).await[2..].to_vec();
        let lost = json!({"partner":{"partner":null,"lost":first}});
        assert!(told.contains(&lost), "{told:?}");
        assert!(
            told.iter().any(|t| news(t) == [&first, "gone", ""]),
            "{told:?}"
        );
        let event = ann.events.recv().await.unwrap();
        assert_eq!(event.message.kind, "voice.lost");
        assert_eq!(event.message.payload, json!({"session":"s"}));
        setup.ask(json!({"agent":first,"prompt":"Hello"})).await;
        assert_eq!(status(&setup.told(5).await[4]), ["Hello", "elsewhere"]);
        // It cannot be chosen again either.
        assert_eq!(ann.partner(json!(first)).await, json!(null));

        // The same holds when the right to send is withdrawn, at once.
        assert_eq!(ann.partner(json!(second)).await, second);
        setup.told(7).await;
        let actor = setup.runtime.service.context(&format!("/local/{second}"));
        {
            let host = setup.host();
            let room = host.authorization.resource(&actor.unwrap().actor).id;
            let mut policy = host.authorization.policy.lock().unwrap();
            let mine = policy.bindings.values().filter(|b| {
                b.subject == ann.controller.actor.id
                    && matches!(&b.scope, aos_core::authorization::Scope::Resource { id, .. } if *id == room)
            });
            let mine: Vec<_> = mine.map(|b| b.id.clone()).collect();
            assert!(!mine.is_empty());
            for binding in mine {
                policy.revoke_authorized("$host", &binding, true).unwrap();
            }
        }
        let told = setup.told(8).await;
        assert_eq!(told[7], json!({"partner":{"partner":null,"lost":second}}));
        assert_eq!(ann.events.recv().await.unwrap().message.kind, "voice.lost");
        assert_eq!(ann.partner(json!(second)).await, json!(null));
        // The conversation itself goes on.
        let status = ann.call("session", "voice.status", json!({})).await;
        assert_eq!(status.unwrap()["phase"], "connecting");
        setup.runtime.service.stop_all().await.unwrap();
    });
}
