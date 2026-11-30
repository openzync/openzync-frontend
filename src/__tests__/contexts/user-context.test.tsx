import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { UserProvider, useUser } from "@/contexts/user-context";

// ─── Mocks ─────────────────────────────────────────────────────────────────────

const mockFetch = vi.fn();
// /config.json runtime-config bootstrap must not consume queued API mocks.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).endsWith("/config.json"))
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  return mockFetch(input as RequestInfo, init);
}) as typeof fetch;

beforeEach(() => {
  mockFetch.mockReset();
  localStorage.clear();
  localStorage.setItem("mg_access_token", "test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Probe ──────────────────────────────────────────────────────────────────────

function mockMe(body: Record<string, unknown>) {
  mockFetch.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function Probe({ checks }: { checks: string[] }) {
  const { role, permissions, can, loading } = useUser();
  if (loading) return <div data-testid="loading">loading</div>;
  return (
    <div>
      <span data-testid="role">{role ?? "null"}</span>
      <span data-testid="permissions">{permissions.join(",")}</span>
      {checks.map((p) => (
        <span key={p} data-testid={`can:${p}`}>
          {String(can(p))}
        </span>
      ))}
    </div>
  );
}

function renderProbe(checks: string[]) {
  return render(
    <UserProvider>
      <Probe checks={checks} />
    </UserProvider>,
  );
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe("UserProvider can()", () => {
  it("admin has no wildcard — can() false with an empty permission list (fail-closed)", async () => {
    mockMe({ id: "u1", email: "admin@acme.com", role: "admin", permissions: [] });
    renderProbe(["project:read", "configuration:read", "members:write"]);

    expect(await screen.findByTestId("role")).toHaveTextContent("admin");
    for (const p of ["project:read", "configuration:read", "members:write"]) {
      expect(screen.getByTestId(`can:${p}`)).toHaveTextContent("false");
    }
  });

  it("admin with explicit grants can() true only for granted permissions", async () => {
    mockMe({
      id: "u1",
      email: "admin@acme.com",
      role: "admin",
      permissions: ["members:read"],
    });
    renderProbe(["members:read", "project:read"]);

    expect(await screen.findByTestId("role")).toHaveTextContent("admin");
    expect(screen.getByTestId("can:members:read")).toHaveTextContent("true");
    expect(screen.getByTestId("can:project:read")).toHaveTextContent("false");
  });

  it("legacy superadmin string is not a wildcard (role collapse)", async () => {
    mockMe({ id: "u9", email: "root@platform", role: "superadmin", permissions: [] });
    renderProbe(["project:manage"]);

    expect(await screen.findByTestId("role")).toHaveTextContent("member");
    expect(screen.getByTestId("can:project:manage")).toHaveTextContent("false");
  });

  it("member matches against the effective permission list only", async () => {
    mockMe({
      id: "u2",
      email: "member@acme.com",
      role: "member",
      permissions: ["project:read", "project:write"],
    });
    renderProbe(["project:read", "project:write", "configuration:read", "members:write"]);

    expect(await screen.findByTestId("role")).toHaveTextContent("member");
    expect(screen.getByTestId("can:project:read")).toHaveTextContent("true");
    expect(screen.getByTestId("can:project:write")).toHaveTextContent("true");
    expect(screen.getByTestId("can:configuration:read")).toHaveTextContent("false");
    expect(screen.getByTestId("can:members:write")).toHaveTextContent("false");
  });

  it("parses a /me response without the permissions field defensively as []", async () => {
    // Live backend may not have the new field yet — must not crash or unlock.
    mockMe({ id: "u3", email: "legacy@acme.com", role: "member" });
    renderProbe(["project:read", "configuration:read"]);

    expect(await screen.findByTestId("permissions")).toHaveTextContent("");
    expect(screen.getByTestId("can:project:read")).toHaveTextContent("false");
    expect(screen.getByTestId("can:configuration:read")).toHaveTextContent("false");
  });

  it("fails closed on a failed profile fetch — can() false for everything", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network down"));
    renderProbe(["project:read"]);

    // user stays null, role null, permissions [] → can() false.
    expect(await screen.findByTestId("role")).toHaveTextContent("null");
    expect(screen.getByTestId("can:project:read")).toHaveTextContent("false");
  });
});
