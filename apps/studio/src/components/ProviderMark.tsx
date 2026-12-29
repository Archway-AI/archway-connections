import { Box, Database, Server, Webhook } from "lucide-react";
import { ConnectConnectorIcon } from "@archwayai/ui/connect";

const providerByKind: Readonly<Record<string, string>> = {
  engine: "shopify",
  shopify_engine: "shopify",
  meta_capi: "meta",
  ga4_mp: "googleanalytics",
  ga4: "googleanalytics",
  tiktok_events: "tiktok",
  bigquery_sink: "bigquery",
  pinterest_capi: "pinterest",
  pinterest_ads: "pinterest",
  snap_capi: "snapchat",
};

export function ProviderMark({ kind, compact = false }: { readonly kind: string; readonly compact?: boolean }) {
  const Icon = kind === "pixel" ? Box : kind === "http" ? Server : kind === "reverse_etl" ? Database :
    kind === "webhook" ? Webhook : null;
  if (Icon) return <span aria-hidden className={compact ? "inline-flex shrink-0" :
    "inline-grid size-[30px] shrink-0 place-items-center rounded-ds-sm border border-ds-line"}>
    <Icon className="size-4" />
  </span>;
  const slug = providerByKind[kind] ?? kind.replace(/^connector_/, "");
  return <ConnectConnectorIcon slug={slug} category="external_mcp" className={compact ? "size-4 shrink-0 border-0 bg-transparent" : "size-[30px] shrink-0"} />;
}

export function ProviderName({ kind, name, description }: {
  readonly kind: string;
  readonly name: string;
  readonly description: string;
}) {
  return <span className="flex min-w-0 items-center gap-3">
    <ProviderMark kind={kind} />
    <span className="min-w-0 break-words">
      <span className="block font-medium">{name}</span>
      <span className="block text-[13px] font-normal text-ds-muted">{description}</span>
    </span>
  </span>;
}
