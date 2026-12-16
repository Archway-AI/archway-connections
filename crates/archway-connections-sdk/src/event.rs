use crate::Error;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::time::SystemTime;

pub type Properties = Map<String, Value>;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsentScope {
    Unknown,
    Denied,
    Analytics,
    Marketing,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
    Test,
    Preview,
    #[default]
    Production,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Identity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Common {
    pub idempotency_key: Option<String>,
    pub occurred_at: Option<SystemTime>,
    pub consent: Option<ConsentScope>,
    pub identity: Identity,
    pub traits: Properties,
    pub context: Properties,
    pub properties: Properties,
}

#[derive(Clone, Debug)]
pub struct TrackEvent {
    pub name: String,
    pub common: Common,
}

impl TrackEvent {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct IdentifyEvent {
    pub common: Common,
}

impl IdentifyEvent {
    pub fn new(user_id: impl Into<String>) -> Self {
        Self {
            common: Common {
                identity: Identity {
                    user_id: Some(user_id.into()),
                    ..Identity::default()
                },
                ..Common::default()
            },
        }
    }
}

#[derive(Clone, Debug)]
pub struct GroupEvent {
    pub group_id: String,
    pub common: Common,
}

impl GroupEvent {
    pub fn new(group_id: impl Into<String>) -> Self {
        Self {
            group_id: group_id.into(),
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct PageEvent {
    pub name: String,
    pub common: Common,
}

impl PageEvent {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub enum Event {
    Track(TrackEvent),
    Identify(IdentifyEvent),
    Group(GroupEvent),
    Page(PageEvent),
}

struct EventParts {
    kind: &'static str,
    name: String,
    common: Common,
}

#[derive(Serialize)]
struct Consent {
    scope: ConsentScope,
}

#[derive(Serialize)]
pub(crate) struct Envelope {
    protocol_version: &'static str,
    event_id: String,
    #[serde(rename = "type")]
    kind: &'static str,
    event_name: String,
    occurred_at: String,
    source: &'static str,
    environment: Environment,
    identity: Identity,
    #[serde(skip_serializing_if = "Map::is_empty")]
    traits: Properties,
    #[serde(skip_serializing_if = "Map::is_empty")]
    context: Properties,
    #[serde(skip_serializing_if = "Option::is_none")]
    consent: Option<Consent>,
    properties: Properties,
}

impl Event {
    pub(crate) fn freeze(self, environment: Environment) -> Result<Envelope, Error> {
        let EventParts { kind, name, common } = match self {
            Self::Track(e) => EventParts {
                kind: "track",
                name: e.name,
                common: e.common,
            },
            Self::Identify(e) => {
                if e.common
                    .identity
                    .user_id
                    .as_deref()
                    .is_none_or(|s| s.trim().is_empty())
                {
                    return Err(Error::InvalidEvent);
                }
                EventParts {
                    kind: "identify",
                    name: "identify".into(),
                    common: e.common,
                }
            }
            Self::Group(mut e) => {
                if e.group_id.trim().is_empty() || e.group_id.len() > 128 {
                    return Err(Error::InvalidEvent);
                }
                e.common
                    .properties
                    .insert("group_id".into(), e.group_id.into());
                EventParts {
                    kind: "group",
                    name: "group".into(),
                    common: e.common,
                }
            }
            Self::Page(mut e) => {
                if e.name.chars().count() > 256 {
                    return Err(Error::InvalidEvent);
                }
                e.common.properties.insert("name".into(), e.name.into());
                EventParts {
                    kind: "page",
                    name: "page_view".into(),
                    common: e.common,
                }
            }
        };
        if name.len() > 128
            || !name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || !name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            || common.idempotency_key.as_deref() == Some("")
            || [
                &common.identity.user_id,
                &common.identity.session_id,
                &common.identity.instance_id,
            ]
            .into_iter()
            .flatten()
            .any(|id| id.encode_utf16().count() > 128)
        {
            return Err(Error::InvalidEvent);
        }
        let id = match common.idempotency_key {
            Some(key) => event_id(&key),
            None => {
                let mut nonce = [0; 32];
                getrandom::fill(&mut nonce).map_err(|_| Error::EntropyUnavailable)?;
                format!("{:x}", Sha256::digest(nonce))
            }
        };
        let occurred_at: DateTime<Utc> = common.occurred_at.unwrap_or_else(SystemTime::now).into();
        Ok(Envelope {
            protocol_version: "archway.event.v1",
            event_id: id,
            kind,
            event_name: name,
            occurred_at: occurred_at.to_rfc3339_opts(SecondsFormat::Millis, true),
            source: "server",
            environment,
            identity: common.identity,
            traits: common.traits,
            context: common.context,
            consent: common.consent.map(|scope| Consent { scope }),
            properties: common.properties,
        })
    }
}

/// SHA-256 of the exact UTF-8 bytes of a caller-supplied idempotency key.
pub fn event_id(idempotency_key: &str) -> String {
    format!("{:x}", Sha256::digest(idempotency_key.as_bytes()))
}

pub(crate) struct FrozenEvent {
    pub(crate) id: String,
    pub(crate) json: Vec<u8>,
}

impl Envelope {
    pub(crate) fn encode(self) -> Result<FrozenEvent, Error> {
        let json = serde_json::to_vec(&self).map_err(|_| Error::InvalidEvent)?;
        Ok(FrozenEvent {
            id: self.event_id,
            json,
        })
    }
}

/// A canonical batch with IDs and timestamps assigned before serialization.
#[derive(Serialize)]
pub struct BatchPayload {
    events: Vec<Envelope>,
}

impl BatchPayload {
    pub fn new(
        events: impl IntoIterator<Item = Event>,
        environment: Environment,
    ) -> Result<Self, Error> {
        let mut frozen = Vec::new();
        for event in events {
            if frozen.len() >= crate::MAX_BATCH_EVENTS {
                return Err(Error::InvalidEvent);
            }
            frozen.push(event.freeze(environment)?);
        }
        if frozen.is_empty() {
            return Err(Error::InvalidEvent);
        }
        let batch = Self { events: frozen };
        if serde_json::to_vec(&batch)
            .map_err(|_| Error::InvalidEvent)?
            .len()
            > crate::MAX_BATCH_BYTES
        {
            return Err(Error::InvalidEvent);
        }
        Ok(batch)
    }
}
