import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { useEffect, useState } from "react";
import { getActiveOidcSession } from "./oidc-session.ts";

export type ConsoleFrameState = ConsoleFrame | "loading" | "unavailable" | "none";

function withConsoleAddress(frame: ConsoleFrame, consoleUrl: string): ConsoleFrame {
  const at = (path: string) => `${consoleUrl}${path}`;
  const { home, stores, attention, people, orgSettings, mySettings } = frame.links;
  return {
    ...frame,
    links: {
      home: at(home),
      stores: at(stores),
      attention: at(attention),
      people: people === null ? null : at(people),
      orgSettings: orgSettings === null ? null : at(orgSettings),
      mySettings: at(mySettings),
    },
  };
}

async function loadConsoleFrame(): Promise<ConsoleFrame | "unavailable"> {
  const accessToken = getActiveOidcSession()?.accessToken;
  if (!accessToken) return "unavailable";
  try {
    const response = await fetch("/api/console/frame", {
      headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    const { frame, consoleUrl } = (await response.json()) as {
      readonly frame?: ConsoleFrame | null;
      readonly consoleUrl?: string | null;
    };
    return response.ok && frame && consoleUrl
      ? withConsoleAddress(frame, consoleUrl)
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function useConsoleFrame(signedInUntil: number | null): ConsoleFrameState {
  const [read, setRead] = useState<ConsoleFrame | "unavailable">();
  useEffect(() => {
    if (signedInUntil === null) return;
    let current = true;
    void loadConsoleFrame().then((next) => {
      if (current) setRead(next);
    });
    return () => {
      current = false;
    };
  }, [signedInUntil]);
  return signedInUntil === null ? "none" : (read ?? "loading");
}
