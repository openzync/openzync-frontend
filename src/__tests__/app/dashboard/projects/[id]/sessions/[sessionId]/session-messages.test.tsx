import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionMessages } from "@/app/(dashboard)/projects/[id]/sessions/[sessionId]/session-messages";
import { get, listSchemas } from "@/lib/api-client";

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

// Keep the real ApiError class so fetchOptional's 404 handling stays intact.
vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>(
    "@/lib/api-client",
  );
  return {
    ...actual,
    get: vi.fn(),
    // The Structured section now resolves schema names via listSchemas
    // (non-fatal join). Mock it explicitly instead of letting the real
    // implementation fire through the mocked `get` and fail silently.
    listSchemas: vi.fn(),
    getMyConfig: vi.fn().mockResolvedValue({ effective: { enrichment: {} } }),
  };
});

const MESSAGE = {
  id: "m-1",
  role: "user",
  content: "Hello from the user",
  sequence_number: 0,
  token_count: 3,
  enrichment_status: 63,
  created_at: "2025-01-01T00:00:01Z",
};

const SCHEMA = {
  id: "11111111-2222-3333-4444-555555555555",
  user_id: "u-1",
  name: "Invoice Schema",
  type: "structured",
  json_schema: {
    type: "object",
    properties: {
      customer_name: { type: "string" },
      is_vip: { type: "boolean" },
      tags: { type: "array" },
    },
  },
  prompt_template: null,
  is_active: true,
  created_at: "2025-01-01T00:00:00Z",
  updated_at: "2025-01-01T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no scrollIntoView — the auto-scroll-on-load timer needs it.
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.mocked(listSchemas).mockResolvedValue({
    data: [SCHEMA],
    total: 1,
  });
  vi.mocked(get).mockImplementation((path: string) => {
    if (path.includes("/messages")) {
      return Promise.resolve({ data: [MESSAGE], next_cursor: null, has_more: false });
    }
    if (path.includes("/structured-extractions/")) {
      return Promise.resolve({
        schema_id: SCHEMA.id,
        data: {
          customer_name: "Ada Lovelace",
          is_vip: true,
          tags: ["alpha", "beta"],
        },
      });
    }
    if (path.includes("/facts")) {
      return Promise.resolve({ data: [] });
    }
    return Promise.resolve({});
  });
});

// ─── Tests ────────────────────────────────────────────────────────────────────────

describe("SessionMessages episode expand", () => {
  it("requests per-episode facts from the session-scoped URL (regression: never the project-scoped /facts)", async () => {
    const user = userEvent.setup();
    render(<SessionMessages sessionId="s-1" />);

    expect(await screen.findByText("Hello from the user")).toBeInTheDocument();

    // Expand the episode via its enrichment badge.
    await user.click(screen.getByRole("button", { name: /Enrichment details/ }));

    const factsCalls = vi
      .mocked(get)
      .mock.calls.map(([path]) => String(path))
      .filter((path) => path.includes("/facts"));

    expect(factsCalls).toContain(
      "/v1/projects/p-1/sessions/s-1/facts?episode_id=m-1&limit=50",
    );
    // Project-scoped facts (no /sessions/ segment) must never be called.
    expect(
      factsCalls.some((path) => /\/v1\/projects\/p-1\/facts/.test(path)),
    ).toBe(false);
  });

  // New intended UX: the Structured section renders ExtractionFields
  // (density="small") under a schema-name Badge — humanized field rows,
  // boolean/array Badges — never the old pretty-printed raw JSON <pre>
  // or the full schema uuid.
  it("renders Structured extraction as field rows with schema Badge (not raw JSON)", async () => {
    const user = userEvent.setup();
    render(<SessionMessages sessionId="s-1" />);

    expect(await screen.findByText("Hello from the user")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Enrichment details/ }));

    expect(await screen.findByText("Invoice Schema")).toBeInTheDocument();
    expect(screen.getByText("Customer Name")).toBeInTheDocument();
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Is Vip")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
    expect(screen.queryByText(/"customer_name"/)).not.toBeInTheDocument();
    expect(screen.queryByText(/11111111-2222/)).not.toBeInTheDocument();
  });
});
