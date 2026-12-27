import { handleCdpCsvExport } from "../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

const EXPORT_QUERY_KEYS = ["channel", "reason", "source", "since", "until"] as const;

export async function GET(request: Request): Promise<Response> {
  const incoming = new URL(request.url).searchParams;
  const query = Object.fromEntries(EXPORT_QUERY_KEYS.map((key) => [key, incoming.get(key)]));
  return handleCdpCsvExport(request, "/cdp/suppressions/export.csv", query, {
    filename: "suppressions.csv",
  });
}
