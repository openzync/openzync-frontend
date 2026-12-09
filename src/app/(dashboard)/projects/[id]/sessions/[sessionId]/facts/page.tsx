"use client";

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import { apiErrorMessage, get, post, ApiError } from "@/lib/api-client";
import { formatDate } from "@/lib/utils";
import { useProject } from "@/stores/project-context";
import { toast } from "sonner";
import { EmptyState } from "@/components/shared/empty-state";
import { ErrorState } from "@/components/shared/error-state";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton, TableSkeleton } from "@/components/shared/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/shared/table";
import { SortableHead } from "@/components/shared/sortable-head";
import { useSortQuery } from "@/hooks/use-sort-query";

interface FactRow {
  id: string;
  content: string;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  confidence: number;
  created_at: string;
  valid_from: string | null;
  valid_to: string | null;
  invalid_at: string | null;
}

interface FactsResponse {
  data: FactRow[];
  next_cursor: string | null;
  has_more: boolean;
}

interface FactHistoryEvent {
  id: string;
  old_fact_id: string | null;
  new_fact_id: string | null;
  // Known: "superseded" | "retracted" | "llm_invalidated" | "time_expired".
  // Plain string so future backend kinds render instead of breaking.
  kind: string;
  reason: string | null;
  at_time: string;
  source_episode_id: string | null;
}

interface FactChain {
  facts: FactRow[]; // ordered oldest -> newest (created_at asc)
  transitions: FactHistoryEvent[]; // all lineage transitions among chain facts, at_time asc
  truncated: boolean;
}

interface FactHistoryResponse {
  fact: FactRow;
  events: FactHistoryEvent[];
  chain?: FactChain | null;
}

function confidenceVariant(score: number): "success" | "warning" | "error" {
  if (score >= 0.8) return "success";
  if (score >= 0.5) return "warning";
  return "error";
}

const KIND_BADGE: Record<string, { label: string; variant: "warning" | "error" | "default" }> = {
  superseded: { label: "Superseded", variant: "warning" },
  retracted: { label: "Retracted", variant: "error" },
  llm_invalidated: { label: "Invalidated", variant: "error" },
  time_expired: { label: "Expired", variant: "default" },
};

function kindVariant(kind: string): "warning" | "error" | "default" {
  return KIND_BADGE[kind]?.variant ?? "default";
}

function kindLabel(kind: string): string {
  return KIND_BADGE[kind]?.label ?? kind;
}

export default function SessionFactsPage() {
  // Sort state lives in the URL via useSortQuery — needs a Suspense
  // boundary during prerender.
  return (
    <Suspense fallback={null}>
      <SessionFactsInner />
    </Suspense>
  );
}

// Backend whitelist for session facts (default created_at/desc).
const FACT_SORT_FIELDS = ["created_at", "confidence", "subject"] as const;

function SessionFactsInner() {
  const params = useParams();
  const sessionId = params.sessionId as string;
  const { project } = useProject();
  const projectId = project?.id;

  const [facts, setFacts] = useState<FactRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // Retract state
  const [retractTarget, setRetractTarget] = useState<FactRow | null>(null);
  const [retractReason, setRetractReason] = useState("");
  const [retracting, setRetracting] = useState(false);

  // History state
  const [historyTarget, setHistoryTarget] = useState<FactRow | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyData, setHistoryData] = useState<FactHistoryResponse | null>(null);
  // Mirrors historyTarget so async continuations can check the CURRENT target
  // (state in a closure is stale by the time a slow fetch resolves).
  const historyTargetRef = useRef<FactRow | null>(null);

  // Server-side sort, URL-synced. Sort changes reload from page 1
  // (backend cursors encode their sort and fail closed on mismatch).
  const { sortBy, sortDir, onSort, withSort } = useSortQuery({
    defaultSort: { sortBy: "created_at", sortDir: "desc" },
    allowedFields: FACT_SORT_FIELDS,
    timestampFields: ["created_at"],
  });

  // Monotonic run id — a slow response from a previous sort/filter must not
  // overwrite rows from the latest load (mirrors the openHistory guard below).
  const loadFactsRunRef = useRef(0);

  const loadFacts = useCallback(
    async (showSpinner = true) => {
      if (!projectId) return;
      const runId = ++loadFactsRunRef.current;
      if (showSpinner) setLoading(true);
      setError("");
      try {
        const params = withSort(new URLSearchParams({ limit: "50" }));
        const json = await get<FactsResponse>(
          `/v1/projects/${projectId}/sessions/${sessionId}/facts?${params}`,
        );
        if (loadFactsRunRef.current !== runId) return;
        setFacts(json.data ?? []);
        setCursor(json.next_cursor ?? null);
        setHasMore(json.has_more ?? false);
      } catch (err) {
        if (loadFactsRunRef.current !== runId) return;
        setError(err instanceof ApiError ? err.message : "Failed to load facts");
        setFacts([]);
      } finally {
        if (loadFactsRunRef.current === runId && showSpinner) setLoading(false);
      }
    },
    [projectId, sessionId, withSort],
  );

  useEffect(() => {
    loadFacts();
  }, [loadFacts]);

  async function loadMore() {
    if (!projectId || !cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = withSort(new URLSearchParams({ limit: "50" }));
      params.set("cursor", cursor);
      const json = await get<FactsResponse>(
        `/v1/projects/${projectId}/sessions/${sessionId}/facts?${params}`,
      );
      setFacts((prev) => [...prev, ...(json.data ?? [])]);
      setCursor(json.next_cursor ?? null);
      setHasMore(json.has_more ?? false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Failed to load more facts");
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleRetract() {
    if (!retractTarget || !projectId) return;
    setRetracting(true);
    try {
      await post(`/v1/projects/${projectId}/facts/${retractTarget.id}/retract`, {
        reason: retractReason.trim() || null,
      });
      toast.success("Fact retracted");
      setRetractTarget(null);
      setRetractReason("");
      await loadFacts(false);
    } catch (err) {
      toast.error(apiErrorMessage(err, "Failed to retract fact"));
    } finally {
      setRetracting(false);
    }
  }

  function cancelRetract() {
    setRetractTarget(null);
    setRetractReason("");
  }

  async function openHistory(fact: FactRow) {
    if (!projectId) return;
    historyTargetRef.current = fact;
    setHistoryTarget(fact);
    setHistoryLoading(true);
    setHistoryError("");
    setHistoryData(null);
    try {
      const json = await get<FactHistoryResponse>(
        `/v1/projects/${projectId}/facts/${fact.id}/history`,
      );
      // Discard stale responses: a newer open/close may have retargeted the
      // dialog while this fetch was in flight.
      if (historyTargetRef.current?.id !== fact.id) return;
      setHistoryData(json);
    } catch (err) {
      if (historyTargetRef.current?.id !== fact.id) return;
      setHistoryError(apiErrorMessage(err, "Failed to load fact history"));
    } finally {
      setHistoryLoading(false);
    }
  }

  function closeHistory() {
    historyTargetRef.current = null;
    setHistoryTarget(null);
    setHistoryData(null);
    setHistoryError("");
  }

  // Chain timeline data, tolerant of a stale backend without `chain`:
  // fall back to the clicked fact alone (legacy events become its outgoing
  // transitions) — no transitions are invented. Backend chain.facts is
  // created_at asc; render newest-first (copy reversed, never mutate).
  const factsToShow = historyData?.chain?.facts?.length
    ? [...historyData.chain.facts].reverse()
    : historyTarget
      ? [historyTarget]
      : [];
  const transitionsToShow =
    historyData?.chain?.transitions ?? historyData?.events ?? [];

  return (
    <div>
      {loading ? (
        <TableSkeleton rows={5} cols={3} colWidths={["w-48", "w-32", "w-16"]} standalone />
      ) : error ? (
        <ErrorState message={error} onRetry={() => window.location.reload()} />
      ) : facts.length === 0 ? (
        <EmptyState icon={FileText} title="No facts extracted yet"
          description="Facts will appear here once the session is processed." />
      ) : (
        <div className="card-base overflow-hidden">
          <Table storageKey="facts">
            <TableHeader>
              <TableHead>Content</TableHead>
              <SortableHead field="subject" sortBy={sortBy} sortDir={sortDir} onSort={onSort}>Triple</SortableHead>
              <SortableHead field="confidence" sortBy={sortBy} sortDir={sortDir} onSort={onSort} align="center">Confidence</SortableHead>
              <SortableHead field="created_at" sortBy={sortBy} sortDir={sortDir} onSort={onSort} align="right">Extracted</SortableHead>
              <TableHead align="right">Actions</TableHead>
            </TableHeader>
            <TableBody>
              {facts.map((fact) => (
                <TableRow key={fact.id}>
                  <TableCell className="text-sm text-surface-200 max-w-xs truncate">{fact.content}</TableCell>
                  <TableCell className="text-sm text-surface-400">
                    {fact.subject && fact.predicate && fact.object
                      ? `${fact.subject} → ${fact.predicate} → ${fact.object}`
                      : "—"}
                  </TableCell>
                  <TableCell align="center">
                    <Badge variant={confidenceVariant(fact.confidence)} size="sm">
                      {(fact.confidence * 100).toFixed(0)}%
                    </Badge>
                  </TableCell>
                  <TableCell align="right" className="text-sm text-surface-400 whitespace-nowrap">
                    {formatDate(fact.created_at)}
                  </TableCell>
                  <TableCell align="right" className="whitespace-nowrap">
                    <div className="flex justify-end gap-2">
                      <Button variant="ghost" size="sm" onClick={() => openHistory(fact)}>
                        History
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setRetractTarget(fact);
                          setRetractReason("");
                        }}
                      >
                        Retract
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {hasMore && (
            <div className="flex justify-center py-4 border-t border-surface-800">
              <Button variant="secondary" size="sm" onClick={loadMore} loading={loadingMore}>
                Load More
              </Button>
            </div>
          )}
        </div>
      )}

      {/* ── Retract confirm dialog ─────────────────────────────────────────── */}
      <ConfirmDialog
        open={!!retractTarget}
        title="Retract fact"
        message={
          retractTarget
            ? `Are you sure you want to retract "${retractTarget.content}"? It will be removed from the facts list.`
            : ""
        }
        confirmLabel="Retract"
        variant="danger"
        loading={retracting}
        onConfirm={handleRetract}
        onCancel={cancelRetract}
      >
        <div className="mt-4">
          <label htmlFor="retract-reason" className="block text-sm font-medium text-surface-300 mb-1.5">
            Reason (optional)
          </label>
          <input
            id="retract-reason"
            type="text"
            value={retractReason}
            onChange={(e) => setRetractReason(e.target.value)}
            placeholder="Reason (optional)"
            className="input-base w-full"
            disabled={retracting}
          />
        </div>
      </ConfirmDialog>

      {/* ── History dialog ─────────────────────────────────────────────────── */}
      <Dialog
        open={!!historyTarget}
        onOpenChange={(open) => {
          if (!open) closeHistory();
        }}
        title="Fact history"
        size="lg"
      >
        {historyTarget && (
          <div className="space-y-4">
            {historyLoading ? (
              <div className="space-y-3">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ) : historyError ? (
              <ErrorState
                message={historyError}
                onRetry={() => openHistory(historyTarget)}
              />
            ) : (
              <>
                <div className="space-y-3">
                  {factsToShow.map((fact) => {
                    const isClicked = fact.id === historyTarget.id;
                    const outgoing = transitionsToShow.filter(
                      (ev) => ev.old_fact_id === fact.id,
                    );
                    return (
                      <div key={fact.id}>
                        {outgoing.length > 0 && (
                          <div className="ml-3 mb-1.5 space-y-1.5 border-l border-surface-800 pl-3">
                            {outgoing.map((ev) => (
                              <div
                                key={ev.id}
                                className="flex flex-wrap items-center gap-2"
                              >
                                <Badge size="sm" variant={kindVariant(ev.kind)}>
                                  {kindLabel(ev.kind)}
                                </Badge>
                                <span className="text-xs text-surface-400">
                                  {formatDate(ev.at_time, true)}
                                </span>
                                {ev.reason && (
                                  <span className="text-xs text-surface-200">
                                    {ev.reason}
                                  </span>
                                )}
                                {ev.kind === "superseded" && !ev.new_fact_id && (
                                  <span className="text-xs text-surface-400">
                                    · successor unavailable
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={isClicked}
                          aria-current={isClicked ? "true" : undefined}
                          onClick={() => openHistory(fact)}
                          className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors ${
                            isClicked
                              ? "border-signal-dim bg-surface-900 cursor-default"
                              : "border-surface-700 bg-surface-900 hover:border-surface-500 focus-visible:outline-2 focus-visible:outline-accent-300 cursor-pointer"
                          }`}
                        >
                          {outgoing.length === 0 &&
                            !historyData?.chain?.truncated && (
                              <span className="flex flex-wrap gap-1.5 mb-2">
                                <Badge variant="success" size="sm">
                                  Final value · current
                                </Badge>
                              </span>
                            )}
                          <p className="text-sm text-surface-200">{fact.content}</p>
                          <p className="text-sm text-surface-400 mt-1">
                            {fact.subject && fact.predicate && fact.object
                              ? `${fact.subject} → ${fact.predicate} → ${fact.object}`
                              : "—"}
                          </p>
                          {fact.valid_from ? (
                            <p className="text-xs text-surface-400 mt-1">
                              Valid from {formatDate(fact.valid_from)}
                            </p>
                          ) : (
                            <p className="text-xs text-surface-400 mt-1">
                              Extracted {formatDate(fact.created_at)}
                            </p>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
                {historyData?.chain?.truncated && (
                  <p className="text-xs text-surface-400">
                    Chain truncated.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}