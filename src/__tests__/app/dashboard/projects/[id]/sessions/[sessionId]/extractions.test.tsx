import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SessionExtractionsPage from "@/app/(dashboard)/projects/[id]/sessions/[sessionId]/extractions/page";
import { listSchemas, listSessionExtractions } from "@/lib/api-client";

// ─── Mocks ────────────────────────────────────────────────────────────────────────

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "p-1", sessionId: "s-1" }),
}));

vi.mock("@/stores/project-context", () => ({
  useProject: () => ({
    project: { id: "p-1", name: "Test Project" },
    loading: false,
  }),
}));

// Keep the real ApiError/apiErrorMessage so error handling stays intact;
// only the two list fns this page calls are stubbed.
vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>(
    "@/lib/api-client",
  );
  return {
    ...actual,
    listSchemas: vi.fn(),
    listSessionExtractions: vi.fn(),
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────────

const SCHEMA = {
  id: "11111111-2222-3333-4444-555555555555",
  user_id: "u-1",
  name: "Invoice Schema",
  type: "structured",
  json_schema: {
    type: "object",
    properties: {
      customer_name: { type: "string" },
      priority_score: { type: "number" },
    },
  },
  prompt_template: null,
  is_active: true,
  created_at: "2025-01-01T00:00:00Z",
  updated_at: "2025-01-01T00:00:00Z",
};

function extraction(
  overrides: Partial<{
    id: string;
    episode_id: string;
    schema_id: string | null;
    data: Record<string, unknown>;
  }>,
) {
  return {
    id: "ext-1",
    session_id: "s-1",
    episode_id: "m-1",
    schema_id: SCHEMA.id,
    data: { customer_name: "Ada Lovelace", priority_score: 9 },
    created_at: "2025-01-01T00:00:03Z",
    ...overrides,
  };
}

// Default first page: one resolved-schema extraction, one whose schema_id
// is absent from the schema list (SchemaLabel truncated-id fallback).
const PAGE1 = {
  items: [
    extraction({ id: "ext-1" }),
    extraction({
      id: "ext-2",
      schema_id: "abcdef00-unresolved-schema",
      data: { customer_name: "Grace Hopper" },
    }),
  ],
  total: 2,
  next_cursor: null,
  has_more: false,
};

const PAGE2 = {
  items: [
    extraction({
      id: "ext-3",
      episode_id: "m-3",
      data: { customer_name: "Alan Turing", priority_score: 7 },
    }),
  ],
  total: 3,
  next_cursor: null,
  has_more: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listSchemas).mockResolvedValue({
    data: [SCHEMA],
    total: 1,
  });
  vi.mocked(listSessionExtractions).mockImplementation(
    (_projectId, _sessionId, params) =>
      Promise.resolve(params?.cursor ? PAGE2 : PAGE1),
  );
});

// ─── Tests ────────────────────────────────────────────────────────────────────────

describe("SessionExtractionsPage", () => {
  // New intended UX: schema Badge (or truncated-id fallback) plus typed
  // field rows — never the old `Schema: <uuid>` line or raw JSON <pre>.
  it("renders field rows with schema Badge and truncated-id fallback (not raw JSON/uuid)", async () => {
    render(<SessionExtractionsPage />);

    expect(await screen.findByText("Invoice Schema")).toBeInTheDocument();
    // Both cards carry a customer_name field → two humanized labels.
    expect(screen.getAllByText("Customer Name")).toHaveLength(2);
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Priority Score")).toBeInTheDocument();
    expect(screen.getByText("9")).toBeInTheDocument();
    // Unresolved schema: first 8 chars of the id, full id never shown.
    expect(screen.getByText("abcdef00")).toBeInTheDocument();
    expect(screen.getByText("Grace Hopper")).toBeInTheDocument();
    expect(screen.queryByText(/Schema:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/11111111-2222/)).not.toBeInTheDocument();
    expect(screen.queryByText(/"customer_name"/)).not.toBeInTheDocument();
    // No further page → no Load More affordance.
    expect(
      screen.queryByRole("button", { name: /Load More/ }),
    ).not.toBeInTheDocument();
  });

  it("Load More fetches the next cursor page and appends it", async () => {
    vi.mocked(listSessionExtractions).mockImplementation(
      (_projectId, _sessionId, params) =>
        Promise.resolve(
          params?.cursor
            ? PAGE2
            : {
                items: [extraction({ id: "ext-1" })],
                total: 3,
                next_cursor: "cursor-1",
                has_more: true,
              },
        ),
    );
    const user = userEvent.setup();
    render(<SessionExtractionsPage />);

    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Load More/ }));

    expect(await screen.findByText("Alan Turing")).toBeInTheDocument();
    expect(listSessionExtractions).toHaveBeenCalledWith(
      "p-1",
      "s-1",
      { limit: 100, cursor: "cursor-1" },
      { signal: expect.any(AbortSignal) },
    );
    // Page 2 reports has_more=false → the button goes away.
    expect(
      screen.queryByRole("button", { name: /Load More/ }),
    ).not.toBeInTheDocument();
  });
});
