// A per-run HTTP receiver for the Studio rehearsal. Its only readback path is JSON:API.
import { once } from "node:events";
import { createServer } from "node:http";

const syntheticId = /^(?:ac1-[0-9a-f-]{36}-)?(?:web-[12]|wh-(?:[1-9]\d?|10[01])|bq-[12])$/;
const links = { next: null, prev: null };

export async function startReceiver(cleanup) {
  const profiles = new Map();
  const metrics = new Map();
  const events = new Map();
  let failure;

  function read(path, query) {
    if (path === "/api/accounts") {
      return { data: [{ type: "account", id: "Fixture1", attributes: { test_account: true } }], links };
    }
    if (path === "/api/flows") return { data: [], links };
    const filter = query.get("filter") ?? "";
    if (path === "/api/profiles") {
      const match = /^any\(external_id,(\[.*\])\)$/.exec(filter);
      if (!match) return;
      const ids = JSON.parse(match[1]);
      if (!ids.every(id => typeof id === "string" && syntheticId.test(id))) return;
      return { data: ids.map(id => profiles.get(id)).filter(Boolean), links };
    }
    if (path === "/api/events" && query.get("include") === "metric") {
      const match = /^equals\(profile_id,"([a-zA-Z0-9]+)"\)$/.exec(filter);
      if (!match) return;
      const data = [...events.values()].filter(row => row.relationships.profile.data.id === match[1]);
      const ids = new Set(data.map(row => row.relationships.metric.data.id));
      return { data, included: [...metrics.values()].filter(metric => ids.has(metric.id)), links };
    }
  }

  function store(path, data) {
    const event = path === "/api/events";
    const attrs = data?.attributes;
    const profile = event ? attrs?.profile?.data : data;
    if (profile?.type !== "profile" || !profile.attributes) return;
    const { external_id, first_name, email } = profile.attributes;
    if (typeof external_id !== "string" || !syntheticId.test(external_id) ||
        (email !== undefined && (typeof email !== "string" || !email.endsWith("@example.test"))) ||
        (first_name !== undefined && typeof first_name !== "string") || "subscriptions" in profile.attributes) return;

    const name = attrs.metric?.data?.attributes?.name;
    const timestamp = Math.floor(Date.parse(attrs.time) / 1000);
    const key = JSON.stringify([external_id, name, attrs.unique_id]);
    if (event) {
      if (data.type !== "event" || attrs.metric?.data?.type !== "metric" || typeof name !== "string" || !name ||
          typeof attrs.unique_id !== "string" || !attrs.unique_id || !Number.isFinite(timestamp) ||
          !attrs.properties || typeof attrs.properties !== "object" || Array.isArray(attrs.properties)) return;
      if (events.has(key)) return [202];
    }
    const existing = profiles.get(external_id);
    const row = existing ?? { type: "profile", id: "P" + (profiles.size + 1), attributes: { external_id, first_name: null } };
    if (first_name !== undefined) row.attributes.first_name = first_name;
    const { last_name, location, properties } = profile.attributes;
    if (last_name !== undefined) row.attributes.last_name = last_name;
    if (location !== undefined) row.attributes.location = location;
    if (properties !== undefined) row.attributes.properties = { ...row.attributes.properties, ...properties };
    profiles.set(external_id, row);
    if (!event) return [existing ? 200 : 201, { data: row }];

    const metric = metrics.get(name) ?? { type: "metric", id: "M" + (metrics.size + 1), attributes: { name } };
    metrics.set(name, metric);
    events.set(key, {
      type: "event", id: "E" + (events.size + 1),
      attributes: { timestamp, event_properties: attrs.properties },
      relationships: {
        profile: { data: { type: "profile", id: row.id } },
        metric: { data: { type: "metric", id: metric.id } },
      },
    });
    return [202];
  }

  const server = createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/vnd.api+json" }).end(JSON.stringify(body));
    const unavailable = () => send(503, { errors: [{ title: "Unavailable" }] });
    if (req.headers.authorization !== "Klaviyo-API-Key fixture-only") return send(401);
    if (req.headers.revision !== "2026-10-15") return send(400);
    try {
      const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET") {
        const result = read(pathname, searchParams);
        return result ? send(200, result) : send(400);
      }
      if (req.method !== "POST" || !["/api/events", "/api/profile-import"].includes(pathname)) return send(404);
      if (req.headers["content-type"] !== "application/vnd.api+json") return send(415);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 64 * 1024) return send(413);
      }
      const mode = failure;
      failure = undefined;
      if (mode === "before") return unavailable();
      const result = store(pathname, JSON.parse(body).data);
      if (!result) return send(400);
      if (mode === "after") return unavailable();
      return send(...result);
    } catch {
      return send(400);
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.defer(() => server[Symbol.asyncDispose]());
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    failOnce(mode) {
      if (failure || !["before", "after"].includes(mode)) throw new Error("Invalid receiver failure mode");
      failure = mode;
    },
  };
}
