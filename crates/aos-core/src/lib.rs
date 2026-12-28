//! Portable actor protocol, host-owned names, descriptions and observation state.
//! Platform I/O and executor integration belong to adapters, not this crate.

pub mod auth_api;
pub mod authorization;
pub mod lifetime;
pub mod media;
pub mod protocol;
pub mod schema;
pub mod tokens;
pub mod wire;

pub mod observation;
pub mod routing;
pub use observation::StateDelta;
pub use protocol::{ActorRef, Envelope, Message, StreamRef};
pub use routing::{ACTOR_GONE, ActorRecord, Pattern, Peer, Router, Selection, valid_address};
pub const PROTOCOL_VERSION: &str = "aos/0.4";
pub const MAILBOX_CAPACITY: usize = 128;
pub const MAX_CONTROL_BYTES: usize = 64 * 1024;
