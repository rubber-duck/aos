//! Negotiated side-channel contracts. Payloads travel on binary transports.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Discovery schemas describe the portable contract; native adapters still
/// validate supported formats and enforce authority at opening/transfer.
pub fn format_schema() -> Value {
    serde_json::json!({"oneOf":[
        {"type":"object","additionalProperties":false,"required":["media","codec","sampleFormat","sampleRate","channels","layout"],"properties":{
            "media":{"const":"audio"},"codec":{"const":"pcm"},
            "sampleFormat":{"enum":["s16le","f32le"]},"sampleRate":{"type":"integer","minimum":8000,"maximum":192000},
            "channels":{"type":"integer","minimum":1,"maximum":32},"layout":{"const":"interleaved"},
            "parameters":{"type":["object","null"],"maxProperties":0}
        }},
        {"type":"object","additionalProperties":false,"required":["media","codec","channels"],"properties":{
            "media":{"const":"audio"},"codec":{"const":"opus"},"sampleRate":{"const":48000},
            "channels":{"type":"integer","minimum":1,"maximum":2},"parameters":{"type":["object","null"],"maxProperties":0}
        }}
    ]})
}
pub fn contract_schema() -> Value {
    serde_json::json!({"oneOf":[
        {"type":"object","additionalProperties":false,"required":["kind","ordered","reliability","maxMessageBytes","queue"],"properties":{
            "kind":{"const":"data"},"ordered":{"type":"boolean"},"reliability":{"enum":["reliable","best-effort"]},
            "maxMessageBytes":{"type":"integer","minimum":1,"maximum":32768},
            "queue":{"type":"object","additionalProperties":false,"required":["maxMessages","maxBytes","overflow"],"properties":{
                "maxMessages":{"type":"integer","minimum":1,"maximum":4096},"maxBytes":{"type":"integer","minimum":1,"maximum":16777216},
                "overflow":{"enum":["backpressure","reject","drop-oldest","drop-newest"],"description":"Reliable channels require backpressure or reject"}
            }}
        }},
        {"type":"object","additionalProperties":false,"required":["kind","format","queue"],"properties":{
            "kind":{"const":"media"},"format":format_schema(),
            "queue":{"type":"object","additionalProperties":false,"required":["maxFrames","maxBytes","maxBufferedDurationMs"],"properties":{
                "maxFrames":{"type":"integer","minimum":1,"maximum":4096},"maxBytes":{"type":"integer","minimum":1,"maximum":16777216},
                "maxBufferedDurationMs":{"type":"integer","minimum":1,"maximum":10000}
            }}
        }}
    ]})
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Contract {
    Data {
        ordered: bool,
        reliability: Reliability,
        #[serde(rename = "maxMessageBytes")]
        max_message_bytes: usize,
        queue: DataQueue,
    },
    Media {
        format: Format,
        queue: MediaQueue,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Reliability {
    Reliable,
    BestEffort,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Overflow {
    Backpressure,
    Reject,
    DropOldest,
    DropNewest,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataQueue {
    pub max_messages: usize,
    pub max_bytes: usize,
    pub overflow: Overflow,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaQueue {
    pub max_frames: usize,
    pub max_bytes: usize,
    pub max_buffered_duration_ms: u64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Format {
    pub media: String,
    pub codec: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_format: Option<String>,
    pub channels: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<String>,
    #[serde(default)]
    pub parameters: Value,
}
impl Format {
    pub fn validate(&self) -> Result<(), String> {
        if self.media != "audio" || self.channels == 0 || self.channels > 32 {
            return Err("unsupported media/channel configuration".into());
        }
        if !self.parameters.is_null() && !self.parameters.as_object().is_some_and(|p| p.is_empty())
        {
            return Err("unsupported codec parameters".into());
        }
        match self.codec.as_str() {
            "pcm"
                if matches!(self.sample_format.as_deref(), Some("f32le" | "s16le"))
                    && self.layout.as_deref() == Some("interleaved")
                    && self
                        .sample_rate
                        .is_some_and(|r| (8000..=192000).contains(&r)) => {}
            "opus"
                if self.channels <= 2
                    && self.sample_rate.is_none_or(|r| r == 48000)
                    && self.sample_format.is_none()
                    && self.layout.is_none()
                    && (self.parameters.is_null()
                        || self.parameters.as_object().is_some_and(|p| p.is_empty())) => {}
            _ => return Err("unsupported audio format or codec parameters".into()),
        }
        Ok(())
    }
    pub fn opus(channels: u16) -> Self {
        Self {
            media: "audio".into(),
            codec: "opus".into(),
            channels,
            sample_rate: None,
            sample_format: None,
            layout: None,
            parameters: serde_json::json!({}),
        }
    }
}
impl Contract {
    pub fn validate(&self) -> Result<(), String> {
        let (count, bytes) = self.limits();
        if count == 0 || count > 4096 || bytes == 0 || bytes > 16 * 1024 * 1024 {
            return Err("invalid queue bounds".into());
        }
        match self {
            Self::Data {
                reliability,
                max_message_bytes,
                queue,
                ..
            } => {
                if *max_message_bytes == 0
                    || *max_message_bytes > bytes
                    || *max_message_bytes > 32768
                {
                    return Err("invalid message size (maximum 32768)".into());
                }
                if *reliability == Reliability::Reliable
                    && matches!(queue.overflow, Overflow::DropOldest | Overflow::DropNewest)
                {
                    return Err("reliable channels cannot drop accepted data".into());
                }
            }
            Self::Media { format, queue } => {
                format.validate()?;
                if queue.max_buffered_duration_ms == 0 || queue.max_buffered_duration_ms > 10000 {
                    return Err("invalid media duration bound".into());
                }
            }
        }
        Ok(())
    }
    pub fn limits(&self) -> (usize, usize) {
        match self {
            Self::Data { queue, .. } => (queue.max_messages, queue.max_bytes),
            Self::Media { queue, .. } => (queue.max_frames, queue.max_bytes),
        }
    }
    pub fn overflow(&self) -> Overflow {
        match self {
            Self::Data { queue, .. } => queue.overflow,
            Self::Media { .. } => Overflow::DropOldest,
        }
    }
    pub fn opus(channels: u16) -> Self {
        Self::Media {
            format: Format::opus(channels),
            queue: MediaQueue {
                max_frames: 10,
                max_bytes: 65536,
                max_buffered_duration_ms: 200,
            },
        }
    }
}

/// Binary framing v1: magic, timestamp, duration (u64::MAX means absent), keyframe,
/// then unmodified payload. Integers are little endian; timestamps are track-relative.
#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub timestamp_us: u64,
    pub duration_us: Option<u64>,
    pub keyframe: bool,
    pub data: Vec<u8>,
}
impl Frame {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(21 + self.data.len());
        out.extend_from_slice(b"AOS1");
        out.extend_from_slice(&self.timestamp_us.to_le_bytes());
        out.extend_from_slice(&self.duration_us.unwrap_or(u64::MAX).to_le_bytes());
        out.push(u8::from(self.keyframe));
        out.extend_from_slice(&self.data);
        out
    }
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 21 || &bytes[..4] != b"AOS1" || bytes[20] > 1 {
            return Err("invalid media frame".into());
        }
        let timestamp_us = u64::from_le_bytes(bytes[4..12].try_into().unwrap());
        let duration = u64::from_le_bytes(bytes[12..20].try_into().unwrap());
        Ok(Self {
            timestamp_us,
            duration_us: (duration != u64::MAX).then_some(duration),
            keyframe: bytes[20] == 1,
            data: bytes[21..].to_vec(),
        })
    }
}
