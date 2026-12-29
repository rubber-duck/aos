//! Router-owned JWT authority. No token handle or signer is supplied by actor code.
//! All store mutations and acceptance are serialized by the embedding host; live
//! deliveries share immutable claims and an atomically published revocation record.
use crate::authorization::ResolvedAuthority;
use arc_swap::ArcSwapOption;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    ops::Deref,
    sync::{Arc, Weak},
};
type Result<T> = std::result::Result<T, String>;
pub const TOKEN_LIFETIME: u64 = 300;
pub const FRESHNESS: u64 = 15;
/// JWT metadata is outside the existing 64 KiB actor-envelope allowance.
pub const MAX_FRAME: usize = 2 * crate::MAX_CONTROL_BYTES;
/// Bounds what is kept only for reuse. A token that accepted work refers to
/// leaves the cache under pressure and lives as long as that work.
const MAX_ENTRIES: usize = 1024;
const MAX_TOKEN: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum RevokeMode {
    #[default]
    Future,
    Queued,
    Running,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Revocation {
    pub id: String,
    pub reason: String,
    pub revoked_at: u64,
    pub until: u64,
    pub mode: RevokeMode,
    pub selector: Selector,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Selector {
    Token(String),
    Binding(String),
    BeforeRevision(u64),
}
impl Revocation {
    fn matches(&self, claims: &Claims) -> bool {
        match &self.selector {
            Selector::Token(id) => &claims.jti == id,
            Selector::Binding(id) => claims.authority.depends_on(id),
            Selector::BeforeRevision(revision) => {
                // Only a correlation-only reply grant is independent of RBAC.
                !(claims.reply.is_some()
                    && !claims.authority.administrator
                    && claims.authority.grants.is_empty())
                    && claims.authority.policy_version < *revision
            }
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Claims {
    pub iss: String,
    pub sub: String,
    pub aud: String,
    pub client_id: String,
    pub jti: String,
    pub iat: u64,
    pub exp: u64,
    pub target: String,
    pub reply: Option<String>,
    pub authority: ResolvedAuthority,
}
type TokenId = (String, String);
type ReuseKey = [u8; 32];
// Store owned keys but borrow both strings for allocation-free lookups.
type GrantKey<'a> = (Cow<'a, str>, Cow<'a, str>, u64);

enum TokenSource<'a> {
    Local(ReuseKey),
    Imported(&'a str),
}

pub struct Token {
    pub claims: Claims,
    signed: Arc<str>,
    reuse_key: Option<ReuseKey>,
    revocation: ArcSwapOption<Revocation>,
}
impl Deref for Token {
    type Target = ResolvedAuthority;
    fn deref(&self) -> &Self::Target {
        &self.claims.authority
    }
}
impl Token {
    pub fn signed(&self) -> &str {
        &self.signed
    }
    pub fn revocation(&self) -> Option<Arc<Revocation>> {
        self.revocation.load_full()
    }
    pub fn active(&self, now: u64) -> Result<()> {
        if self.revocation().is_some() {
            return Err("PermissionDenied: token revoked".into());
        }
        if now < self.claims.iat || now >= self.claims.exp {
            return Err("PermissionDenied: token expired or not yet valid".into());
        }
        Ok(())
    }
    fn invalidate(&self, record: Arc<Revocation>) {
        if self.revocation().is_none_or(|old| old.mode < record.mode) {
            self.revocation.store(Some(record));
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Issuer {
    pub id: String,
    pub key: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    pub actor: crate::ActorRef,
    pub token: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "auth", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Frame {
    Ready,
    Acquire {
        id: String,
        envelope: crate::Envelope,
    },
    Granted {
        id: String,
        grants: Vec<Grant>,
        error: Option<String>,
        snapshot: String,
    },
    Delivery {
        envelope: crate::Envelope,
        token: String,
    },
    Accepted {
        id: String,
        target: String,
        error: Option<String>,
        retry: bool,
    },
    Snapshot {
        snapshot: String,
    },
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    issuer: String,
    sequence: u64,
    at: u64,
    records: Vec<Revocation>,
}
struct Remote {
    key: VerifyingKey,
    sequence: u64,
    fresh_until: u64,
    records: Vec<Revocation>,
}
#[derive(Deserialize, Serialize)]
pub struct SavedStore {
    key: Vec<u8>,
    sequence: u64,
    revision: u64,
    records: Vec<Revocation>,
}
/// Each cached token is scheduled for expiry or queued for reclamation
/// after revocation, expiry or pressure. Neither index pins the token.
#[derive(Default)]
struct Reclamation {
    expiry: BTreeSet<(u64, TokenId)>,
    deferred: VecDeque<TokenId>,
}
impl Reclamation {
    fn invalidate(&mut self, token: &Token, record: Arc<Revocation>) {
        let c = &token.claims;
        token.invalidate(record);
        if let Some((_, id)) = self.expiry.take(&(c.exp, (c.iss.clone(), c.jti.clone()))) {
            self.deferred.push_back(id);
        }
    }

    fn invalidate_matching(
        &mut self,
        tokens: impl Iterator<Item = Arc<Token>>,
        issuer: &str,
        record: Arc<Revocation>,
    ) {
        for token in tokens {
            if token.claims.iss == issuer && record.matches(&token.claims) {
                self.invalidate(&token, record.clone());
            }
        }
    }
}

/// Every cached token and every token that accepted work still refers to.
fn live(
    entries: &BTreeMap<TokenId, Arc<Token>>,
    held: &BTreeMap<TokenId, Weak<Token>>,
) -> impl Iterator<Item = Arc<Token>> {
    entries
        .values()
        .cloned()
        .chain(held.values().filter_map(Weak::upgrade))
}

pub struct TokenStore {
    signer: SigningKey,
    pub issuer: Issuer,
    boot: String,
    sequence: u64,
    serial: u64,
    revision: u64,
    records: Vec<Revocation>,
    entries: BTreeMap<TokenId, Arc<Token>>,
    // Tokens that left the cache while accepted work still referred to them.
    // The deliveries own them. Revocation and inspection reach them here.
    held: BTreeMap<TokenId, Weak<Token>>,
    // Size of `held` at which to drop the tokens whose work has ended.
    prune_held_at: usize,
    reuse: BTreeMap<ReuseKey, TokenId>,
    // Weak references leave entries as the only store-owned strong reference.
    // Multiple authorities can share a grant key. Preserve token ID order.
    grants: HashMap<GrantKey<'static>, BTreeMap<String, Weak<Token>>>,
    // Ordered comparisons can stop at the first differing byte of a long JWT.
    signed: BTreeMap<Arc<str>, Weak<Token>>,
    reclamation: Reclamation,
    remote: BTreeMap<String, Remote>,
    peers: BTreeMap<String, String>,
}
fn digest(bytes: &[u8]) -> String {
    B64.encode(Sha256::digest(bytes))
}
impl TokenStore {
    pub fn new(seed: [u8; 32], boot: String) -> Self {
        let signer = SigningKey::from_bytes(&seed);
        let key = signer.verifying_key().to_bytes();
        Self {
            signer,
            issuer: Issuer {
                id: format!("aos:{}", digest(&key)),
                key: B64.encode(key),
            },
            boot,
            sequence: 0,
            serial: 0,
            revision: 0,
            records: vec![],
            entries: BTreeMap::new(),
            held: BTreeMap::new(),
            prune_held_at: MAX_ENTRIES,
            reuse: BTreeMap::new(),
            grants: HashMap::new(),
            signed: BTreeMap::new(),
            reclamation: Reclamation::default(),
            remote: BTreeMap::new(),
            peers: BTreeMap::new(),
        }
    }
    pub fn restore(saved: SavedStore, boot: String) -> Result<Self> {
        let seed: [u8; 32] = saved
            .key
            .try_into()
            .map_err(|_| "invalid saved signing key")?;
        let mut store = Self::new(seed, boot);
        store.sequence = saved.sequence;
        store.revision = saved.revision;
        store.records = saved.records;
        Ok(store)
    }
    pub fn save(&self) -> SavedStore {
        SavedStore {
            key: self.signer.to_bytes().to_vec(),
            sequence: self.sequence,
            revision: self.revision,
            records: self.records.clone(),
        }
    }
    pub fn cached(
        &self,
        subject: &str,
        target: &str,
        revision: u64,
        now: u64,
    ) -> Option<Arc<Token>> {
        let key = (Cow::Borrowed(subject), Cow::Borrowed(target), revision);
        self.grants
            .get(&key)?
            .values()
            .filter_map(Weak::upgrade)
            .find(|t| t.active(now).is_ok())
    }
    pub fn trust(&mut self, issuer: Issuer) -> Result<()> {
        if !self.remote.contains_key(&issuer.id) && self.remote.len() >= 128 {
            return Err("token issuer capacity reached".into());
        }
        let bytes: [u8; 32] = B64
            .decode(&issuer.key)
            .map_err(|_| "invalid issuer key")?
            .try_into()
            .map_err(|_| "invalid issuer key length")?;
        if issuer.id != format!("aos:{}", digest(&bytes)) {
            return Err("issuer/key mismatch".into());
        }
        let key = VerifyingKey::from_bytes(&bytes).map_err(|_| "invalid issuer key")?;
        self.remote.entry(issuer.id).or_insert(Remote {
            key,
            sequence: 0,
            fresh_until: 0,
            records: vec![],
        });
        Ok(())
    }
    pub fn link_proof(&self, local: &Value, remote: &Value) -> Result<String> {
        self.sign("aos-link+jwt", &json!({"local":local,"remote":remote}))
    }
    /// Bind a runtime's asserted identities to its key after proof of possession.
    /// The embedding application still decides which newly seen peer to trust.
    pub fn verify_link(&mut self, proof: &str, local: &Value, remote: &Value) -> Result<()> {
        let issuer: Issuer =
            serde_json::from_value(remote["auth"].clone()).map_err(|e| e.to_string())?;
        let instance = remote["instance"].as_str().ok_or("missing peer instance")?;
        for hello in [local, remote] {
            if hello["nonce"]
                .as_str()
                .is_none_or(|n| n.len() < 32 || n.len() > 128)
            {
                return Err("peer handshake requires fresh challenge".into());
            }
        }
        self.trust(issuer.clone())?;
        let value: Value = self.verify(proof, &issuer.id, "aos-link+jwt")?;
        if value != json!({"local":remote,"remote":local}) {
            return Err("peer proof does not match this connection".into());
        }
        if let Some(key) = self.peers.get(instance) {
            if key != &issuer.id {
                return Err("peer instance changed signing key".into());
            }
        } else {
            if self.peers.len() >= 128 {
                return Err("peer identity capacity reached".into());
            }
            self.peers.insert(instance.into(), issuer.id);
        }
        Ok(())
    }
    pub fn disconnect(&mut self, issuer: &str) {
        if let Some(remote) = self.remote.get_mut(issuer) {
            remote.fresh_until = 0;
        }
    }
    fn sign<T: Serialize>(&self, kind: &str, value: &T) -> Result<String> {
        let head = B64.encode(
            serde_json::to_vec(&json!({"alg":"EdDSA","typ":kind,"kid":self.issuer.id})).unwrap(),
        );
        let body = B64.encode(serde_json::to_vec(value).map_err(|e| e.to_string())?);
        let input = format!("{head}.{body}");
        let signed = format!(
            "{input}.{}",
            B64.encode(self.signer.sign(input.as_bytes()).to_bytes())
        );
        if signed.len() > MAX_TOKEN {
            return Err("authorization token exceeds bound".into());
        }
        Ok(signed)
    }
    fn verify<T: for<'a> Deserialize<'a>>(
        &self,
        signed: &str,
        issuer: &str,
        kind: &str,
    ) -> Result<T> {
        if signed.len() > MAX_TOKEN {
            return Err("authorization token exceeds bound".into());
        }
        let parts: Vec<_> = signed.split('.').collect();
        if parts.len() != 3 {
            return Err("invalid signed token".into());
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Header {
            alg: String,
            typ: String,
            kid: String,
        }
        let header: Header =
            serde_json::from_slice(&B64.decode(parts[0]).map_err(|_| "invalid JWT header")?)
                .map_err(|_| "invalid JWT header")?;
        if header.alg != "EdDSA" || header.typ != kind || header.kid != issuer {
            return Err("invalid token algorithm/type/issuer".into());
        }
        let key = if issuer == self.issuer.id {
            self.signer.verifying_key()
        } else {
            self.remote.get(issuer).ok_or("untrusted token issuer")?.key
        };
        let signature =
            Signature::from_slice(&B64.decode(parts[2]).map_err(|_| "invalid signature")?)
                .map_err(|_| "invalid signature")?;
        key.verify_strict(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
            .map_err(|_| "invalid JWT signature")?;
        serde_json::from_slice(&B64.decode(parts[1]).map_err(|_| "invalid JWT claims")?)
            .map_err(|e| e.to_string())
    }
    pub fn sync_policy(&mut self, revision: u64, now: u64) -> Result<()> {
        if revision > self.revision {
            self.revoke(
                Selector::BeforeRevision(revision),
                RevokeMode::Future,
                "Policy changed",
                now,
            )?;
            self.revision = revision;
        }
        Ok(())
    }
    pub fn issue(
        &mut self,
        target: &str,
        authority: ResolvedAuthority,
        reply: Option<String>,
        now: u64,
    ) -> Result<Arc<Token>> {
        let cache_key: ReuseKey = Sha256::digest(
            serde_json::to_vec(&(target, &authority, &reply)).map_err(|e| e.to_string())?,
        )
        .into();
        if let Some(key) = self.reuse.get(&cache_key)
            && let Some(token) = self.entries.get(key)
            && token.active(now).is_ok()
        {
            return Ok(token.clone());
        }
        self.serial += 1;
        let claims = Claims {
            iss: self.issuer.id.clone(),
            sub: authority.subject.clone(),
            client_id: authority.subject.clone(),
            aud: self.issuer.id.clone(),
            jti: format!("{}:{}", self.boot, self.serial),
            iat: now,
            exp: now + TOKEN_LIFETIME,
            target: target.into(),
            reply,
            authority,
        };
        self.insert(claims, TokenSource::Local(cache_key), now)
    }
    pub fn issue_reply(
        &mut self,
        subject: &str,
        target: &str,
        reply: &str,
        now: u64,
    ) -> Result<Arc<Token>> {
        self.issue(
            target,
            ResolvedAuthority {
                administrator: false,
                subject: subject.into(),
                policy_version: 0,
                grants: BTreeMap::new(),
                bindings: vec![],
            },
            Some(reply.into()),
            now,
        )
    }
    pub fn import(
        &mut self,
        signed: &str,
        issuer: &str,
        subject: &str,
        target: &str,
        reply: Option<&str>,
        now: u64,
    ) -> Result<Arc<Token>> {
        // Compare the entire signed token on a hit. Never trust an unverified jti.
        let existing = self.signed.get(signed).and_then(Weak::upgrade);
        let token = if let Some(t) = existing {
            t
        } else {
            let claims: Claims = self.verify(signed, issuer, "at+jwt")?;
            if claims.iss != issuer
                || claims.aud != issuer
                || claims.sub != subject
                || claims.target != target
                || claims.reply.as_deref() != reply
                || claims.exp <= claims.iat
                || claims.exp - claims.iat > TOKEN_LIFETIME
                || claims.sub != claims.authority.subject
                || claims.client_id != claims.sub
            {
                return Err("invalid token claims".into());
            }
            self.insert(claims, TokenSource::Imported(signed), now)?
        };
        if token.claims.iss != issuer
            || token.claims.sub != subject
            || token.claims.target != target
            || token.claims.reply.as_deref() != reply
        {
            return Err("token does not match sender/recipient/reply".into());
        }
        let records = if issuer == self.issuer.id {
            self.records.retain(|r| r.until > now);
            &self.records
        } else {
            let remote = self.remote.get(issuer).ok_or("untrusted issuer")?;
            if now >= remote.fresh_until {
                return Err("AuthorizationUnavailable: revocation state is stale".into());
            }
            &remote.records
        };
        for r in records {
            if r.matches(&token.claims) {
                self.reclamation.invalidate(&token, Arc::new(r.clone()));
            }
        }
        token.active(now)?;
        Ok(token)
    }
    pub fn revoke(
        &mut self,
        selector: Selector,
        mode: RevokeMode,
        reason: &str,
        now: u64,
    ) -> Result<Revocation> {
        self.gc(now);
        if reason.len() > 512 {
            return Err("revocation reason exceeds bound".into());
        }
        let mut records = self.records.clone();
        if matches!(selector, Selector::BeforeRevision(_)) {
            records.retain(|r| !matches!(r.selector, Selector::BeforeRevision(_)));
        }
        if records.len() >= 128 {
            return Err("revocation journal full; wait for expiry".into());
        }
        let sequence = self
            .sequence
            .checked_add(1)
            .ok_or("revocation sequence exhausted")?;
        let record = Revocation {
            id: format!("{}:{}", self.issuer.id, sequence),
            reason: reason.into(),
            revoked_at: now,
            until: now + TOKEN_LIFETIME,
            mode,
            selector,
        };
        records.push(record.clone());
        // Reject a mutation before invalidating any live references if it cannot
        // be represented by the bounded synchronization protocol.
        self.sign(
            "aos-revocations+jwt",
            &Snapshot {
                issuer: self.issuer.id.clone(),
                sequence,
                at: now,
                records: records.clone(),
            },
        )?;
        self.sequence = sequence;
        let shared = Arc::new(record.clone());
        self.reclamation.invalidate_matching(
            live(&self.entries, &self.held),
            &self.issuer.id,
            shared,
        );
        self.records = records;
        Ok(record)
    }
    pub fn snapshot(&mut self, now: u64) -> Result<String> {
        self.gc(now);
        self.sign(
            "aos-revocations+jwt",
            &Snapshot {
                issuer: self.issuer.id.clone(),
                sequence: self.sequence,
                at: now,
                records: self.records.clone(),
            },
        )
    }
    pub fn apply_snapshot(&mut self, signed: &str, issuer: &str, now: u64) -> Result<()> {
        let snapshot: Snapshot = self.verify(signed, issuer, "aos-revocations+jwt")?;
        let remote = self
            .remote
            .get_mut(issuer)
            .ok_or("unknown revocation issuer")?;
        if snapshot.issuer != issuer
            || snapshot.at > now + 2
            || snapshot.at.saturating_add(FRESHNESS) <= now
            || snapshot.records.len() > 129
        {
            return Err("invalid/stale revocation snapshot".into());
        }
        if snapshot.sequence < remote.sequence {
            return Err("out-of-order revocation snapshot".into());
        }
        for record in &snapshot.records {
            self.reclamation.invalidate_matching(
                live(&self.entries, &self.held),
                issuer,
                Arc::new(record.clone()),
            );
        }
        remote.sequence = snapshot.sequence;
        remote.fresh_until = snapshot.at + FRESHNESS;
        remote.records = snapshot.records;
        Ok(())
    }
    pub fn inspect(&self, options: &Value) -> Value {
        let offset = options["offset"].as_u64().unwrap_or(0) as usize;
        let limit = options["limit"].as_u64().unwrap_or(32).clamp(1, 64) as usize;
        let entries: Vec<_> = live(&self.entries, &self.held)
            .filter(|t| {
                options["token"]
                    .as_str()
                    .is_none_or(|id| t.claims.jti == id)
            })
            .collect();
        json!({"issuer":self.issuer,"entries":entries.iter().skip(offset).take(limit).map(|t|json!({"id":t.claims.jti,"issuer":t.claims.iss,"subject":t.claims.sub,"target":t.claims.target,"expires":t.claims.exp,"policyVersion":t.policy_version,"revocation":t.revocation().as_deref()})).collect::<Vec<_>>(),"sequence":self.sequence,"total":entries.len(),"nextOffset":if offset.saturating_add(limit)<entries.len(){Some(offset+limit)}else{None}})
    }
    fn grant_key(&self, claims: &Claims) -> Option<GrantKey<'static>> {
        (claims.iss == self.issuer.id
            && claims.reply.is_none()
            && !claims.authority.depends_on("@observation"))
        .then(|| {
            (
                claims.sub.clone().into(),
                claims.target.clone().into(),
                claims.authority.policy_version,
            )
        })
    }

    fn insert(&mut self, claims: Claims, source: TokenSource<'_>, now: u64) -> Result<Arc<Token>> {
        let id = (claims.iss.clone(), claims.jti.clone());
        if self.entries.contains_key(&id) {
            return Err("token identity collision".into());
        }
        // A sender can present a verified credential again after it left the
        // cache. Sharing the object shares its revocation record.
        let held = self.held.get(&id).and_then(Weak::upgrade);
        if held.as_ref().is_some_and(
            |t| !matches!(source, TokenSource::Imported(signed) if t.signed() == signed),
        ) {
            return Err("token identity collision".into());
        }
        // The last delivery may have released the token since eviction.
        // Either way, this ID returns to the cache and leaves the held index.
        self.held.remove(&id);
        self.make_room(now);
        let token = match held {
            Some(token) => token,
            None => {
                let (signed, reuse_key) = match source {
                    TokenSource::Local(key) => {
                        (Arc::from(self.sign("at+jwt", &claims)?), Some(key))
                    }
                    TokenSource::Imported(signed) => (Arc::from(signed), None),
                };
                Arc::new(Token {
                    claims,
                    signed,
                    reuse_key,
                    revocation: ArcSwapOption::empty(),
                })
            }
        };
        if let Some(key) = token.reuse_key {
            self.reuse.insert(key, id.clone());
        }
        self.reclamation
            .expiry
            .insert((token.claims.exp, id.clone()));
        self.signed
            .insert(token.signed.clone(), Arc::downgrade(&token));
        if let Some(key) = self.grant_key(&token.claims) {
            self.grants
                .entry(key)
                .or_default()
                .insert(token.claims.jti.clone(), Arc::downgrade(&token));
        }
        self.entries.insert(id, token.clone());
        Ok(token)
    }

    // The caller has popped the ID from its scheduling index. Accepted work
    // keeps the original token reachable for later revocation, even past expiry.
    fn reclaim(&mut self, id: TokenId) {
        let token = &self.entries[&id];
        if Arc::strong_count(token) > 1 {
            self.held.insert(id.clone(), Arc::downgrade(token));
        }
        // An expired or revoked token can outlive its replacement.
        if let Some(key) = token.reuse_key
            && self.reuse.get(&key) == Some(&id)
        {
            self.reuse.remove(&key);
        }
        self.signed.remove(&token.signed);
        if let Some(key) = self.grant_key(&token.claims) {
            let candidates = self.grants.get_mut(&key).unwrap();
            candidates.remove(&token.claims.jti);
            if candidates.is_empty() {
                self.grants.remove(&key);
            }
        }
        self.entries.remove(&id);
    }

    // Finished work leaves an empty reference behind.
    fn prune_held(&mut self) {
        self.held.retain(|_, t| t.strong_count() > 0);
        self.prune_held_at = MAX_ENTRIES.max(self.held.len() * 2);
    }

    fn make_room(&mut self, now: u64) {
        // Doubling the threshold spreads the scan over the insertions.
        if self.held.len() >= self.prune_held_at {
            self.prune_held();
        }
        // Pay for one revoked entry and one expired entry per insertion.
        // Validation still rejects both immediately.
        if let Some(id) = self.reclamation.deferred.pop_front() {
            self.reclaim(id);
        }
        // Every entry is in one of the two indexes, and reclaiming always
        // frees its place. A full cache gives up what expires first.
        if self
            .reclamation
            .expiry
            .first()
            .is_some_and(|(at, _)| *at <= now || self.entries.len() >= MAX_ENTRIES)
        {
            let (_, id) = self.reclamation.expiry.pop_first().unwrap();
            self.reclaim(id);
        }
    }

    pub fn gc(&mut self, now: u64) {
        self.prune_held();
        while let Some(id) = self.reclamation.deferred.pop_front() {
            self.reclaim(id);
        }
        while self
            .reclamation
            .expiry
            .first()
            .is_some_and(|(at, _)| *at <= now)
        {
            let (_, id) = self.reclamation.expiry.pop_first().unwrap();
            self.reclaim(id);
        }
        self.records.retain(|r| r.until > now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn authority(revision: u64) -> ResolvedAuthority {
        ResolvedAuthority {
            administrator: false,
            subject: "caller".into(),
            policy_version: revision,
            grants: BTreeMap::from([(
                "target::resource::actor".into(),
                BTreeMap::from([("read".into(), ["binding".into()].into())]),
            )]),
            bindings: vec![],
        }
    }
    fn pair() -> (TokenStore, TokenStore) {
        let a = TokenStore::new([1; 32], "boot-a".into());
        let mut b = TokenStore::new([2; 32], "boot-b".into());
        b.trust(a.issuer.clone()).unwrap();
        (a, b)
    }
    fn synchronize(a: &mut TokenStore, b: &mut TokenStore, now: u64) {
        b.apply_snapshot(&a.snapshot(now).unwrap(), &a.issuer.id, now)
            .unwrap();
    }

    fn assert_indexes(store: &TokenStore) {
        let mut scheduled = BTreeSet::new();
        for (expiry, id) in &store.reclamation.expiry {
            assert_eq!(store.entries[id].claims.exp, *expiry);
            assert!(scheduled.insert(id));
        }
        for id in &store.reclamation.deferred {
            assert!(store.entries.contains_key(id));
            assert!(scheduled.insert(id));
        }
        assert_eq!(scheduled.len(), store.entries.len());
        assert!(store.held.keys().all(|id| !store.entries.contains_key(id)));
        for (key, id) in &store.reuse {
            assert_eq!(store.entries[id].reuse_key.as_ref(), Some(key));
        }
        assert_eq!(store.signed.len(), store.entries.len());
        let mut grants = 0;
        for token in store.entries.values() {
            assert!(Weak::ptr_eq(
                &store.signed[token.signed()],
                &Arc::downgrade(token)
            ));
            if let Some(key) = store.grant_key(&token.claims) {
                grants += 1;
                assert!(Weak::ptr_eq(
                    &store.grants[&key][&token.claims.jti],
                    &Arc::downgrade(token)
                ));
            }
        }
        assert!(
            store
                .grants
                .values()
                .all(|candidates| !candidates.is_empty())
        );
        assert_eq!(
            store.grants.values().map(BTreeMap::len).sum::<usize>(),
            grants
        );
    }

    #[test]
    fn grant_lookup_selects_the_first_active_local_authority() {
        let (mut store, _) = pair();
        let mut observation = authority(1);
        observation
            .grants
            .values_mut()
            .next()
            .unwrap()
            .get_mut("read")
            .unwrap()
            .insert("@observation".into());
        store.issue("target", observation, None, 100).unwrap();
        store
            .issue("target", authority(1), Some("reply".into()), 100)
            .unwrap();
        assert!(store.cached("caller", "target", 1, 100).is_none());
        let first = store.issue("target", authority(1), None, 100).unwrap();
        let mut other = authority(1);
        other.grants.clear();
        let second = store.issue("target", other, None, 101).unwrap();
        assert!(store.cached("other", "target", 1, 101).is_none());
        assert!(store.cached("caller", "other", 1, 101).is_none());
        assert!(store.cached("caller", "target", 2, 101).is_none());
        assert!(store.cached("caller", "target", 1, 99).is_none());
        assert!(Arc::ptr_eq(
            &first,
            &store.cached("caller", "target", 1, 101).unwrap()
        ));
        assert!(Arc::ptr_eq(
            &second,
            &store
                .cached("caller", "target", 1, first.claims.exp)
                .unwrap()
        ));
        store
            .revoke(
                Selector::Token(first.claims.jti.clone()),
                RevokeMode::Future,
                "withdrawn",
                102,
            )
            .unwrap();
        assert!(Arc::ptr_eq(
            &second,
            &store.cached("caller", "target", 1, 102).unwrap()
        ));
        drop(first);
        store.gc(103);
        assert_indexes(&store);
        store.sync_policy(2, 104).unwrap();
        assert!(store.cached("caller", "target", 1, 104).is_none());
        drop(second);
        store.gc(105);
        assert_indexes(&store);
        assert!(store.grants.is_empty());
    }

    #[test]
    fn only_own_issuer_imports_can_supply_local_grants() {
        let (mut a, mut b) = pair();
        let token = a.issue("target", authority(1), None, 100).unwrap();
        synchronize(&mut a, &mut b, 100);
        let import = |store: &mut TokenStore| {
            store
                .import(token.signed(), &a.issuer.id, "caller", "target", None, 100)
                .unwrap()
        };
        let remote = import(&mut b);
        assert!(Arc::ptr_eq(&remote, &import(&mut b)));
        assert!(b.cached("caller", "target", 1, 100).is_none());
        assert_indexes(&b);

        let mut restored = TokenStore::restore(a.save(), "restart".into()).unwrap();
        let local = import(&mut restored);
        assert!(Arc::ptr_eq(
            &local,
            &restored.cached("caller", "target", 1, 100).unwrap()
        ));
        assert_indexes(&restored);
    }

    #[test]
    fn full_cache_reuses_before_eviction_and_gives_up_the_oldest_entry() {
        let (mut store, _) = pair();
        let issue = |s: &mut TokenStore, i: usize| {
            s.issue_reply("source", "sink", &i.to_string(), 100)
                .unwrap()
        };
        let ids: Vec<_> = (0..MAX_ENTRIES)
            .map(|i| issue(&mut store, i).claims.jti.clone())
            .collect();
        assert_eq!(store.entries.len(), MAX_ENTRIES);
        assert_eq!(issue(&mut store, 0).claims.jti, ids[0]);
        issue(&mut store, MAX_ENTRIES);
        assert_eq!(store.entries.len(), MAX_ENTRIES);
        assert_eq!(store.reuse.len(), MAX_ENTRIES);
        // Nothing referred to the evicted token.
        assert!(store.held.is_empty());
        assert_indexes(&store);
        store.gc(100 + TOKEN_LIFETIME);
        assert!(store.entries.is_empty());
        assert_indexes(&store);
    }

    #[test]
    fn accepted_authority_does_not_use_up_the_cache_and_stays_revocable() {
        let (mut store, _) = pair();
        let issue = |s: &mut TokenStore, i: usize| {
            s.issue(&format!("target{i}"), authority(1), None, 100)
                .unwrap()
        };
        let accepted: Vec<_> = (0..3 * MAX_ENTRIES).map(|i| issue(&mut store, i)).collect();
        assert_eq!(store.entries.len(), MAX_ENTRIES);
        assert_eq!(store.inspect(&json!({}))["total"], accepted.len());
        let first = &accepted[0].claims.jti;
        assert_eq!(
            store.inspect(&json!({"token":first}))["entries"][0]["target"],
            "target0"
        );
        assert_indexes(&store);
        // The token's own expiry ends its reuse, not the work it admitted.
        store
            .revoke(
                Selector::Binding("binding".into()),
                RevokeMode::Running,
                "withdrawn",
                100 + TOKEN_LIFETIME,
            )
            .unwrap();
        for token in &accepted {
            assert_eq!(token.revocation().unwrap().mode, RevokeMode::Running);
        }
        assert_indexes(&store);
        drop(accepted);
        store.gc(100 + TOKEN_LIFETIME);
        assert!(store.entries.is_empty() && store.held.is_empty());

        // Work that ends without any revocation or expiry leaves nothing either.
        let mut running = VecDeque::new();
        for i in 0..5 * MAX_ENTRIES {
            running.push_back(issue(&mut store, i));
            if running.len() > MAX_ENTRIES + 100 {
                running.pop_front();
            }
            assert!(store.held.len() <= MAX_ENTRIES);
        }
        assert_indexes(&store);
    }

    #[test]
    fn a_credential_presented_again_shares_the_authority_of_accepted_work() {
        let (mut a, mut b) = pair();
        let token = a.issue("target", authority(1), None, 100).unwrap();
        synchronize(&mut a, &mut b, 100);
        let import = |store: &mut TokenStore, signed: &str| {
            store.import(signed, &a.issuer.id, "caller", "target", None, 100)
        };
        let accepted = import(&mut b, token.signed()).unwrap();
        for i in 0..MAX_ENTRIES {
            b.issue_reply("source", "sink", &i.to_string(), 100)
                .unwrap();
        }
        assert!(
            b.held
                .contains_key(&(a.issuer.id.clone(), token.claims.jti.clone()))
        );
        // Another credential under the same ID stays refused.
        let mut other = token.claims.clone();
        other.exp -= 1;
        let other = a.sign("at+jwt", &other).unwrap();
        assert_eq!(
            import(&mut b, &other).err().unwrap(),
            "token identity collision"
        );
        assert!(Arc::ptr_eq(
            &accepted,
            &import(&mut b, token.signed()).unwrap()
        ));
        assert!(b.held.is_empty());
        assert_indexes(&b);
    }

    #[test]
    fn reimport_after_the_last_delivery_ends_removes_the_dead_reference() {
        let (mut a, mut b) = pair();
        let token = a.issue("target", authority(1), None, 100).unwrap();
        synchronize(&mut a, &mut b, 100);
        let import = |store: &mut TokenStore| {
            store
                .import(token.signed(), &a.issuer.id, "caller", "target", None, 101)
                .unwrap()
        };
        let delivery = import(&mut b);
        for i in 0..MAX_ENTRIES {
            b.issue_reply("source", "sink", &i.to_string(), 101)
                .unwrap();
        }
        assert_eq!(b.held.len(), 1);
        drop(delivery);
        // The sender can reuse the credential before the next collection.
        let next = import(&mut b);
        assert!(Arc::ptr_eq(&next, &import(&mut b)));
        assert_indexes(&b);
    }

    #[test]
    fn reclaiming_a_held_token_preserves_its_replacement() {
        for expire in [true, false] {
            let (mut store, _) = pair();
            let original = store.issue("target", authority(1), None, 100).unwrap();
            let selector = Selector::Token(original.claims.jti.clone());
            let now = if expire {
                100 + TOKEN_LIFETIME
            } else {
                store
                    .revoke(selector.clone(), RevokeMode::Future, "withdrawn", 101)
                    .unwrap();
                101
            };
            let replacement = store.issue("target", authority(1), None, now).unwrap();
            assert!(original.active(now).is_err());
            store
                .revoke(selector, RevokeMode::Running, "cancel", now + 1)
                .unwrap();
            assert_eq!(original.revocation().unwrap().mode, RevokeMode::Running);
            assert_indexes(&store);
            drop(original);
            store.gc(now + 2);
            assert_eq!(store.entries.len(), 1);
            assert!(Arc::ptr_eq(
                &replacement,
                &store.issue("target", authority(1), None, now + 2).unwrap()
            ));
            assert_indexes(&store);
        }
    }

    #[test]
    fn imports_expire_in_claim_order_even_when_arriving_out_of_order() {
        let (mut a, mut b) = pair();
        let early = a.issue_reply("caller", "target", "early", 100).unwrap();
        let late = a.issue_reply("caller", "target", "late", 110).unwrap();
        synchronize(&mut a, &mut b, 110);
        for token in [&late, &early] {
            b.import(
                token.signed(),
                &a.issuer.id,
                "caller",
                "target",
                token.claims.reply.as_deref(),
                110,
            )
            .unwrap();
        }
        assert!(b.reuse.is_empty());
        b.gc(early.claims.exp);
        assert_eq!(b.entries.len(), 1);
        assert_eq!(b.entries.values().next().unwrap().signed(), late.signed());
        assert_indexes(&b);
    }

    #[test]
    fn shared_claims_signature_binding_and_expiry() {
        let (mut a, mut b) = pair();
        let token = a.issue("target", authority(1), None, 100).unwrap();
        assert!(Arc::ptr_eq(
            &token,
            &a.issue("target", authority(1), None, 100).unwrap()
        ));
        synchronize(&mut a, &mut b, 100);
        let t = b
            .import(token.signed(), &a.issuer.id, "caller", "target", None, 100)
            .unwrap();
        assert!(Arc::ptr_eq(
            &t,
            &b.import(token.signed(), &a.issuer.id, "caller", "target", None, 100)
                .unwrap()
        ));
        for (subject, target, reply) in [
            ("other", "target", None),
            ("caller", "other", None),
            ("caller", "target", Some("reply")),
        ] {
            assert!(
                b.import(token.signed(), &a.issuer.id, subject, target, reply, 100)
                    .is_err()
            );
        }
        let mut claims = token.claims.clone();
        claims.aud = "wrong".into();
        assert!(
            b.import(
                &a.sign("at+jwt", &claims).unwrap(),
                &a.issuer.id,
                "caller",
                "target",
                None,
                100
            )
            .is_err()
        );
        claims = token.claims.clone();
        claims.authority.administrator = true;
        assert!(
            b.import(
                &a.sign("at+jwt", &claims).unwrap(),
                &a.issuer.id,
                "caller",
                "target",
                None,
                100
            )
            .is_err()
        );
        let parts: Vec<_> = token.signed().split('.').collect();
        let forged = format!(
            "{}.{}.{}",
            parts[0],
            B64.encode(serde_json::to_vec(&claims).unwrap()),
            parts[2]
        );
        assert!(
            b.import(&forged, &a.issuer.id, "caller", "target", None, 100)
                .is_err()
        );
        assert!(
            a.import(
                token.signed(),
                &a.issuer.id.clone(),
                "caller",
                "target",
                None,
                400
            )
            .is_err()
        );
        assert!(
            a.import(
                token.signed(),
                &a.issuer.id.clone(),
                "caller",
                "target",
                None,
                99
            )
            .is_err()
        );
    }
    #[test]
    fn revocation_reaches_live_references_and_survives_cache_eviction() {
        let (mut a, mut b) = pair();
        let t = a.issue("target", authority(1), None, 100).unwrap();
        let signed = t.signed().to_string();
        synchronize(&mut a, &mut b, 100);
        let remote = b
            .import(&signed, &a.issuer.id, "caller", "target", None, 100)
            .unwrap();
        a.revoke(
            Selector::Binding("binding".into()),
            RevokeMode::Queued,
            "Access removed",
            101,
        )
        .unwrap();
        assert_eq!(t.revocation().unwrap().reason, "Access removed");
        synchronize(&mut a, &mut b, 101);
        assert_eq!(remote.revocation().unwrap().revoked_at, 101);
        assert_eq!(remote.revocation().unwrap().mode, RevokeMode::Queued);
        a.revoke(
            Selector::Binding("binding".into()),
            RevokeMode::Running,
            "Cancel active work",
            102,
        )
        .unwrap();
        synchronize(&mut a, &mut b, 102);
        assert_eq!(remote.revocation().unwrap().mode, RevokeMode::Running);
        assert_indexes(&b);
        drop(remote);
        b.gc(102);
        assert!(b.entries.is_empty());
        assert!(
            b.import(&signed, &a.issuer.id, "caller", "target", None, 102)
                .err()
                .unwrap()
                .contains("revoked")
        );
        let mut restored = TokenStore::restore(a.save(), "restarted".into()).unwrap();
        assert!(
            restored
                .import(&signed, &a.issuer.id, "caller", "target", None, 102)
                .is_err()
        );
    }
    #[test]
    fn reconnect_requires_fresh_ordered_snapshot_and_policy_renewal() {
        let (mut a, mut b) = pair();
        let t = a.issue("target", authority(1), None, 100).unwrap();
        assert!(
            b.import(t.signed(), &a.issuer.id, "caller", "target", None, 100)
                .is_err()
        );
        let old = a.snapshot(100).unwrap();
        synchronize(&mut a, &mut b, 100);
        assert!(
            b.import(t.signed(), &a.issuer.id, "caller", "target", None, 115)
                .is_err()
        );
        synchronize(&mut a, &mut b, 115);
        b.disconnect(&a.issuer.id);
        assert!(
            b.import(t.signed(), &a.issuer.id, "caller", "target", None, 115)
                .is_err()
        );
        synchronize(&mut a, &mut b, 115);
        a.sync_policy(2, 115).unwrap();
        synchronize(&mut a, &mut b, 115);
        assert!(b.apply_snapshot(&old, &a.issuer.id, 115).is_err());
        assert!(
            b.import(t.signed(), &a.issuer.id, "caller", "target", None, 115)
                .is_err()
        );
        let new = a.issue("target", authority(2), None, 115).unwrap();
        assert_ne!(new.claims.jti, t.claims.jti);
        assert!(
            b.import(new.signed(), &a.issuer.id, "caller", "target", None, 115)
                .is_ok()
        );
        assert!(t.check("read", "target::resource::actor").allowed()); // accepted work retains its grants
    }
    #[test]
    fn failed_revocation_does_not_mutate_live_contexts() {
        let mut a = TokenStore::new([3; 32], "boot".into());
        let t = a.issue("target", authority(1), None, 100).unwrap();
        let sequence = a.sequence;
        assert!(
            a.revoke(
                Selector::Binding("binding".into()),
                RevokeMode::Running,
                &"x".repeat(513),
                100
            )
            .is_err()
        );
        assert!(t.revocation().is_none());
        assert_eq!(sequence, a.sequence);
    }

    #[test]
    fn peer_proof_binds_both_challenges_and_pins_runtime_key() {
        let (mut a, b) = pair();
        let local = json!({"instance":"a","auth":a.issuer,"nonce":"a".repeat(32)});
        let remote = json!({"instance":"b","auth":b.issuer,"nonce":"b".repeat(32)});
        let proof = b.link_proof(&remote, &local).unwrap();
        a.verify_link(&proof, &local, &remote).unwrap();
        let mut reconnect = local.clone();
        reconnect["nonce"] = json!("c".repeat(32));
        assert!(a.verify_link(&proof, &reconnect, &remote).is_err());
        let impostor = TokenStore::new([9; 32], "impostor".into());
        let mut fake = remote.clone();
        fake["auth"] = json!(impostor.issuer);
        assert!(
            a.verify_link(&impostor.link_proof(&fake, &local).unwrap(), &local, &fake)
                .is_err()
        );
    }
}
