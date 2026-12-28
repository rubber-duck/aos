//! Prepare a control envelope once in the recipient's namespace. Only JSON
//! produced by serde_json here can be embedded as an already encoded value.
use crate::runtime::Result;
use aos_core::{Envelope, MAX_CONTROL_BYTES, Peer};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

pub(crate) struct StateRecord(String);

/// Drain emits an event's matches consecutively. Keep just that event while
/// preparing its deliveries. An Arc prevents identity reuse during the batch.
#[derive(Default)]
pub(crate) struct StateRecords(Option<(Arc<Value>, StateRecord)>);

impl StateRecords {
    pub fn encode(&mut self, value: Arc<Value>) -> Result<&StateRecord> {
        if self
            .0
            .as_ref()
            .is_none_or(|(last, _)| !Arc::ptr_eq(last, &value))
        {
            let text = json(&value)?;
            self.0 = Some((value, StateRecord(text)));
        }
        Ok(&self.0.as_ref().unwrap().1)
    }
}

fn json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

const RECORD: &str = r#","record":"#;

pub(crate) fn control_size(e: &Envelope, record: Option<&StateRecord>) -> Result<usize> {
    // Remote state headers omit the record until the final encoding.
    let header = serde_json::to_vec(e).map_err(|e| e.to_string())?;
    Ok(header.len() + record.map_or(0, |r| RECORD.len() + r.0.len()))
}

// Only the state record is opaque to address translation. Serialize metadata
// from the translated envelope and append the record as a final JSON member.
// Neither string matching nor a sentinel in actor data identifies the field.
fn state_text(e: &Envelope, record: &StateRecord) -> Result<String> {
    #[derive(Serialize)]
    struct Header<'a> {
        trace: &'a aos_core::observation::Trace,
        id: &'a str,
        from: &'a aos_core::ActorRef,
        to: &'a str,
        to_id: &'a str,
        correlation: &'a str,
        causation: &'a Option<String>,
        reply_to: &'a Option<String>,
    }
    let Envelope {
        trace,
        id,
        from,
        to,
        to_id,
        correlation,
        causation,
        reply_to,
        message,
    } = e;
    let payload = &message.payload;
    if message.kind != "_observation"
        || payload["signal"] != "state"
        || payload.get("record").is_some()
    {
        return Err("invalid state header".into());
    }
    let mut text = json(&Header {
        trace: trace.as_ref().ok_or("missing state trace")?,
        id,
        from,
        to,
        to_id: to_id.as_deref().ok_or("missing state destination")?,
        correlation,
        causation,
        reply_to,
    })?;
    text.pop(); // Header object
    text.push_str(r#","message":{"type":"_observation","payload":"#);
    text.push_str(&json(payload)?);
    text.pop(); // Nonempty watch header object
    text.push_str(RECORD);
    text.push_str(&record.0);
    text.push_str("}}}");
    Ok(text)
}

#[derive(Clone)]
pub(crate) struct OutboundFrame {
    /// Retain the payload only if wildcard expansion can change the target.
    pub envelope: Envelope,
    pub text: String,
}
impl OutboundFrame {
    pub fn translate(
        envelope: Envelope,
        peer: &Peer,
        local: &str,
        record: Option<&StateRecord>,
    ) -> Result<Self> {
        let mut envelope = aos_core::wire::encode(envelope, peer, local)?;
        let text = match record {
            Some(record) => state_text(&envelope, record)?,
            None => json(&envelope)?,
        };
        if text.len() > MAX_CONTROL_BYTES {
            return Err("translated control message exceeds 64 KiB".into());
        }
        if !envelope.to.contains('*') {
            envelope.message.payload = Value::Null;
        }
        Ok(Self { envelope, text })
    }

    pub fn for_target(&self, target: &str) -> Result<std::borrow::Cow<'_, Self>> {
        if self.envelope.to == target {
            return Ok(std::borrow::Cow::Borrowed(self));
        }
        if !self.envelope.to.contains('*') {
            return Err("recipient changed during token acquisition".into());
        }
        let mut envelope = self.envelope.clone();
        envelope.to = target.into();
        let text = json(&envelope)?;
        if text.len() > MAX_CONTROL_BYTES {
            return Err("expanded control message exceeds 64 KiB".into());
        }
        Ok(std::borrow::Cow::Owned(Self { envelope, text }))
    }
    pub fn acquire(&self) -> String {
        self.wrap(r#"{"auth":"acquire","id":"#, &self.envelope.id)
    }
    pub fn delivery(&self, token: &str) -> String {
        self.wrap(r#"{"auth":"delivery","token":"#, token)
    }
    fn wrap(&self, prefix: &str, value: &str) -> String {
        let mut frame = String::with_capacity(self.text.len() + prefix.len() + value.len() + 16);
        frame.push_str(prefix);
        frame.push_str(&serde_json::to_string(value).expect("JSON string"));
        frame.push_str(r#","envelope":"#);
        frame.push_str(&self.text);
        frame.push('}');
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aos_core::{observation::Trace, tokens::Frame};
    use serde_json::json;

    fn peer() -> Peer {
        Peer {
            alias: "/observer".into(),
            namespace: "/remote".into(),
            instance: "client".into(),
            remote_alias: "/mounted".into(),
        }
    }

    fn header() -> Envelope {
        let actor = json!({"address":"/local/item","id":"source:1"});
        serde_json::from_value(json!({
            "from":actor, "id":"quote\"\\雪", "to":"/observer/sink", "to_id":"client:1",
            "trace":Trace::send("id","source:1",None),"correlation":"雪","causation":"cause",
            "message":{"type":"_observation","payload":{"source":actor, "signal":"state",
                "watch":"a","sequence":2,"request":"q","provenance":"actor"}}
        }))
        .unwrap()
    }

    #[test]
    fn shared_state_matches_normal_encoding_and_both_token_frames() {
        let record = Arc::new(json!({"type":"state.changed","payload":{"set":{
            "雪":["\"record\":{}\n",null, {"address":"/local/item"}],
            "$serde_json::private::RawValue":"literal"
        }}}));
        let mut records = StateRecords::default();
        let start = records.encode(record.clone()).unwrap().0.as_ptr();
        let encoded = records.encode(record.clone()).unwrap();
        assert_eq!(encoded.0.as_ptr(), start);
        let mut full = header();
        full.message.payload["record"] = (*record).clone();
        assert_eq!(
            control_size(&header(), Some(encoded)).unwrap(),
            json(&full).unwrap().len()
        );
        let expected = aos_core::wire::encode(full, &peer(), "/local").unwrap();
        let frame = OutboundFrame::translate(header(), &peer(), "/local", Some(encoded)).unwrap();
        assert_eq!(frame.text.len(), json(&expected).unwrap().len());
        assert_eq!(
            serde_json::from_str::<Envelope>(&frame.text).unwrap(),
            expected
        );
        let Frame::Acquire { id, envelope } = serde_json::from_str(&frame.acquire()).unwrap()
        else {
            panic!()
        };
        assert_eq!(id, expected.id);
        assert_eq!(envelope, expected);
        let Frame::Delivery { token, envelope } =
            serde_json::from_str(&frame.delivery("a\"b")).unwrap()
        else {
            panic!()
        };
        assert_eq!(token, "a\"b");
        assert_eq!(envelope, expected);
        assert!(frame.for_target("/remote/other").is_err());

        let bytes = MAX_CONTROL_BYTES - frame.text.len();
        let mut expanded = peer();
        expanded.remote_alias.push_str(&"x".repeat(bytes / 2 + 1));
        assert!(OutboundFrame::translate(header(), &expanded, "/local", Some(encoded)).is_err());
    }

    #[test]
    fn wildcard_delivery_retains_the_original_payload_and_checks_expansion() {
        let mut e = header();
        e.to_id = None;
        e.to = "/observer/*".into();
        e.message.kind = "work".into();
        e.message.payload = json!({"opaque":"雪"});
        let frame = OutboundFrame::translate(e.clone(), &peer(), "/local", None).unwrap();
        let delivery = frame.for_target("/remote/worker").unwrap();
        let actual: Envelope = serde_json::from_str(&delivery.text).unwrap();
        assert_eq!(actual.to, "/remote/worker");
        assert_eq!(actual.message.payload, e.message.payload);
        assert!(frame.for_target(&"x".repeat(MAX_CONTROL_BYTES)).is_err());
    }
}
