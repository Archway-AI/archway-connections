import { allowsIdentityLinking, sanitizeIdentityId, toMinor } from "@archwayai/connections-spec";
import type { ConsentScope } from "@archwayai/connections-spec";
import { canonicalJson } from "../retl/runner.ts";
import { sha256Hex } from "../secrets.ts";
import { discountCodes } from "./discount-codes.ts";
import { engineEventFrom } from "./engine.ts";
import type { WebhookProvider } from "./providers.ts";

type Obj = Record<string, unknown>;
type Mapped = {
  key: string;
  name: string;
  properties: Obj;
  userId?: string;
  traits?: Obj;
  context?: Obj;
  capMarketing?: boolean;
};

const object = (v: unknown): Obj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Obj : undefined;
const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const id = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) ? String(v) : text(v);
const currency = (v: unknown) => {
  const code = text(v)?.toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : undefined;
};
const minor = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function channelConsent(value: unknown) {
  const state = text(object(value)?.state)?.toLowerCase();
  if (state === "subscribed") return "subscribed";
  if (state === "unsubscribed" || state === "not_subscribed" || state === "redacted") return "unsubscribed";
  return "unknown";
}

function shopify(topic: string, p: Obj, at: string): Mapped | undefined {
  const resourceId = id(p.id);
  if (!resourceId || (p.topic !== undefined && p.topic !== topic)) return;
  // Shopify signs only the body. Check the resource type independently of the topic and
  // derive keys from signed IDs/revisions. Neither the topic nor delivery UUID is evidence.
  const gid = text(p.admin_graphql_api_id);
  if (gid) {
    const resource = gid.match(/^gid:\/\/shopify\/(Order|Checkout|Refund|Customer)\/([^/?]+)$/);
    if (!resource || resource[2] !== resourceId || !topic.startsWith(resource[1]!.toLowerCase() + "s/")) return;
  }
  // The signed revision clock has second precision. Preserve distinct edits within the same second.
  const revision = () => sha256Hex(canonicalJson(p));
  const refund = Array.isArray(p.transactions) && id(p.order_id);
  const order = p.order_number !== undefined || p.financial_status !== undefined || gid?.startsWith("gid://shopify/Order/");
  const checkout = !order && (text(p.token) || gid?.startsWith("gid://shopify/Checkout/"));
  const customer = object(p.customer);
  const buyer = { userId: id(customer?.id) ?? id(p.customer_id), traits: { email: text(p.email) ?? text(customer?.email) } };
  if (topic === "refunds/create") {
    if (!refund || order || checkout) return;
    // Reuse the engine's all-legs-settled, single-currency validation. Only import the verified money fields.
    const result = engineEventFrom(topic, p, new Date(at));
    if (!result || !("event" in result)) return;
    const properties = object(object(result.event)?.properties);
    if (!properties || !minor(properties.value_minor)) return;
    return { ...buyer, key: "refund:" + resourceId, name: "refund", properties };
  }
  if (refund) return;
  if (topic === "customers/create" || topic === "customers/update") {
    if (order || checkout || p.order_id !== undefined || p.line_items !== undefined ||
        !(p.email || p.phone || p.email_marketing_consent || p.sms_marketing_consent || gid)) return;
    const email = channelConsent(p.email_marketing_consent);
    const sms = channelConsent(p.sms_marketing_consent);
    return {
      key: `customer:${resourceId}:${revision()}`, name: "identify", userId: resourceId,
      traits: { email: text(p.email), phone: text(p.phone), first_name: text(p.first_name), last_name: text(p.last_name) },
      properties: { email_marketing_consent: email, sms_marketing_consent: sms },
      capMarketing: email !== "subscribed" || sms !== "subscribed",
    };
  }
  const paid = topic === "orders/create" || topic === "orders/paid";
  const started = topic === "checkouts/create" || topic === "checkouts/update";
  if (!(paid && order) && !(started && checkout)) return;
  const code = currency(p.currency);
  const subtotal = p.current_subtotal_price ?? p.subtotal_price;
  const value = code && toMinor(text(subtotal), code);
  if ((paid || subtotal !== undefined) && !minor(value)) return;
  const items: Obj[] = [];
  if (p.line_items !== undefined && !Array.isArray(p.line_items)) return;
  for (const line of Array.isArray(p.line_items) ? p.line_items : []) {
    const l = object(line);
    const itemId = id(l?.product_id) ?? id(l?.variant_id) ?? id(l?.id) ?? text(l?.sku);
    if (!l || !itemId || !minor(l.quantity) || l.quantity === 0) return;
    const price = code && toMinor(text(l.price), code);
    if (l.price !== undefined && !minor(price)) return;
    items.push({ item_id: itemId, variant_id: id(l.variant_id), quantity: l.quantity, sku: text(l.sku),
      price_minor: price, name: text(l.title) ?? text(l.name) });
  }
  const total = code && toMinor(text(p.current_total_price ?? p.total_price), code);
  const money = {
    currency: code, value_minor: value, subtotal_minor: value, items,
    ...(minor(total) ? { order_total_minor: total } : {}),
  };
  return paid
    ? { ...buyer, key: "order:" + resourceId, name: "purchase", properties: { ...money, order_id: resourceId, ...discountCodes(p) } }
    : { ...buyer, key: `checkout:${resourceId}:${revision()}`, name: "checkout_started", properties: { ...money, checkout_id: resourceId } };
}

function stripe(p: Obj): Mapped | "ignored" | undefined {
  const key = id(p.id);
  const data = object(p.data);
  const record = object(data?.object);
  const objectId = id(record?.id);
  if (!key || !record || !objectId) return;
  const customer = object(record.customer);
  const common = {
    key, userId: id(customer?.id) ?? id(record.customer),
    traits: { email: text(record.customer_email) ?? text(object(record.customer_details)?.email) ?? text(customer?.email) },
  };
  if (p.type === "customer.subscription.updated" || p.type === "customer.subscription.deleted") {
    return { ...common, name: p.type.endsWith("deleted") ? "subscription_cancelled" : "subscription_updated",
      properties: { subscription_id: objectId, status: text(record.status) } };
  }
  const code = currency(record.currency);
  if (!code) return;
  // A charge is a cumulative snapshot. Only individual settled refunds drive the ledger.
  if (p.type === "charge.refunded") {
    if (record.object !== "charge" || !minor(record.amount_refunded)) return;
    return "ignored";
  }
  const payment = id(object(record.payment_intent)?.id) ?? id(record.payment_intent);
  const order = id(object(record.metadata)?.order_id) ?? payment;
  if (p.type === "refund.created" || p.type === "refund.updated" || p.type === "charge.refund.updated") {
    if (record.object !== "refund" || !minor(record.amount) || record.amount === 0) return;
    if (typeof record.status === "string" && ["pending", "requires_action", "failed", "canceled"].includes(record.status)) return "ignored";
    const orderId = order ?? id(object(record.charge)?.id) ?? id(record.charge);
    if (!orderId || record.status !== "succeeded") return;
    // Creation and subsequent updates use distinct event IDs for the same refund.
    return { ...common, key: "refund:" + objectId, name: "refund",
      properties: { currency: code, order_id: orderId, refund_id: objectId, value_minor: record.amount, refund_minor: record.amount } };
  }
  const properties = { currency: code, order_id: order ?? objectId };
  if (p.type !== "checkout.session.completed" && p.type !== "invoice.paid") return;
  const amount = p.type === "invoice.paid" ? record.amount_paid : record.amount_total;
  if (!minor(amount)) return;
  return { ...common, name: "purchase", properties: {
    ...properties, value_minor: amount, ...(p.type === "checkout.session.completed" ? { order_total_minor: amount } : {}),
  } };
}

function helpdesk(p: Obj): Mapped | undefined {
  const key = id(p.event_id);
  const ticket = object(p.ticket) ?? p;
  const ticketId = id(ticket.id) ?? id(p.ticket_id);
  const action = text(p.event)?.replace(/^ticket[._]/, "");
  const status = text(ticket.status)?.toLowerCase();
  if (!key || !ticketId || !action || !["created", "updated", "solved"].includes(action)) return;
  const resolved = action === "solved" || status === "solved" || status === "closed";
  return {
    key, name: resolved ? "support_ticket_resolved" : "support_ticket_created",
    userId: id(ticket.requester_id) ?? id(object(ticket.requester)?.id),
    properties: { ticket_id: ticketId, status, action },
  };
}

function postback(p: Obj): Mapped | undefined {
  const key = id(p.event_id);
  const event = text(p.event)?.toLowerCase().replaceAll(/[-_]/g, "");
  if (!key || (event !== "install" && event !== "reengagement")) return;
  return {
    key, name: event === "install" ? "application_installed" : "campaign_attributed",
    userId: id(p.customer_user_id),
    context: {
      campaign: { name: text(p.campaign), source: text(p.media_source), medium: text(p.medium) },
      device: { id: id(p.device_id) },
    },
    properties: { campaign_id: id(p.campaign_id), ad_group_id: id(p.ad_group_id) },
  };
}

export function mapWebhook(
  kind: WebhookProvider, topic: string, payload: Obj, occurredAt: string, sourceId: string, scope: ConsentScope,
) {
  let mapped: Mapped | "ignored" | undefined;
  switch (kind) {
    case "shopify": mapped = shopify(topic, payload, occurredAt); break;
    case "stripe": mapped = stripe(payload); break;
    case "gorgias":
    case "zendesk": mapped = helpdesk(payload); break;
    default: mapped = postback(payload);
  }
  if (!mapped || mapped === "ignored") return mapped;
  // Only an explicitly mapped customer_user_id on a postback belongs to the workspace's ID space.
  // Filter placeholder identities before adding the prefix, so "guest" cannot become a real person.
  const local = kind === "shopify" || kind === "stripe" || kind === "zendesk" || kind === "gorgias";
  const userId = sanitizeIdentityId(mapped.userId);
  const properties: Obj = { ...mapped.properties, provider: kind };
  if (local && userId) properties.customer_id = userId;
  if (!allowsIdentityLinking(scope)) {
    for (const key of ["refund_id", "ticket_id", "subscription_id"]) delete properties[key];
  }
  // A channel choice can restrict this event. It cannot grant general ad consent or withdraw other channels.
  return {
    scope: mapped.capMarketing && scope === "marketing" ? "analytics" as const : scope,
    event: {
      event_id: sha256Hex(JSON.stringify([kind, sourceId, mapped.key])),
      event_name: mapped.name, type: mapped.name === "identify" ? "identify" : "track",
      source: "server", build: "webhook-" + kind, occurred_at: occurredAt,
      identity: { user_id: local && userId ? `${kind}:${sourceId}:${userId}` : userId },
      traits: mapped.traits, context: mapped.context, properties,
    },
  };
}
