use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActorRef {
    pub id: String,
    pub address: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Message {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace: Option<crate::observation::Trace>,
    pub id: String,
    pub from: ActorRef,
    pub to: String,
    /// When present, only this registration may receive the message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_id: Option<String>,
    pub correlation: String,
    pub causation: Option<String>,
    pub reply_to: Option<String>,
    pub message: Message,
}

impl Envelope {
    pub fn for_actor(mut self, actor: &ActorRef) -> Self {
        self.to.clone_from(&actor.address);
        self.to_id = Some(actor.id.clone());
        self
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamRef {
    pub name: String,
}
