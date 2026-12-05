"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { Database } from "lucide-react";
import { toast } from "sonner";
import {
  apiErrorMessage,
  listSchemas,
  listSessionExtractions,
  type StructuredExtraction,
} from "@/lib/api-client";
import { formatDate } from "@/lib/utils";
import { useProject } from "@/stores/project-context";
import { useApiQuery } from "@/hooks/use-api-query";
import { EmptyState } from "@/components/shared/empty-state";
import { ErrorState } from "@/components/shared/error-state";
import { TableSkeleton } from "@/components/shared/skeleton";
import { Button } from "@/components/ui/button";
import {
  ExtractionFields,
  SchemaLabel,
} from "@/components/schemas/extraction-fields";

// Explicit page size matching the backend default (router `limit=100`), so
// cursor chaining from the initial query and Load More stays consistent.
const PAGE_LIMIT = 100;

export default function SessionExtractionsPage() {
  const params = useParams();
  const sessionId = params.sessionId as string;
  const { project } = useProject();
  const projectId = project?.id;

  const [loadingMore, setLoadingMore] = useState(false);
  // Pagination generation. Appended Load-More pages are keyed to
  // `${projectId}:${sessionId}:${generation}` and only render while the key
  // matches. A refetch (ErrorState retry) bumps the generation, and a
  // project/session change changes the key — either resets appended pages.
  // (Keying on the page-1 response object identity does NOT work: the 30s
  // GET cache in api-client can serve the identical object after a refetch,
  // which would falsely keep stale appended pages.)
  const [generation, setGeneration] = useState(0);
  const pageKey = `${projectId ?? ""}:${sessionId}:${generation}`;
  const [more, setMore] = useState<{
    pageKey: string;
    items: StructuredExtraction[];
    nextCursor: string | null;
    hasMore: boolean;
  } | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Abort any in-flight Load More on unmount and whenever the project or
  // session changes (effect cleanup runs before the re-run). The cleanup
  // also resets Load-More UI state immediately: loadingMore must clear even
  // if the aborted fetch settles late, and appended pages are cleared (not
  // just key-hidden) so A→B→A cannot resurrect them under the old pageKey.
  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      setLoadingMore(false);
      setMore(null);
    };
  }, [projectId, sessionId]);

  // Race-safe + abortable: only the latest run commits state, and a
  // refreshKey change/unmount cancels the in-flight fetch via AbortController.
  // Errors arrive via apiErrorMessage (hook normalizer). Data is kept during
  // refetch — skeleton/error show only when there is nothing to display.
  const query = useApiQuery(
    (signal) =>
      listSessionExtractions(
        projectId as string,
        sessionId,
        { limit: PAGE_LIMIT },
        { signal },
      ),
    {
      enabled: Boolean(projectId && sessionId),
      refreshKey: `${projectId}:${sessionId}`,
    },
  );

  // Schema-name resolution for display only — deliberately NON-FATAL: its
  // error/loading state is never read, so a failed schemas list can never
  // block or replace the extractions below (SchemaLabel falls back to a
  // short mono id).
  const schemasQuery = useApiQuery((signal) =>
    listSchemas({ type: "structured" }, { signal }),
  );
  const schemaById = new Map(
    (schemasQuery.data?.data ?? []).map((s) => [s.id, s]),
  );

  const moreForCurrent = more && more.pageKey === pageKey ? more : null;
  const seen = new Set<string>();
  const data = [
    ...(query.data?.items ?? []),
    ...(moreForCurrent?.items ?? []),
  ].filter((ext) => {
    if (seen.has(ext.id)) return false;
    seen.add(ext.id);
    return true;
  });
  const nextCursor = moreForCurrent
    ? moreForCurrent.nextCursor
    : (query.data?.next_cursor ?? null);
  const hasMore = moreForCurrent
    ? moreForCurrent.hasMore
    : (query.data?.has_more ?? false);

  async function loadMore() {
    if (!projectId || !nextCursor || loadingMore) return;
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    // Captured at call time: if generation/params change mid-flight, the
    // appended state lands under the stale key and is ignored on render.
    const keyAtStart = pageKey;
    const cursorAtStart = nextCursor;
    setLoadingMore(true);
    try {
      const page = await listSessionExtractions(
        projectId,
        sessionId,
        { limit: PAGE_LIMIT, cursor: cursorAtStart },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setMore((prev) => ({
        pageKey: keyAtStart,
        items: [
          ...(prev && prev.pageKey === keyAtStart ? prev.items : []),
          ...page.items,
        ],
        nextCursor: page.next_cursor ?? null,
        hasMore: page.has_more ?? false,
      }));
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(apiErrorMessage(err, "Failed to load more extractions"));
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null;
      }
      // Always reset — including on abort — or a param switch mid-flight
      // (component still mounted) would leave the button spinning forever
      // and the loadMore guard blocked until remount.
      if (mountedRef.current) setLoadingMore(false);
    }
  }

  // Wrap the hook's refetch: bump the generation first so appended pages
  // reset with the new page-1 regardless of GET-cache object identity.
  function handleRetry() {
    setGeneration((g) => g + 1);
    query.refetch();
  }

  return (
    <div>
      {!projectId || (query.isLoading && data.length === 0) ? (
        <TableSkeleton rows={2} cols={1} colWidths={["w-full"]} standalone />
      ) : query.error && data.length === 0 ? (
        <ErrorState message={query.error} onRetry={handleRetry} />
      ) : data.length === 0 ? (
        <EmptyState
          icon={Database}
          title="No structured extractions found"
          description={"Configure a JSON Schema in Settings > Extraction Schemas.\nDefine one, then process new messages through the enrichment pipeline."}
        />
      ) : (
        <>
          <div className="space-y-3">
            {data.map((ext) => {
              const schema = ext.schema_id
                ? schemaById.get(ext.schema_id)
                : undefined;
              return (
                <div key={ext.id} className="card-base p-4">
                  <div className="flex items-center justify-between gap-4 mb-2">
                    <SchemaLabel
                      schema={schema ?? null}
                      schemaId={ext.schema_id}
                    />
                    <span className="text-xs text-surface-400">
                      {formatDate(ext.created_at, true)}
                    </span>
                  </div>
                  <ExtractionFields
                    data={ext.data}
                    schema={schema ?? null}
                    variant="full"
                  />
                </div>
              );
            })}
          </div>
          {hasMore && nextCursor && (
            <div className="flex justify-center pt-4">
              <Button
                variant="secondary"
                size="sm"
                onClick={loadMore}
                loading={loadingMore}
                disabled={query.isLoading}
              >
                Load More
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
