export const impactLabels = {
  checkpoint_rows: "Checkpoint rows",
  runs: "Runs",
  drafts: "Schedule drafts",
  triggers: "Custom run requests",
};

export const impactFields = Object.keys(impactLabels) as (keyof typeof impactLabels)[];

export const blockerMessages = {
  pause_required: "Pause the sync and its test destination.",
  active_run: "Wait for the current run to finish.",
  unsettled_deliveries: "Settle outstanding deliveries in Destinations.",
  dependent_syncs: "Remove dependencies on this sync.",
  pending_drafts: "Resolve pending schedule drafts.",
  queued_runs: "Resolve queued custom runs.",
  route_changed: "Check the source and its test destination.",
};

interface DeletionTarget {
  sync_id: string;
  revision: string;
  impact: Record<keyof typeof impactLabels, number>;
}

export interface DeletionReview extends DeletionTarget {
  sync_revision: string;
  can_delete: boolean;
  blockers: (keyof typeof blockerMessages)[];
}

export interface DeletionReceipt extends DeletionTarget {
  deleted: true;
}
