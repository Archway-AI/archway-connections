"use client";

import { useCallback, useState, type ComponentProps, type ReactNode } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@archwayai/ui/ui";
import { MAX_AUDIT_REASON_CHARS } from "../../lib/cdp-types.ts";
import {
  errorText,
  READ_ONLY_NOTE,
  validateAuditReason,
} from "../../lib/cdp-write-client.ts";

/** Shared form pieces for the Studio write pages. */

export function ErrorAlert({ message }: { readonly message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3 py-2 text-xs text-ds-danger"
    >
      {message}
    </div>
  );
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  readonly label: string;
  readonly htmlFor: string;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={htmlFor} className="text-xs font-medium text-ds-foreground">
        {label}
      </Label>
      {children}
      {hint ? <p className="text-[0.6875rem] text-ds-muted">{hint}</p> : null}
      {error ? (
        <p role="alert" className="text-[0.6875rem] text-ds-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextArea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      {...props}
      className={`aui-mono w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-xs text-ds-foreground outline-none focus-visible:ring-2 focus-visible:ring-ds-accent ${className ?? ""}`}
    />
  );
}

export function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <select
      {...props}
      className={`h-9 w-full rounded-ds-sm border border-ds-line bg-ds-card px-2 text-xs text-ds-foreground outline-none focus-visible:ring-2 focus-visible:ring-ds-accent ${className ?? ""}`}
    />
  );
}

export function ReadOnlyBanner({ canWrite, loading }: { readonly canWrite: boolean; readonly loading: boolean }) {
  if (canWrite || loading) return null;
  return (
    <p
      role="status"
      className="rounded-ds-sm border border-ds-line bg-ds-subtle px-3 py-2 text-xs text-ds-muted"
    >
      {READ_ONLY_NOTE}
    </p>
  );
}

/** A button that is disabled with an explanation for read-only principals. */
export function WriteButton({
  canWrite,
  disabled,
  title,
  ...props
}: ComponentProps<typeof Button> & { readonly canWrite: boolean }) {
  return (
    <Button
      {...props}
      disabled={disabled === true || !canWrite}
      title={!canWrite ? READ_ONLY_NOTE : title}
    />
  );
}

export function ReasonField({
  id,
  value,
  onChange,
  disabled,
}: {
  readonly id: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly disabled?: boolean;
}) {
  return (
    <Field
      label="Audit reason (required)"
      htmlFor={id}
      hint={`Recorded in the audit log. 1 to ${MAX_AUDIT_REASON_CHARS} characters.`}
    >
      <Input
        id={id}
        value={value}
        maxLength={MAX_AUDIT_REASON_CHARS}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
      />
    </Field>
  );
}

export interface ActionState {
  readonly pending: boolean;
  readonly error: string | null;
  readonly run: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  readonly clear: () => void;
}

/** Runs one async action at a time, with pending and error state. */
export function useAction(): ActionState {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setPending(true);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError(errorText(err));
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { pending, error, run, clear };
}

export function Modal({
  open,
  onClose,
  title,
  description,
  wide,
  children,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string | undefined;
  readonly wide?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className={`max-h-[88vh] overflow-y-auto ${wide ? "max-w-3xl" : "max-w-lg"}`}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description ?? title}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** Confirmation for destructive or state-changing actions, optionally with a mandatory audit reason. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  destructive,
  requireReason,
  onConfirm,
  children,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly destructive?: boolean;
  readonly requireReason?: boolean;
  readonly onConfirm: (reason: string) => Promise<void>;
  readonly children?: ReactNode;
}) {
  const action = useAction();
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);

  const close = () => {
    setReason("");
    setReasonError(null);
    action.clear();
    onClose();
  };

  const submit = async () => {
    if (requireReason) {
      const problem = validateAuditReason(reason);
      if (problem) {
        setReasonError(problem);
        return;
      }
    }
    setReasonError(null);
    const done = await action.run(async () => {
      await onConfirm(reason.trim());
      return true;
    });
    if (done) close();
  };

  return (
    <Modal open={open} onClose={close} title={title} description={description}>
      <div className="space-y-3">
        <p className="text-xs text-ds-muted">{description}</p>
        {children}
        {requireReason ? (
          <>
            <ReasonField id="confirm-reason" value={reason} onChange={setReason} disabled={action.pending} />
            {reasonError ? (
              <p role="alert" className="text-[0.6875rem] text-ds-danger">
                {reasonError}
              </p>
            ) : null}
          </>
        ) : null}
        <ErrorAlert message={action.error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" type="button" onClick={close} disabled={action.pending}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            size="sm"
            type="button"
            onClick={() => void submit()}
            disabled={action.pending}
          >
            {action.pending ? "Working…" : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function describeJson(value: unknown, max = 80): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Parses text as JSON when it parses, otherwise keeps the string. */
export function parseLooseValue(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function bodyRowIssues(body: Readonly<Record<string, unknown>> | null): readonly { readonly row: number; readonly message: string }[] {
  const raw = body?.["errors"];
  if (!Array.isArray(raw)) return [];
  const out: { row: number; message: string }[] = [];
  for (const item of raw as unknown[]) {
    if (isPlainRecord(item) && typeof item["message"] === "string") {
      out.push({ row: typeof item["row"] === "number" ? item["row"] : 0, message: item["message"] });
    }
  }
  return out;
}
