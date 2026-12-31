"use client";

import { ChevronDown, TriangleAlert, LockKeyhole } from "lucide-react";
import { useCallback, useState, type ComponentProps, type ReactNode } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@archwayai/ui/ui";
import { MAX_AUDIT_REASON_CHARS } from "../../lib/cdp-types.ts";
import {
  errorText,
  StudioWriteError,
  READ_ONLY_NOTE,
  validateAuditReason,
} from "../../lib/cdp-write-client.ts";
import { shouldShowReadOnlyBanner } from "../../lib/studio-ui-helpers.ts";

/** Shared form pieces for the Studio write pages. */

export function ErrorAlert({ message, code }: { readonly message: string | null; readonly code?: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="text-sm text-ds-foreground py-2 before:content-['⚠_']"
    >
      {message}
      {code && <details><summary>For developers</summary><code>{code}</code></details>}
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
      <Label htmlFor={htmlFor} className="block text-[13px] font-medium text-ds-foreground">
        {label}
      </Label>
      {children}
      {hint ? <p className="pt-1 text-[13px]! leading-[18px] text-ds-dim!">{hint}</p> : null}
      {error ? (
        <p role="alert" className="text-[0.6875rem] text-ds-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextArea({ className, plain, ...props }: ComponentProps<"textarea"> & { readonly plain?: boolean }) {
  return (
    <textarea
      {...props}
      className={`${plain ? "text-sm" : "aui-mono text-xs"} w-full resize-none rounded-ds-sm border border-ds-line-strong bg-ds-card px-3 py-2 text-ds-foreground outline-none focus-visible:ring-2 focus-visible:ring-ds-accent ${className ?? ""}`}
    />
  );
}

export function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <span className="relative block min-w-0">
      <select
        {...props}
        className={`h-9 w-full appearance-none rounded-ds-sm border border-ds-line-strong bg-ds-card pl-2 pr-7 text-sm text-ds-foreground outline-none focus-visible:ring-2 focus-visible:ring-ds-accent ${className ?? ""}`}
      />
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-ds-muted" />
    </span>
  );
}

export function ReadOnlyBanner({
  canWrite,
  loading,
  error,
}: {
  readonly canWrite: boolean;
  readonly loading: boolean;
  readonly error?: string | null;
}) {
  if (!shouldShowReadOnlyBanner({ canWrite, loading, error })) return null;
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
  label = "Reason",
  id,
  value,
  onChange,
  disabled,
}: {
  readonly label?: string;
  readonly id: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly disabled?: boolean;
}) {
  return (
    <Field
      label={label}
      htmlFor={id}
      hint={`Recorded in the audit log. 1 to ${MAX_AUDIT_REASON_CHARS} characters.`}
    >
      <Input
        id={id}
        className="focus-visible:outline-none! focus-visible:ring-1! focus-visible:ring-offset-0!"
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
  readonly code: string | null;
  readonly pending: boolean;
  readonly error: string | null;
  readonly run: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  readonly clear: () => void;
}

/** Runs one async action at a time, with pending and error state. */
export function useAction(): ActionState {
  const [code, setCode] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setPending(true);
    setCode(null);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setCode(err instanceof StudioWriteError ? err.code : null);
      setError(errorText(err));
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { pending, error, code, run, clear };
}

export function Modal({
  open,
  onClose,
  title,
  description,
  wide,
  width,
  banner,
  children,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string | undefined;
  readonly width?: string;
  readonly banner?: string | undefined;
  readonly wide?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className={`max-h-[88vh] overflow-y-auto ${width ?? (wide ? "max-w-3xl" : "max-w-lg")}`}>
        {banner && (
          <div className="mx-[calc(-1*var(--aui-dialog-pad))] mt-[calc(-1*var(--aui-dialog-pad))] mb-3 border-b border-ds-line bg-ds-subtle px-[var(--aui-dialog-pad)] py-2.5 text-[13px] text-ds-muted">
            {banner}
          </div>
        )}
        <DialogHeader>
          <DialogTitle className="pr-8 break-words">{title}</DialogTitle>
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
  cancelLabel = "Cancel",
  destructive,
  requireReason,
  reasonLabel = "Reason",
  blocked = false,
  blockedLabel,
  width,
  onConfirm,
  children,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly requireReason?: boolean;
  readonly reasonLabel?: string;
  readonly blocked?: boolean;
  readonly blockedLabel?: string;
  readonly width?: string;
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
    if (blocked || action.pending) return;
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
    <Modal
      width={width ?? (blocked ? "max-w-[568px]" : destructive || (requireReason && !children) ? "max-w-[480px]" : "max-w-[560px]")}
      banner={blocked ? blockedLabel : undefined}
      open={open}
      onClose={close}
      title={title}
      description={description}
    >
      <div className="space-y-3">
        {children}
        {requireReason ? (
          <>
            <ReasonField label={reasonLabel} id="confirm-reason" value={reason} onChange={setReason} disabled={action.pending} />
            {reasonError ? (
              <p role="alert" className="text-[0.6875rem] text-ds-danger">
                {reasonError}
              </p>
            ) : null}
          </>
        ) : null}
        {blocked && action.error ? (
          <p role="alert" className="flex items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-4 py-3 text-sm font-medium">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-ds-warning" />{action.error}
          </p>
        ) : <ErrorAlert code={action.code} message={action.error} />}
        <DialogFooter>
          <Button variant="secondary" size="sm" type="button" onClick={close} disabled={action.pending}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            size="sm"
            type="button"
            onClick={() => void submit()}
            disabled={action.pending || blocked}
          >
            {blocked && <LockKeyhole aria-hidden="true" className="size-3.5" />}{action.pending ? "Working…" : confirmLabel}
          </Button>
        </DialogFooter>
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

export { bodyRowIssues } from "../../lib/cdp-types";
