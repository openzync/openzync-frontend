"use client";

import { useState, useCallback, useEffect, useRef, Suspense } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Upload,
  Search,
  FileText,
  AlertCircle,
  CheckCircle2,
  X,
  FileWarning,
} from "lucide-react";
import { cn, formatFileSize } from "@/lib/utils";
import { get, uploadWithBlobs } from "@/lib/api-client";
import { parseContextJson, normalizeSearchResults, type ContextResponse, type SearchResultItem } from "@/lib/context-mapper";
import { toast } from "sonner";
import { BlobCard, type BlobCardData } from "@/components/shared/blob-card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/shared/table";
import { EnrichmentStatus } from "@/components/shared/enrichment-status";
import { useProject } from "@/stores/project-context";
import { PageHeader } from "@/components/shared/page-header";
import { PageGuide, GuideMemory } from "@/components/guides";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field } from "@/components/ui/field";
import { SimpleSelect } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

// ─── Types ─────────────────────────────────────────────────────────────────────

interface IngestResponse {
  job_id?: string;
  episode_count?: number;
  blob_count?: number;
  status?: string;
  message?: string;
  /** True when a post-commit fan-out step failed — ingest committed, reconciler replays. */
  degraded?: boolean;
  /** Machine-readable reason for degraded=true. */
  degrade_reason?: string | null;
}

interface SearchResponse {
  results?: SearchResultItem[];
  items?: SearchResultItem[];
  total?: number;
}

type TabId = "ingest" | "context" | "search";

const TABS: { id: TabId; label: string }[] = [
  { id: "ingest", label: "Ingest" },
  { id: "context", label: "Context" },
  { id: "search", label: "Search" },
];

const ROLES = ["user", "assistant", "system", "tool"] as const;

// Mirrors the backend's global blob cap (OZ_S3_MAX_BLOB_SIZE_MB,
// default 50 → 413 PayloadTooLargeError). MIME types are unrestricted
// server-side, so only size is enforced here. Count + total caps are
// client-side guards against oversized multipart bodies and runaway memory.
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 10;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

// ─── Ingest Tab ────────────────────────────────────────────────────────────────

function IngestTab({ projectId }: { projectId: string }) {
  const [sessionId, setSessionId] = useState("");
  const [sessions, setSessions] = useState<{ id: string; external_id: string }[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [messagesText, setMessagesText] = useState("");
  const [selectedRole, setSelectedRole] = useState<string>("user");
  const [ingesting, setIngesting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [result, setResult] = useState<IngestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Abort in-flight upload if the tab unmounts mid-request.
  useEffect(() => () => abortRef.current?.abort(), []);

  // TODO(me): surface per-episode enrichment bitmask once API exposes it —
  // SessionListResponse has no per-episode enrichment field today.
  useEffect(() => {
    if (!projectId) return;
    setSessionsLoading(true);
    get<{ data: { id: string; external_id: string }[] }>(
      `/v1/projects/${projectId}/sessions?limit=200&include_closed=true`
    )
      .then((res) => setSessions(res.data ?? []))
      .catch(() => { /* silent — dropdown just shows empty state */ })
      .finally(() => setSessionsLoading(false));
  }, [projectId]);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleIngest = useCallback(async () => {
    if (!sessionId.trim()) { setError("Please select a session"); return; }
    if (!messagesText.trim()) { setError("Please enter at least one message"); return; }
    if (selectedFiles.length > MAX_FILES) { setError(`Too many files — maximum ${MAX_FILES} per ingest`); return; }
    const totalBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) { setError(`Attachments exceed the ${formatFileSize(MAX_TOTAL_BYTES)} total limit`); return; }
    const controller = new AbortController();
    abortRef.current = controller;
    setIngesting(true); setUploading(true); setError(null); setResult(null);

    const lines = messagesText.trim().split("\n").filter(Boolean);
    const messages = lines.map((line) => {
      const match = line.match(/^(user|assistant|system|tool):\s*(.*)/i);
      return match ? { role: match[1].toLowerCase(), content: match[2] } : { role: selectedRole, content: line };
    });

    try {
      const body: Record<string, unknown> = { messages, session_id: sessionId.trim() };

      // Endpoint only accepts multipart/form-data (even for text-only calls) —
      // uploadWithBlobs appends `data` = JSON.stringify(payload) + blobs.
      const data = await uploadWithBlobs<IngestResponse>(
        `/v1/projects/${projectId}/memory`,
        body,
        selectedFiles,
        { signal: controller.signal },
      );

      setResult(data);
      setSelectedFiles([]);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setError("Upload cancelled");
      } else {
        setError(err instanceof Error ? err.message : "Ingest failed");
      }
    } finally { setIngesting(false); setUploading(false); abortRef.current = null; }
  }, [projectId, messagesText, selectedRole, sessionId, selectedFiles]);

  return (
    <div className="card-base p-5 space-y-5">
      <h2 className="text-sm font-semibold flex items-center gap-2"><Upload size={16} className="text-brand-300" />Ingest Messages</h2>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="Session" htmlFor="memory-session-select" required>
          <SimpleSelect
            id="memory-session-select"
            value={sessionId}
            onValueChange={setSessionId}
            options={[
              { value: "", label: "Select a session..." },
              ...sessions.map((s) => ({ value: s.id, label: s.external_id || s.id.slice(0, 8) })),
            ]}
            placeholder="Select a session..."
            noResultsText={!sessionsLoading && sessions.length === 0 ? "No sessions found" : undefined}
            required
            disabled={sessionsLoading}
          />
        </Field>
      </div>
      {!sessionId && !sessionsLoading && (
        <p className="text-xs text-warning -mt-3">Select a session — memory is ingested into an existing session only.</p>
      )}
      <Field label="Messages" htmlFor="memory-messages" hint="One per line, format: role: content">
        <textarea id="memory-messages" value={messagesText} onChange={(e) => setMessagesText(e.target.value)}
          placeholder="user: What is the capital of France?&#10;assistant: The capital of France is Paris."
          rows={6} className="input-base min-h-[120px] py-2 resize-y leading-relaxed" style={{ height: "auto" }} />
      </Field>
      {/* ── File Attachments ───────────────────────────────────── */}
      <div className="space-y-2">
        <label className="text-sm font-medium text-surface-300">
          Attachments <span className="text-surface-500">(optional)</span>
        </label>

        {/* Drop zone */}
        <label
          className={cn(
            "flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed",
            "border-surface-600 bg-surface-800/30 p-6 cursor-pointer",
            "hover:border-brand-500/50 hover:bg-surface-800/50 transition-colors",
          )}
        >
          <Upload className="size-8 text-surface-400" />
          <p className="text-sm text-surface-400">
            <span className="text-brand-400 font-medium">Click to upload</span>{" "}
            or drag and drop
          </p>
          <p className="text-xs text-surface-500">
            Images, PDFs, documents — up to 50 MB each, max {MAX_FILES} files / {formatFileSize(MAX_TOTAL_BYTES)} total
          </p>
          <input
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              const accepted: File[] = [];
              for (const file of files) {
                if (file.size > MAX_FILE_BYTES) {
                  toast.error(`${file.name}: exceeds the 50 MB per-file limit`);
                } else {
                  accepted.push(file);
                }
              }
              // Functional update so rapid multi-selects never drop files.
              setSelectedFiles((prev) => {
                const merged = [...prev, ...accepted];
                if (merged.length > MAX_FILES) {
                  toast.error(`Maximum ${MAX_FILES} files per ingest — extra files ignored`);
                }
                return merged.slice(0, MAX_FILES);
              });
              // Reset so re-selecting the same file works
              e.target.value = "";
            }}
          />
        </label>

        {/* File list */}
        {selectedFiles.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {selectedFiles.map((file, idx) => (
              <div
                key={`${file.name}-${idx}`}
                className="flex items-center gap-2 rounded-lg border border-surface-700 bg-surface-800/50 px-3 py-2 max-w-[240px] group"
              >
                <FileWarning className="size-5 shrink-0 text-surface-400" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-surface-200 truncate">
                    {file.name}
                  </p>
                  <p className="text-xs text-surface-500">
                    {formatFileSize(file.size)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                  }
                  className="shrink-0 p-0.5 rounded text-surface-500 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                >
                  <X className="size-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-end gap-4">
        <Field label="Default Role" htmlFor="memory-default-role">
          <SimpleSelect
            id="memory-default-role"
            options={ROLES.map((role) => ({ value: role, label: role }))}
            value={selectedRole}
            onValueChange={setSelectedRole}
            className="w-36"
          />
        </Field>
        <Button variant="primary" onClick={handleIngest} loading={ingesting} disabled={!sessionId.trim()} icon={<Upload size={16} />}>Ingest</Button>
        {ingesting && (
          <Button variant="secondary" onClick={handleCancel} icon={<X size={16} />}>Cancel</Button>
        )}
      </div>
      {error && (<div className="flex items-start gap-2 rounded-md bg-error/10 border border-error/30 p-3 text-sm text-error"><AlertCircle size={16} className="mt-0.5 shrink-0" /><span>{error}</span></div>)}
      {result && (
        <div className="space-y-3 rounded-md bg-brand-500/5 border border-brand-500/20 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-brand-300"><CheckCircle2 size={16} />Ingest Successful</div>
          {result.degraded && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/20 bg-warning/10 px-3 py-2 text-sm text-warning">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span>Saved but enrichment delayed — reconciler will replay{result.degrade_reason ? `: ${result.degrade_reason}` : ""}</span>
            </div>
          )}
          <EnrichmentStatus
            jobId={result.job_id}
            status={result.status}
            episodeCount={result.episode_count}
            blobCount={result.blob_count}
          />
        </div>
      )}
    </div>
  );
}

// ─── Context Tab ───────────────────────────────────────────────────────────────

function ContextTab({ projectId }: { projectId: string }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(10);
  const [fetching, setFetching] = useState(false);
  const [result, setResult] = useState<ContextResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleGetContext = useCallback(async () => {
    if (!query.trim()) { setError("Please enter a query"); return; }
    setFetching(true); setError(null); setResult(null);
    try {
      const encodedQuery = encodeURIComponent(query.trim());
      const data = await get<ContextResponse>(`/v1/projects/${projectId}/context?query=${encodedQuery}&limit=${limit}&format=json`);
      setResult(data);
    } catch (err) { setError(err instanceof Error ? err.message : "Failed to fetch context"); }
    finally { setFetching(false); }
  }, [projectId, query, limit]);

  const parsedItems = result ? parseContextJson(result.context) : null;

  return (
    <div className="card-base p-5 space-y-5">
      <h2 className="text-sm font-semibold flex items-center gap-2"><FileText size={16} className="text-brand-300" />Query Context</h2>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-surface-400">
            <div className="flex items-center justify-between"><span>Limit</span><span className="text-surface-500 font-mono text-[11px]">{limit}</span></div>
          </label>
          <div className="flex items-center gap-3">
            <input type="range" min={1} max={100} value={limit} onChange={(e) => setLimit(Number(e.target.value))}
              className="flex-1 accent-signal h-1.5 cursor-pointer"
              style={{ appearance: "none", height: "6px", borderRadius: "var(--radius-md)", background: `linear-gradient(to right, #4C6A9C ${limit}%, #232838 ${limit}%)` }} />
            <input type="number" min={1} max={100} value={limit} onChange={(e) => setLimit(Math.min(100, Math.max(1, Number(e.target.value) || 1)))} className="input-base w-16 text-center text-sm" />
          </div>
        </div>
      </div>
      <Field label="Query" htmlFor="context-query">
        <input id="context-query" type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. What did the user say about their project?"
          className="input-base" onKeyDown={(e) => { if (e.key === "Enter" && !fetching) handleGetContext(); }} />
      </Field>
      <Button variant="primary" onClick={handleGetContext} loading={fetching} disabled={!query.trim()} icon={<FileText size={16} />}>Get Context</Button>
      {error && (<div className="flex items-start gap-2 rounded-md bg-error/10 border border-error/30 p-3 text-sm text-error"><AlertCircle size={16} className="mt-0.5 shrink-0" /><span>{error}</span></div>)}
      {result && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-surface-400 uppercase tracking-wider">Context Results</h3>
          {parsedItems === null ? (
            <pre className="rounded-md bg-surface-950 border border-surface-800 p-4 text-sm text-surface-200 font-mono overflow-x-auto whitespace-pre-wrap max-h-96 overflow-y-auto">{JSON.stringify(result, null, 2)}</pre>
          ) : (
            <>
              {result.metadata && (
                <p className="text-xs text-surface-500">
                  {result.metadata.total_items ?? "?"} items · assembled in {result.metadata.assembly_time_ms ?? "?"} ms · {result.metadata.cache_hit ? "cache hit" : "cache miss"}
                </p>
              )}
              <MemoryResultsTable items={parsedItems} showScore={false} storageKey="memory-context" />
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Shared results table ────────────────────────────────────────────────────

// Stateless rendering of SearchResultItem rows — shared by SearchTab and
// ContextTab so both views stay visually consistent.
function MemoryResultsTable({ items, showScore = true, storageKey = "memory-search" }: { items: SearchResultItem[]; showScore?: boolean; storageKey?: string }) {
  if (items.length === 0) {
    return (
      <div className="rounded-md bg-surface-950 border border-surface-800 p-6 text-center text-sm text-surface-500">No results found for this query.</div>
    );
  }
  // Array (not conditional-false slots) so Children.count in ResizableTable
  // matches the rendered column count when Score is hidden.
  const headerCells = [
    <TableHead key="type" className="w-24">Type</TableHead>,
    <TableHead key="content">Content</TableHead>,
    ...(showScore ? [<TableHead key="score" align="right" className="w-20">Score</TableHead>] : []),
  ];
  return (
    <div className="overflow-x-auto rounded-md border border-surface-800">
      {/* note: canonical table style — was a denser px-3 variant, normalized for consistency */}
      <Table zebra={false} storageKey={storageKey}>
        <TableHeader>{headerCells}</TableHeader>
        <TableBody>
          {items.map((item, i) => (
            <TableRow key={item.id ?? i}>
              <TableCell>
                <Badge variant={
                  item.type === "episode" || item.type === "episodes" ? "info"
                  : item.type === "fact" || item.type === "facts" ? "success"
                  : item.type === "entity" || item.type === "entities" ? "warning"
                  : "default"
                } size="sm">{item.type ?? "unknown"}</Badge>
              </TableCell>
              <TableCell title={typeof item.content === "string" ? item.content : undefined} className="text-surface-200 max-w-md truncate">{item.content ?? JSON.stringify(item)}</TableCell>
              {showScore && (
                <TableCell align="right">
                  {item.score !== undefined ? (
                    <span className={cn("font-mono text-xs font-medium",
                      item.score >= 0.7 ? "text-success" : item.score >= 0.4 ? "text-warning" : "text-surface-400"
                    )}>{(item.score * 100).toFixed(0)}%</span>
                  ) : <span className="text-surface-600">—</span>}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// ─── Search Tab ────────────────────────────────────────────────────────────────

// Matches the backend SearchSort contract (relevance = RRF score order,
// recent = recency order). The Score column is this toggle, not an
// asc/desc sortable header.
type SearchSortMode = "relevance" | "recent";

function SearchTab({ projectId }: { projectId: string }) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [query, setQuery] = useState("");
  const [searchEpisodes, setSearchEpisodes] = useState(true);
  const [searchFacts, setSearchFacts] = useState(true);
  const [searchEntities, setSearchEntities] = useState(true);
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResultItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // URL-synced so sorted views survive reload/share. Unknown values clamp
  // to the backend default (relevance).
  const rawMode = searchParams.get("search_sort");
  const sortMode: SearchSortMode = rawMode === "recent" ? "recent" : "relevance";

  const writeSortMode = useCallback((mode: SearchSortMode) => {
    const params = new URLSearchParams(searchParams.toString());
    if (mode === "relevance") params.delete("search_sort");
    else params.set("search_sort", mode);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }, [searchParams, router, pathname]);

  const runSearch = useCallback(async (mode: SearchSortMode) => {
    if (!query.trim()) { setError("Please enter a query"); return; }
    const selectedTypes: string[] = [];
    if (searchEpisodes) selectedTypes.push("episodes");
    if (searchFacts) selectedTypes.push("facts");
    if (searchEntities) selectedTypes.push("entities");
    if (selectedTypes.length === 0) { setError("Select at least one type"); return; }
    setSearching(true); setError(null); setResults(null);
    try {
      const params = new URLSearchParams();
      params.set("query", query.trim());
      params.set("types", selectedTypes.join(","));
      params.set("sort", mode);
      const data = await get<SearchResponse>(`/v1/projects/${projectId}/search?${params.toString()}`);
      setResults(normalizeSearchResults(Array.isArray(data.results ?? data.items) ? (data.results ?? data.items ?? []) : []));
    } catch (err) { setError(err instanceof Error ? err.message : "Search failed"); }
    finally { setSearching(false); }
  }, [projectId, query, searchEpisodes, searchFacts, searchEntities]);

  const handleSearch = useCallback(() => {
    void runSearch(sortMode);
  }, [runSearch, sortMode]);

  const handleSortModeChange = useCallback((mode: SearchSortMode) => {
    writeSortMode(mode);
    // Re-run in the new order when results are on screen; otherwise the
    // next search picks the mode up from the URL.
    if (results !== null) void runSearch(mode);
  }, [writeSortMode, results, runSearch]);

  return (
    <div className="card-base p-5 space-y-5">
      <h2 className="text-sm font-semibold flex items-center gap-2"><Search size={16} className="text-brand-300" />Search Memory</h2>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-surface-400">Type Filter</label>
          <div className="flex flex-wrap gap-3 h-9 items-center">
            {[
              { id: "episodes" as const, label: "Episodes", value: searchEpisodes, set: setSearchEpisodes },
              { id: "facts" as const, label: "Facts", value: searchFacts, set: setSearchFacts },
              { id: "entities" as const, label: "Entities", value: searchEntities, set: setSearchEntities },
            ].map(({ id, label, value, set }) => (
              <label key={id} className="flex items-center gap-1.5 cursor-pointer text-sm text-surface-300 hover:text-surface-100 transition-colors">
                <input type="checkbox" checked={value} onChange={(e) => set(e.target.checked)}
                  className="rounded border-surface-600 bg-surface-800 text-brand-500 focus:ring-brand-500/30 focus:ring-offset-0" />
                {label}
              </label>
            ))}
          </div>
        </div>
      </div>
      <Field label="Query" htmlFor="memory-search-query">
        <input id="memory-search-query" type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search across episodes, facts, and entities..."
          className="input-base" onKeyDown={(e) => { if (e.key === "Enter" && !searching) handleSearch(); }} />
      </Field>
      <Button variant="primary" onClick={handleSearch} loading={searching} disabled={!query.trim()} icon={<Search size={16} />}>Search</Button>
      {error && (<div className="flex items-start gap-2 rounded-md bg-error/10 border border-error/30 p-3 text-sm text-error"><AlertCircle size={16} className="mt-0.5 shrink-0" /><span>{error}</span></div>)}
      {results !== null && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h3 className="text-xs font-semibold text-surface-400 uppercase tracking-wider">Results <span className="text-surface-500 font-normal normal-case">({results.length})</span></h3>
            <div className="flex items-center gap-1 rounded-md border border-surface-800 bg-surface-950 p-0.5" role="group" aria-label="Result order">
              {(["relevance", "recent"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => handleSortModeChange(mode)}
                  aria-pressed={sortMode === mode}
                  className={cn(
                    "rounded px-2 py-1 text-[11px] font-medium capitalize transition-colors focus-visible:outline-2 focus-visible:outline-accent-300",
                    sortMode === mode
                      ? "bg-surface-700 text-surface-100"
                      : "text-surface-500 hover:text-surface-300",
                  )}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>
          <MemoryResultsTable items={results} />
        </div>
      )}
    </div>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────────

export default function PlaygroundPage() {
  // useSearchParams requires a Suspense boundary during prerender.
  return (
    <Suspense fallback={null}>
      <PlaygroundPageInner />
    </Suspense>
  );
}

function PlaygroundPageInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { project } = useProject();
  const projectId = project?.id;

  // Tab lives in the URL (?tab=ingest|context|search) so deep links and
  // back/forward work. Unknown values clamp to the default.
  const rawTab = searchParams.get("tab") ?? "ingest";
  const activeTab: TabId = TABS.some((t) => t.id === rawTab) ? (rawTab as TabId) : "ingest";

  function setTab(tab: string) {
    router.replace(`${pathname}?tab=${tab}`, { scroll: false });
  }

  if (!projectId) {
    return (
      <div className="space-y-6">
        <PageHeader title="Playground" description="Ingest messages, query context, and search across memory" />
        <div className="card-base p-8 flex flex-col items-center justify-center text-surface-500">
          <AlertCircle size={24} className="mb-2" />
          <p className="text-sm">Select a project to access memory features.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Playground" description={`Ingest messages, query context, and search across memory${project ? ` · ${project.name}` : ""}`} />

      <PageGuide title="Knowledge memory" illustration={<GuideMemory />}>
        <p>Memory stores accumulated knowledge across all sessions — entities, facts, and relationships extracted from conversations. This persistent knowledge graph enables your AI to recall context from past interactions.</p>
      </PageGuide>

      <Tabs variant="pill" value={activeTab} onValueChange={setTab} className="w-fit">
        <TabsList>
          {TABS.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {activeTab === "ingest" && <IngestTab projectId={projectId} />}
      {activeTab === "context" && <ContextTab projectId={projectId} />}
      {activeTab === "search" && <SearchTab projectId={projectId} />}
    </div>
  );
}
