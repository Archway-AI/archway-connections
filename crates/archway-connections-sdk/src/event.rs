use crate::Error;
use crate::money::{MAX_SAFE_MINOR_UNITS, to_minor};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::time::SystemTime;

pub const LIBRARY_NAME: &str = "archway-connections-sdk";
pub const LIBRARY_VERSION: &str = env!("CARGO_PKG_VERSION");

pub type Properties = Map<String, Value>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsentScope {
    Unknown,
    Denied,
    Analytics,
    Marketing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PurposeState {
    Granted,
    Denied,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ConsentBlock {
    pub scope: ConsentScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub analytics_storage: Option<PurposeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ad_storage: Option<PurposeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ad_user_data: Option<PurposeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ad_personalization: Option<PurposeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpc: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

impl ConsentBlock {
    pub fn new(scope: ConsentScope) -> Self {
        Self {
            scope,
            policy_revision: None,
            analytics_storage: None,
            ad_storage: None,
            ad_user_data: None,
            ad_personalization: None,
            gpc: None,
            region: None,
        }
    }

    pub(crate) fn validate(&self) -> Result<(), Error> {
        if self
            .policy_revision
            .as_deref()
            .is_some_and(|rev| rev.encode_utf16().count() > 128)
        {
            return Err(Error::InvalidEvent);
        }
        if self
            .region
            .as_deref()
            .is_some_and(|region| region.encode_utf16().count() > 16)
        {
            return Err(Error::InvalidEvent);
        }
        Ok(())
    }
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
    pub event_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub occurred_at: Option<SystemTime>,
    pub consent: Option<ConsentScope>,
    pub consent_block: Option<ConsentBlock>,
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
pub struct ScreenEvent {
    pub name: Option<String>,
    pub category: Option<String>,
    pub common: Common,
}

impl ScreenEvent {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: Some(name.into()),
            category: None,
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct AliasEvent {
    pub previous_id: String,
    pub common: Common,
}

impl AliasEvent {
    pub fn new(previous_id: impl Into<String>) -> Self {
        Self {
            previous_id: previous_id.into(),
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ConsentEvent {
    pub consent: ConsentBlock,
    pub common: Common,
}

impl ConsentEvent {
    pub fn new(consent: ConsentBlock) -> Self {
        Self {
            consent,
            common: Common::default(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct OrderItem {
    pub item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantity: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_minor: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

#[derive(Clone, Debug)]
pub struct OrderEvent {
    pub order_id: String,
    pub currency: String,
    pub value_minor: Option<i64>,
    pub total: Option<String>,
    pub items: Vec<OrderItem>,
    pub coupon: Option<String>,
    pub shipping_minor: Option<i64>,
    pub tax_minor: Option<i64>,
    pub common: Common,
}

impl OrderEvent {
    pub fn from_minor(
        order_id: impl Into<String>,
        currency: impl Into<String>,
        value_minor: i64,
    ) -> Self {
        Self {
            order_id: order_id.into(),
            currency: currency.into(),
            value_minor: Some(value_minor),
            total: None,
            items: Vec::new(),
            coupon: None,
            shipping_minor: None,
            tax_minor: None,
            common: Common::default(),
        }
    }

    pub fn from_total(
        order_id: impl Into<String>,
        currency: impl Into<String>,
        total: impl Into<String>,
    ) -> Self {
        Self {
            order_id: order_id.into(),
            currency: currency.into(),
            value_minor: None,
            total: Some(total.into()),
            items: Vec::new(),
            coupon: None,
            shipping_minor: None,
            tax_minor: None,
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
    Screen(ScreenEvent),
    Alias(AliasEvent),
    Consent(ConsentEvent),
    Order(OrderEvent),
}

struct EventParts {
    kind: &'static str,
    name: String,
    common: Common,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    build: Option<String>,
    identity: Identity,
    #[serde(skip_serializing_if = "Map::is_empty")]
    traits: Properties,
    #[serde(skip_serializing_if = "Map::is_empty")]
    context: Properties,
    #[serde(skip_serializing_if = "Option::is_none")]
    consent: Option<ConsentBlock>,
    properties: Properties,
}

pub fn is_valid_event_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (8..=128).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

impl Event {
    pub(crate) fn freeze(
        self,
        environment: Environment,
        build: Option<&str>,
        default_consent: Option<&ConsentBlock>,
    ) -> Result<Envelope, Error> {
        let EventParts {
            kind,
            name,
            mut common,
        } = match self {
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
            Self::Screen(mut e) => {
                if let Some(name) = e.name {
                    if name.chars().count() > 256 {
                        return Err(Error::InvalidEvent);
                    }
                    e.common.properties.insert("name".into(), name.into());
                }
                if let Some(category) = e.category {
                    if category.chars().count() > 256 {
                        return Err(Error::InvalidEvent);
                    }
                    e.common
                        .properties
                        .insert("category".into(), category.into());
                }
                EventParts {
                    kind: "screen",
                    name: "screen_view".into(),
                    common: e.common,
                }
            }
            Self::Alias(mut e) => {
                let prev = e.previous_id.trim();
                if prev.is_empty() || prev.encode_utf16().count() > 128 {
                    return Err(Error::InvalidEvent);
                }
                e.common
                    .properties
                    .insert("previous_id".into(), prev.into());
                EventParts {
                    kind: "alias",
                    name: "alias".into(),
                    common: e.common,
                }
            }
            Self::Consent(mut e) => {
                e.common.consent_block = Some(e.consent);
                EventParts {
                    kind: "consent",
                    name: "consent_updated".into(),
                    common: e.common,
                }
            }
            Self::Order(mut e) => {
                let order_id = e.order_id.trim().to_owned();
                if order_id.is_empty() || order_id.encode_utf16().count() > 128 {
                    return Err(Error::InvalidEvent);
                }
                let currency = e.currency.trim().to_ascii_uppercase();
                if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
                    return Err(Error::InvalidEvent);
                }
                let value_minor = match (e.value_minor, e.total.as_deref()) {
                    (Some(minor), _) if (0..=MAX_SAFE_MINOR_UNITS).contains(&minor) => minor,
                    (Some(_), _) => return Err(Error::InvalidEvent),
                    (None, Some(total)) => {
                        let parsed = to_minor(total, &currency).ok_or(Error::InvalidEvent)?;
                        if parsed < 0 {
                            return Err(Error::InvalidEvent);
                        }
                        parsed
                    }
                    (None, None) => return Err(Error::InvalidEvent),
                };
                if e.common.event_id.is_none() && e.common.idempotency_key.is_none() {
                    let derived = format!("purchase_{order_id}");
                    if !is_valid_event_id(&derived) {
                        return Err(Error::InvalidEvent);
                    }
                    e.common.event_id = Some(derived);
                }
                e.common
                    .properties
                    .insert("order_id".into(), order_id.into());
                e.common
                    .properties
                    .insert("currency".into(), currency.into());
                e.common
                    .properties
                    .insert("value_minor".into(), value_minor.into());
                if !e.items.is_empty() {
                    let items_val =
                        serde_json::to_value(&e.items).map_err(|_| Error::InvalidEvent)?;
                    e.common.properties.insert("items".into(), items_val);
                }
                if let Some(coupon) = e.coupon {
                    e.common.properties.insert("coupon".into(), coupon.into());
                }
                if let Some(shipping) = e.shipping_minor {
                    if !(0..=MAX_SAFE_MINOR_UNITS).contains(&shipping) {
                        return Err(Error::InvalidEvent);
                    }
                    e.common
                        .properties
                        .insert("shipping_minor".into(), shipping.into());
                }
                if let Some(tax) = e.tax_minor {
                    if !(0..=MAX_SAFE_MINOR_UNITS).contains(&tax) {
                        return Err(Error::InvalidEvent);
                    }
                    e.common.properties.insert("tax_minor".into(), tax.into());
                }
                EventParts {
                    kind: "track",
                    name: "purchase".into(),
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

        let id = if let Some(explicit) = common.event_id {
            if !is_valid_event_id(&explicit) {
                return Err(Error::InvalidEvent);
            }
            explicit
        } else if let Some(key) = common.idempotency_key {
            event_id(&key)
        } else {
            let mut nonce = [0; 32];
            getrandom::fill(&mut nonce).map_err(|_| Error::EntropyUnavailable)?;
            format!("{:x}", Sha256::digest(nonce))
        };

        if common.context.get("library").is_none_or(Value::is_null) {
            common.context.insert(
                "library".to_owned(),
                json!({ "name": LIBRARY_NAME, "version": LIBRARY_VERSION }),
            );
        }

        let consent = common
            .consent_block
            .or_else(|| common.consent.map(ConsentBlock::new))
            .or_else(|| default_consent.cloned());
        if let Some(ref block) = consent {
            block.validate()?;
        }
        if build.is_some_and(|b| b.encode_utf16().count() > 128) {
            return Err(Error::InvalidConfig);
        }

        let occurred_at: DateTime<Utc> = common.occurred_at.unwrap_or_else(SystemTime::now).into();
        Ok(Envelope {
            protocol_version: "archway.event.v1",
            event_id: id,
            kind,
            event_name: name,
            occurred_at: occurred_at.to_rfc3339_opts(SecondsFormat::Millis, true),
            source: "server",
            environment,
            build: build.map(str::to_owned),
            identity: common.identity,
            traits: common.traits,
            context: common.context,
            consent,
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
            frozen.push(event.freeze(environment, None, None)?);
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
