import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return NextResponse.json(
    { ready: true },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
