"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@archwayai/ui/ui";
import { formatCount } from "../../lib/format.ts";
import { isDraftSql, type DraftSql } from "../../lib/sync-draft.ts";
import type { QueryChange } from "../../lib/types.ts";

export type QueryProposal = { query_sql: string };

export function ModelProposal({ current, restore, disabled, submit }: {
  current: string;
  restore?: string;
  disabled: boolean;
  submit: (proposal: QueryProposal) => void;
}) {
  const [sql, setSql] = useState(restore ?? current);
  const query = sql.trim();
  const valid = isDraftSql(sql) && query !== current;

  function propose(event: FormEvent) {
    event.preventDefault();
    if (!disabled && valid) submit({ query_sql: query });
  }

  return (
    <form className="min-w-0 space-y-2" onSubmit={propose}>
      {restore && <p role="status">The previous SQL is ready to review. The current query stays active until approval.</p>}
      <label className="block space-y-1 font-medium text-ds-foreground">
        <span className="text-[13px]">Proposed SQL</span>
        <textarea className="block w-full text-sm rounded-ds-sm border border-ds-line bg-ds-card p-3 font-normal"
          value={sql} onChange={event => setSql(event.target.value)} rows={6} maxLength={16384} required
          autoComplete="off" spellCheck={false} autoCapitalize="off" disabled={disabled} />
      </label>
      <p>List the columns from one table. Use <code className="aui-mono">AS</code> to keep the same output names.
        Change only optional fields. Keep the table, row keys, customer matches, email addresses, consent and filters unchanged.</p>
      <p>Use unquoted names. You can apply <code className="aui-mono">UPPER</code>, <code className="aui-mono">LOWER</code> or <code className="aui-mono">TRIM</code> to a column with an alias. Leave out wildcards, comments, joins, secrets and personal data.</p>
      <p>Submitting compares both queries in the test warehouse. It sends no profiles and keeps the checkpoint. Another operator must approve this change before a run can use it.</p>
      <Button type="submit" variant="ink" size="sm" disabled={disabled || !valid}>Submit draft</Button>
    </form>
  );
}

export function QueryReview({ change, sql, disabled, inspect, restore }: {
  change: QueryChange;
  sql?: DraftSql;
  disabled: boolean;
  inspect?: () => void;
  restore?: (previous: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <p className="font-semibold text-ds-foreground">Model SQL at submission</p>
      <dl className="flex flex-wrap gap-x-4 gap-y-1 [&_div]:flex [&_div]:gap-1">
        {([["Rows", change.rows], ["Changed", change.changed], ["Held by consent", change.held]] as const).map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd className="aui-num font-semibold text-ds-foreground">{formatCount(value)}</dd>
          </div>
        ))}
      </dl>
      <p>Changed rows differ between the two queries. Held rows include everyone without marketing consent, even when unchanged. This comparison queues no deliveries.</p>
      {inspect && !sql && <Button size="sm" variant="secondary" disabled={disabled} onClick={inspect}>Review SQL</Button>}
      {sql && (
        <>
          {([["Previous SQL", sql.before_sql], ["Proposed SQL", sql.after_sql]] as const).map(([name, text]) => (
            <section key={name} aria-label={name} className="min-w-0 space-y-1">
              <h4 className="font-semibold text-ds-foreground">{name}</h4>
              <pre className="aui-mono min-h-24 whitespace-pre-wrap wrap-anywhere rounded-ds-sm border border-ds-line p-3 text-ds-foreground">{text}</pre>
            </section>
          ))}
          {restore && (
            <Button size="sm" variant="secondary" disabled={disabled} onClick={() => restore(sql.before_sql)}>
              Propose previous SQL
            </Button>
          )}
        </>
      )}
    </div>
  );
}
