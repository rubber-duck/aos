//! Order, refusals and backpressure on a control link.
//!
//! **Order.** Messages from one sender to one target are accepted in the order
//! they were sent. Different pairs never wait for each other. A message leaves
//! once it has a credential and every earlier message of its pair has left. It
//! does not wait for their receipts, because the peer handles the frames of a
//! link one after another. A pattern counts as every target of its sender
//! until the peer has named the recipients.
//!
//! **Refusals.** A policy change on the peer can revoke a credential that is
//! already on its way. The refused message is sent again with a new one, and
//! nothing may pass it meanwhile. The messages behind it can carry credentials
//! that are still good, so the sender alone cannot ensure that. The receiver
//! therefore refuses the whole pair ([`Refusals`]) until the sender comes back
//! with a refused message. The sender does so only after it has read the first
//! refusal, and from then on it holds the later messages itself. Any other
//! refusal is final. It goes to the sender of that message, and the next
//! message proceeds.
//!
//! **Backpressure.** A link takes at most one mailbox of messages off its
//! queue before they are settled. All of them can be for one actor, and its
//! mailbox on the peer has no room for more. The rest waits in the queue, whose
//! limit the senders see. Unanswered frames have the same bound, so the peer
//! always has room to queue its answers and keeps reading.
use super::IO_TIMEOUT;
use crate::{
    authorization::token_time,
    runtime::{Host, Outbound, Result},
};
use aos_core::{
    ActorRef, Envelope, MAILBOX_CAPACITY,
    tokens::{Frame, Grant},
};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Instant,
};

/// Sender, target address, pinned registration and message type.
type CredentialKey = (String, String, Option<String>, String);

/// The peer accepted nothing and a new credential can still succeed.
pub(super) fn renewable(error: &str) -> bool {
    error.contains("token revoked") || error.contains("token expired")
}

struct Message {
    outbound: Outbound,
    failure: Mutex<Option<String>>,
}

enum Stage {
    Waiting,
    Acquiring(Instant),
    Granted(Arc<Grant>),
    /// Fixture links deliver without a credential.
    Delivering(Instant, Option<Arc<Grant>>),
}

/// One message on its way to one target. The recipients of a pattern share
/// their message, which is finished with the last of them.
struct Slot {
    message: Arc<Message>,
    to: String,
    /// The recipient named by the first credential. A renewal cannot move the
    /// message to a replacement at the same address.
    actor: Option<ActorRef>,
    /// Only a send to one address can reuse a credential. A reply has its own.
    key: Option<CredentialKey>,
    /// The peer refused a credential for this key, perhaps for that message only.
    alone: bool,
    refused: Option<Instant>,
    stage: Stage,
}
impl Slot {
    fn envelope(&self) -> &Envelope {
        &self.message.outbound.frame.envelope
    }
    fn answer_due(&self) -> Option<Instant> {
        match self.stage {
            Stage::Acquiring(due) | Stage::Delivering(due, _) => Some(due),
            _ => None,
        }
    }
}

enum Step {
    Raw,
    Acquire,
    Deliver(Arc<Grant>),
}

/// The sending half of a link.
pub(super) struct Lanes {
    host: Arc<Host>,
    alias: String,
    /// Absent on an explicitly trusted fixture link, which carries raw envelopes.
    issuer: Option<String>,
    slots: VecDeque<Slot>,
    credentials: BTreeMap<CredentialKey, Arc<Grant>>,
}

impl Lanes {
    pub fn new(host: Arc<Host>, alias: String, issuer: Option<String>) -> Self {
        Self {
            host,
            alias,
            issuer,
            slots: VecDeque::new(),
            credentials: BTreeMap::new(),
        }
    }
    pub fn has_room(&self) -> bool {
        self.slots.len() < MAILBOX_CAPACITY
    }
    pub fn is_empty(&self) -> bool {
        self.slots.is_empty()
    }
    pub fn push(&mut self, outbound: Outbound) {
        let e = &outbound.frame.envelope;
        let to = e.to.clone();
        let key = (!to.contains('*') && e.reply_to.is_none()).then(|| {
            (
                e.from.id.clone(),
                to.clone(),
                e.to_id.clone(),
                e.message.kind.clone(),
            )
        });
        self.slots.push_back(Slot {
            message: Arc::new(Message {
                outbound,
                failure: Mutex::default(),
            }),
            to,
            actor: None,
            key,
            alone: false,
            refused: None,
            stage: Stage::Waiting,
        });
    }

    /// The next frame to write, if one may leave now.
    pub fn next(&mut self) -> Option<String> {
        while self.slots.iter().filter_map(Slot::answer_due).count() < MAILBOX_CAPACITY {
            let (at, step) = self.ready()?;
            let due = Instant::now() + IO_TIMEOUT;
            let grant = match step {
                Step::Raw => {
                    let slot = &mut self.slots[at];
                    let text = slot.message.outbound.frame.text.clone();
                    if slot.message.outbound.accepted.is_some() {
                        slot.stage = Stage::Delivering(due, None);
                    } else {
                        self.settle(at, Ok(()));
                    }
                    return Some(text);
                }
                Step::Acquire => None,
                Step::Deliver(grant) => {
                    if let Err(error) = self.check(at, &grant) {
                        // The peer's latest snapshot can withdraw a credential
                        // before its first use as well as in the cache.
                        self.forget(at, &grant);
                        if matches!(self.slots[at].stage, Stage::Granted(_)) {
                            self.refuse(at, error);
                        }
                        continue;
                    }
                    Some(grant)
                }
            };
            let slot = &mut self.slots[at];
            let frame = match slot.message.outbound.frame.for_target(&slot.to) {
                Ok(frame) => frame,
                Err(error) => {
                    self.settle(at, Err(error));
                    continue;
                }
            };
            let text = match &grant {
                Some(grant) => frame.delivery(&grant.token),
                None => frame.acquire(),
            };
            slot.stage = match grant {
                Some(grant) => {
                    slot.actor.get_or_insert_with(|| grant.actor.clone());
                    Stage::Delivering(due, Some(grant))
                }
                None => Stage::Acquiring(due),
            };
            return Some(text);
        }
        None
    }

    /// The oldest message that can take its next step. Credentials are
    /// acquired ahead of a message's turn, and one is enough for equal sends.
    fn ready(&self) -> Option<(usize, Step)> {
        let mut held = HashSet::new();
        let mut patterns = HashSet::new();
        let mut acquiring = HashSet::new();
        for (at, slot) in self.slots.iter().enumerate() {
            let sender = slot.envelope().from.id.as_str();
            let lane = (sender, slot.to.as_str());
            let turn = !held.contains(&lane) && !patterns.contains(sender);
            let credential = match &slot.stage {
                Stage::Delivering(..) => continue,
                Stage::Waiting if self.issuer.is_none() => return Some((at, Step::Raw)),
                Stage::Waiting => slot.key.as_ref().and_then(|k| self.credentials.get(k)),
                Stage::Granted(grant) => Some(grant),
                Stage::Acquiring(_) => None,
            };
            match (credential, &slot.key) {
                (Some(grant), _) if turn => return Some((at, Step::Deliver(grant.clone()))),
                (Some(_), _) => {}
                (None, key) if matches!(slot.stage, Stage::Acquiring(_)) => {
                    acquiring.extend(key);
                }
                (None, Some(key)) if !slot.alone && acquiring.contains(key) => {}
                (None, _) => return Some((at, Step::Acquire)),
            }
            if slot.to.contains('*') {
                patterns.insert(sender);
            } else {
                held.insert(lane);
            }
        }
        None
    }

    fn check(&self, at: usize, grant: &Grant) -> Result<()> {
        let slot = &self.slots[at];
        let envelope = slot.envelope();
        if slot.actor.as_ref().is_some_and(|a| *a != grant.actor) {
            return Err("recipient changed during token renewal".into());
        }
        self.host
            .authorization
            .tokens
            .lock()
            .unwrap()
            .import(
                &grant.token,
                self.issuer.as_deref().ok_or("missing issuer")?,
                &envelope.from.id,
                &grant.actor.id,
                envelope.reply_to.as_deref(),
                token_time(),
            )
            .map(drop)
    }

    /// Take the peer's answer to an earlier frame. An answer that comes after
    /// its deadline has no slot any more.
    pub fn answer(&mut self, frame: Frame) {
        match frame {
            Frame::Granted {
                id, grants, error, ..
            } => {
                // Recipients of one pattern share the message ID. The peer
                // answers in order, so the oldest request comes first.
                let waiting = self.slots.iter().enumerate().filter_map(|(at, s)| {
                    matches!(s.stage, Stage::Acquiring(_)).then_some((s.answer_due(), at))
                });
                let Some((_, at)) = waiting
                    .filter(|(_, at)| self.slots[*at].envelope().id == id)
                    .min()
                else {
                    return;
                };
                match error.map_or(Ok(()), Err).and_then(|()| {
                    let slot = &self.slots[at];
                    let envelope = slot.envelope();
                    if let Some(actor) = &slot.actor {
                        if grants.len() != 1 || grants[0].actor != *actor {
                            return Err("recipient changed during token renewal".into());
                        }
                    } else if let Some(id) = &envelope.to_id
                        && envelope.reply_to.is_none()
                        && (grants.len() != 1
                            || &grants[0].actor.id != id
                            || grants[0].actor.address != envelope.to)
                    {
                        return Err("invalid grant for ActorRef".into());
                    }
                    Ok(())
                }) {
                    Ok(()) => self.grant(at, grants),
                    Err(error) => self.deny(at, error),
                }
            }
            Frame::Accepted {
                id,
                target,
                error,
                retry,
            } => {
                let Some(at) = self.slots.iter().position(|s| {
                    matches!(s.stage, Stage::Delivering(..))
                        && s.to == target
                        && s.envelope().id == id
                }) else {
                    return;
                };
                match error {
                    Some(error) if retry => {
                        if let Stage::Delivering(_, Some(grant)) = &self.slots[at].stage {
                            let grant = grant.clone();
                            self.forget(at, &grant);
                        }
                        self.refuse(at, error);
                    }
                    error => self.settle(at, error.map_or(Ok(()), Err)),
                }
            }
            _ => {}
        }
    }

    /// Give each recipient its own place in the message's position.
    fn grant(&mut self, at: usize, grants: Vec<Grant>) {
        if grants.is_empty() {
            // The peer knows that nobody waits for this reply any more.
            return self.settle(at, Ok(()));
        }
        let slot = self.slots.remove(at).expect("granted message");
        for (i, grant) in grants.into_iter().enumerate() {
            let grant = Arc::new(grant);
            if let Some(key) = &slot.key {
                if self.credentials.len() >= 1024 {
                    self.credentials.clear();
                }
                self.credentials.insert(key.clone(), grant.clone());
            }
            self.slots.insert(
                at + i,
                Slot {
                    message: slot.message.clone(),
                    to: grant.actor.address.clone(),
                    actor: Some(grant.actor.clone()),
                    key: slot.key.clone(),
                    alone: slot.alone,
                    refused: slot.refused,
                    stage: Stage::Granted(grant),
                },
            );
        }
    }

    /// The answer may concern this one message, for example an observation
    /// that has ended. Equal sends that waited for it now ask for themselves.
    fn deny(&mut self, at: usize, error: String) {
        if let Some(key) = self.slots[at].key.clone() {
            for slot in &mut self.slots {
                slot.alone |= slot.key.as_ref() == Some(&key);
            }
        }
        self.settle(at, Err(error));
    }

    fn forget(&mut self, at: usize, grant: &Grant) {
        if let Some(key) = &self.slots[at].key
            && self
                .credentials
                .get(key)
                .is_some_and(|cached| cached.token == grant.token)
        {
            self.credentials.remove(key);
        }
    }

    /// Keep the message in its place and renew its credential. Every refusal
    /// takes another policy change on the peer. Stop when they last as long as
    /// a peer may take to answer, so that the sender hears of it.
    fn refuse(&mut self, at: usize, error: String) {
        let slot = &mut self.slots[at];
        let since = *slot.refused.get_or_insert_with(Instant::now);
        if renewable(&error) && since.elapsed() < IO_TIMEOUT {
            slot.stage = Stage::Waiting;
        } else {
            self.settle(at, Err(error));
        }
    }

    pub fn deadline(&self) -> Option<Instant> {
        self.slots.iter().filter_map(Slot::answer_due).min()
    }
    pub fn expire(&mut self, now: Instant) {
        while let Some(at) = self
            .slots
            .iter()
            .position(|s| s.answer_due().is_some_and(|due| due <= now))
        {
            self.deny(at, "deadline expired; outcome may be unknown".into());
        }
    }

    fn settle(&mut self, at: usize, result: Result<()>) {
        let slot = self.slots.remove(at).expect("settled message");
        if let Err(error) = result {
            *slot.message.failure.lock().unwrap() = Some(error);
        }
        let Some(Message { outbound, failure }) = Arc::into_inner(slot.message) else {
            return;
        };
        let result = failure.into_inner().unwrap().map_or(Ok(()), Err);
        if let Some(accepted) = &outbound.accepted {
            let _ = accepted.try_send(result);
        } else if let Err(error) = result {
            self.host
                .transport_error(&outbound.frame.envelope, &self.alias, error);
        }
    }
}

/// The receiving half: which refused messages each pair still has to return.
#[derive(Default)]
pub(super) struct Refusals(HashMap<(String, String), HashSet<String>>);

impl Refusals {
    /// Whether an earlier refusal also refuses this message. A message that was
    /// refused itself ends that: its sender has read the first refusal, and
    /// holds everything behind it.
    pub fn hold(&mut self, e: &Envelope) -> bool {
        if self.0.is_empty() {
            return false;
        }
        let pair = (e.from.id.clone(), e.to.clone());
        if self.0.get(&pair).is_some_and(|ids| ids.contains(&e.id)) {
            self.0.remove(&pair);
        }
        self.0.contains_key(&pair)
    }
    pub fn refused(&mut self, sender: String, target: String, id: String) {
        self.0.entry((sender, target)).or_default().insert(id);
    }
}
