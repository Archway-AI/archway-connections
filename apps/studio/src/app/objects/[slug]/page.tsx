"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { PageActions } from "@archwayai/ui/frame";
import { EmptyState } from "@archwayai/ui/ui";
import { useStudio } from "../../../components/StudioProvider.tsx";
import type { ObjectTypeRecord, ObjectTypesResponse } from "../../../lib/cdp-types.ts";
import { useStudioWriteAccess } from "../../../lib/cdp-write-client.ts";
import { ErrorAlert } from "../../audiences/write-ui.tsx";
import { ObjectRecordsPanel } from "../ObjectRecordsPanel.tsx";

type RecordTypeState =
  | { kind: "loading" | "missing" | "disabled" | "failed" }
  | { kind: "ready"; type: ObjectTypeRecord };

export default function RecordsPage() {
  const { slug } = useParams<{ slug: string }>();
  return <Records slug={slug} key={slug} />;
}

function Records({ slug }: { readonly slug: string }) {
  const { fetchJson } = useStudio();
  const access = useStudioWriteAccess();
  const [state, setState] = useState<RecordTypeState>({ kind: "loading" });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<ObjectTypesResponse>("/api/studio/objects", controller.signal).then((response) => {
      if (controller.signal.aborted) return;
      const type = response.types.find((item) => item.slug === slug);
      if (response.cdpDisabled) setState({ kind: "disabled" });
      else if (type) setState({ kind: "ready", type });
      else setState({ kind: "missing" });
    }).catch(() => {
      if (!controller.signal.aborted) setState({ kind: "failed" });
    });
    return () => controller.abort();
  }, [fetchJson, revision, slug]);

  if (state.kind === "ready") {
    return (
      <>
        <ErrorAlert message={access.error} />
        <ObjectRecordsPanel type={state.type} canWrite={access.canWrite} accessLoading={access.loading} accessError={access.error} />
      </>
    );
  }

  return (
    <>
      <PageActions title="Records" back={{ label: "Record types", href: "/objects" }} />
      {state.kind === "loading" && <p role="status">Loading record type…</p>}
      {state.kind === "missing" && <EmptyState title="Record type not found" />}
      {state.kind === "disabled" && <EmptyState title="Record types are turned off"
        description="Ask your workspace administrator to turn on people features to use record types and linked records." />}
      {state.kind === "failed" && <EmptyState title="Could not load this record type" role="alert"
        primaryLabel="Try again" onPrimary={() => {
          setState({ kind: "loading" });
          setRevision((value) => value + 1);
        }} />}
    </>
  );
}
