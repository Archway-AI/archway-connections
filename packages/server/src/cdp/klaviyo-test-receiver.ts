import { z } from "zod";

export type Channel = "email" | "sms";
export type Action = "subscribe" | "unsubscribe";
export type Provider = "subscribed" | "unsubscribed" | "never_subscribed" | "suppressed" | "unknown";

const field = { email: "email", sms: "phone_number" } as const;
const mediaType = "application/vnd.api+json";
const headers = { accept: mediaType, revision: "2026-10-15" };
const marketing = z.object({
  consent: z.enum(["SUBSCRIBED", "UNSUBSCRIBED", "NEVER_SUBSCRIBED"]),
  suppression: z.array(z.unknown()).optional(),
  list_suppressions: z.array(z.unknown()).optional(),
});
const response = z.object({
  data: z.tuple([z.object({
    type: z.literal("profile"),
    id: z.string().min(1),
    links: z.object({ self: z.url() }),
    attributes: z.object({
      email: z.string().nullish(),
      phone_number: z.string().nullish(),
      subscriptions: z.object({
        email: z.object({ marketing: marketing.extend({ can_receive_email_marketing: z.boolean() }) }).optional(),
        sms: z.object({ marketing: marketing.extend({ can_receive_sms_marketing: z.boolean() }) }).optional(),
      }),
    }),
  })]),
  // Only a complete single page can establish that the lookup is unambiguous.
  links: z.object({ self: z.url(), next: z.null().optional(), prev: z.null().optional() }),
});

export function testReceiver(origin: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || URL.parse(origin)?.origin !== origin) return;
  return {
    async lookup(channel: Channel, address: string): Promise<{ status: Provider; id?: string }> {
      const unavailable = { status: "unknown" } as const;
      const url = new URL("/api/profiles", origin);
      url.searchParams.set("filter", `equals(${field[channel]},"${address}")`);
      url.searchParams.set("additional-fields[profile]", "subscriptions");
      try {
        const result = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(3000) });
        if (result.status !== 200) {
          await result.body?.cancel();
          return unavailable;
        }
        const parsed = response.safeParse(await result.json());
        if (!parsed.success) return unavailable;
        const { id, attributes } = parsed.data.data[0];
        const status = attributes.subscriptions[channel]?.marketing;
        if (!status || attributes[field[channel]] !== address || (channel === "email" && !status.suppression)) return unavailable;
        if (status.suppression?.length || status.list_suppressions?.length) return { id, status: "suppressed" };
        return { id, status: status.consent.toLowerCase() as Provider };
      } catch {
        return unavailable;
      }
    },

    async submit(channel: Channel, address: string, action: Action) {
      const subscribe = action === "subscribe";
      const type = `profile-subscription-bulk-${subscribe ? "create" : "delete"}-job`;
      const attributes = {
        [field[channel]]: address,
        subscriptions: { [channel]: { marketing: { consent: subscribe ? "SUBSCRIBED" : "UNSUBSCRIBED" } } },
      };
      const profiles = { data: [{ type: "profile", attributes }] };
      try {
        const result = await fetch(`${origin}/api/${type}s`, {
          method: "POST", headers: { ...headers, "content-type": mediaType },
          body: JSON.stringify({ data: { type, attributes: { profiles } } }),
          redirect: "error", signal: AbortSignal.timeout(3000),
        });
        await result.body?.cancel();
        return result.status === 202;
      } catch {
        return false;
      }
    },
  };
}

export type Receiver = NonNullable<ReturnType<typeof testReceiver>>;
