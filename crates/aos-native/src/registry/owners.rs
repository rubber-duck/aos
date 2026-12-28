//! Shared exact watches for native services that hold a resource on behalf
//! of an authenticated caller. One subscription per owner on the original
//! link. Explicit close drops the last interest and unsubscribes.
use super::*;
use crate::runtime::Outbound;
use aos_core::{ActorRef, Envelope};
use smol::channel::Sender;
use std::sync::{Mutex, OnceLock, Weak};

type Key = (String, String);
type Ticket = (ActorRef, String);

#[derive(Default)]
pub(crate) struct Owners {
    pub registry: OnceLock<Weak<Context>>,
    watching: Mutex<BTreeMap<Key, Weak<Interest>>>,
}

#[derive(Default)]
struct State {
    ticket: Option<Ticket>,
    early: Option<Ticket>,
    retired: bool,
}

pub(crate) struct Interest {
    registry: Weak<Context>,
    link: Sender<Outbound>,
    state: Mutex<State>,
}

fn key(target: &ActorRef) -> Key {
    (target.id.clone(), target.address.clone())
}

impl Owners {
    pub fn acquire(&self, target: &ActorRef, link: Sender<Outbound>) -> Option<Arc<Interest>> {
        let ctx = self.registry.get()?.upgrade()?;
        let source = format!("{}/_registry", Pattern::parse(&target.address).ok()?.host);
        let mut active = self.watching.lock().unwrap();
        active.retain(|_, watch| watch.strong_count() != 0);
        if let Some(watch) = active.get(&key(target)).and_then(Weak::upgrade)
            && watch.link.same_channel(&link)
        {
            return Some(watch);
        }
        let watch = Arc::new(Interest {
            registry: Arc::downgrade(&ctx),
            link,
            state: Mutex::default(),
        });
        active.insert(key(target), Arc::downgrade(&watch));
        let waiting = watch.clone();
        let target = target.clone();
        smol::spawn(async move {
            // Unsupported or unauthorized observation is unknown. Services
            // still see link closure independently, never a false retirement.
            if waiting.link.is_closed() {
                return;
            }
            let Ok(reply) = ctx
                .call(
                    source.as_str(),
                    lifetime::SUBSCRIBE,
                    json!({"target":target}),
                    None,
                )
                .await
            else {
                return;
            };
            if reply.message.kind != lifetime::SNAPSHOT
                || reply.from.address != source
                || reply.message.payload["target"] != json!(target)
                || waiting.link.is_closed()
            {
                return;
            }
            let mut state = waiting.state.lock().unwrap();
            let payload = &reply.message.payload;
            if payload["status"] == "retired" {
                state.retired = true;
            } else if payload["status"] == "registered"
                && let Some(id) = payload["subscription"].as_str()
            {
                let ticket = (reply.from, id.to_string());
                state.retired = state.early.as_ref() == Some(&ticket);
                state.ticket = Some(ticket);
            }
            if state.retired {
                ctx.host.authorization.policy.invalidate();
            }
        })
        .detach();
        Some(watch)
    }

    pub fn retired(&self, target: &ActorRef) -> bool {
        let watch = self
            .watching
            .lock()
            .unwrap()
            .get(&key(target))
            .and_then(Weak::upgrade);
        watch.is_some_and(|w| !w.link.is_closed() && w.state.lock().unwrap().retired)
    }

    pub fn changed(&self, notice: &Envelope) -> Result<bool> {
        let payload = &notice.message.payload;
        let target: ActorRef =
            serde_json::from_value(payload["target"].clone()).map_err(|e| e.to_string())?;
        if notice.from.address != format!("{}/_registry", Pattern::parse(&target.address)?.host)
            || payload["status"] != "retired"
            || payload["revision"] != 1
        {
            return Err("invalid registration notice".into());
        }
        let Some(watch) = self
            .watching
            .lock()
            .unwrap()
            .get(&key(&target))
            .and_then(Weak::upgrade)
        else {
            return Ok(false);
        };
        let ticket = (
            notice.from.clone(),
            payload["subscription"]
                .as_str()
                .ok_or("missing subscription")?
                .into(),
        );
        let mut state = watch.state.lock().unwrap();
        if state.retired || watch.link.is_closed() {
            return Ok(false);
        }
        if let Some(expected) = &state.ticket {
            if expected == &ticket {
                state.retired = true;
                return Ok(true);
            }
        } else {
            // The terminal send can overtake the subscription reply.
            state.early = Some(ticket);
        }
        Ok(false)
    }
}

impl Interest {
    pub fn link_closed(&self) -> bool {
        self.link.is_closed()
    }
}

impl Drop for Interest {
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap();
        if state.retired || self.link.is_closed() {
            return;
        }
        let Some((source, id)) = state.ticket.take() else {
            return;
        };
        if let Some(ctx) = self.registry.upgrade() {
            smol::spawn(async move {
                let _ = ctx
                    .call(
                        &source,
                        lifetime::UNSUBSCRIBE,
                        json!({"subscription":id}),
                        None,
                    )
                    .await;
            })
            .detach();
        }
    }
}
