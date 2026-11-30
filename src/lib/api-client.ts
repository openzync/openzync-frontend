// ═══════════════════════════════════════════════════════════════════════════════
// OpenZync — Centralized API Client
// ═══════════════════════════════════════════════════════════════════════════════
//
// Every API call in the frontend goes through this module.
//   - Runtime /config.json overrides the NEXT_PUBLIC_API_URL build-time
//     fallback ("" — same-origin relative URLs) so one image serves all envs
//   - Injects Authorization header from the in-memory access token; the
//     backend session rides httpOnly cookies (`credentials: "include"` on
//     every fetch). Both tokens live ONLY in module memory — nothing is
//     persisted to storage (see Auth helpers); refresh falls back to the
//     httpOnly cookie when memory holds no refresh token.
//     # ⚠️ BREAKING: the backend now accepts an optional refresh_token body
//     with cookie fallback instead of requiring the body token, and this
//     client no longer persists the refresh token — a reload without a
//     cookie session forces re-login.
//   - Handles 401 → redirect to login
//   - Provides typed request helpers so every page gets consistent error handling
//
// Never hardcode the base URL in a page file again.
// ═══════════════════════════════════════════════════════════════════════════════

let API_BASE: string = process.env.NEXT_PUBLIC_API_URL ?? "";

// Runtime config for same-image multi-env deploys: /config.json (written at
// container start) overrides the build-time NEXT_PUBLIC_API_URL fallback.
// Loaded once, lazily, before the first request — early callers await the
// same promise. Missing/unparseable file keeps the build-time fallback.
let _configPromise: Promise<string> | null = null;

function ensureRuntimeConfig(): Promise<string> {
  if (typeof window === "undefined") return Promise.resolve(API_BASE);
  _configPromise ??= fetch("/config.json", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((cfg: unknown) => {
      const apiUrl =
        cfg !== null && typeof cfg === "object" && "apiUrl" in cfg
          ? (cfg as { apiUrl: unknown }).apiUrl
          : null;
      if (typeof apiUrl === "string" && apiUrl.length > 0) API_BASE = apiUrl;
      return API_BASE;
    })
    .catch(() => API_BASE);
  return _configPromise;
}

/**
 * Single-flight token refresh: concurrent 401s share one in-flight promise
 * instead of skipping refresh and leaking raw 401s. Cleared when settled so
 * a later 401 can start a fresh attempt.
 */
let _refreshPromise: Promise<string | null> | null = null;

export function refreshOnce(): Promise<string | null> {
  _refreshPromise ??= refreshAccessToken().finally(() => {
    _refreshPromise = null;
  });
  return _refreshPromise;
}

/**
 * Shared 401 handling for request() and uploadWithBlobs(): await the shared
 * refresh, then retry the original request exactly once with the new token.
 * Only auth rejection (refresh returns null) clears tokens, redirects, and
 * throws. Transport/transient refresh failures throw through with tokens
 * intact so callers surface retry/offline UI instead of logging out.
 */
/**
 * Custom event dispatched when auth fails and the user must re-login.
 * Client components listen for this and perform client-side navigation.
 */
export const AUTH_REDIRECT_EVENT = "openzync:auth-redirect";

async function refreshAndRetry(
  retry: (newToken: string) => Promise<Response>,
): Promise<Response> {
  const newToken = await refreshOnce();
  if (!newToken) {
    clearTokens();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(AUTH_REDIRECT_EVENT, {
          detail: "/login?reason=not-signed-in",
        }),
      );
    }
    throw new ApiError("Unauthorized", 401, null);
  }
  return retry(newToken);
}

/**
 * Centralized email helpers — login/signup validate through these so no page
 * hand-rolls its own regex. Login additionally allows the literal "root"
 * platform user (see login/page.tsx).
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// ─── GET cache ────────────────────────────────────────────────────────────────

// 30s in-memory cache keyed by URL: the session layout and its overview page
// fetch the same session URL on one navigation, so the second read is served
// without a second network round-trip. Mutations invalidate only the mutated
// project's entries (keys containing its ID) — one project's writes never
// bust another project's reads. Unscoped mutations (no project ID in the
// path — project create, admin actions) still wipe: their blast radius isn't
// one project. Identity changes (store/clearTokens) wipe it too — cached
// rows belong to the previous principal. /v1/auth/me and /v1/me/config
// bypass it (see request()): identity and personal overrides must never
// serve stale reads.
// Deliberately dumb — no React Query, no revalidation, no per-key TTL tuning.
const GET_CACHE_TTL_MS = 30_000;
const GET_CACHE_MAX_ENTRIES = 200;
const _getCache = new Map<string, { expiry: number; data: unknown }>();

function getCacheGet(url: string): unknown | undefined {
  const hit = _getCache.get(url);
  if (!hit) return undefined;
  if (hit.expiry <= Date.now()) {
    _getCache.delete(url);
    return undefined;
  }
  // LRU touch — re-insert so eviction drops the least-recently-read entry.
  _getCache.delete(url);
  _getCache.set(url, hit);
  return hit.data;
}

function getCacheSet(url: string, data: unknown): void {
  if (_getCache.has(url)) _getCache.delete(url);
  _getCache.set(url, { expiry: Date.now() + GET_CACHE_TTL_MS, data });
  while (_getCache.size > GET_CACHE_MAX_ENTRIES) {
    const oldest = _getCache.keys().next();
    if (oldest.done) break;
    _getCache.delete(oldest.value);
  }
}

/** Extract the project ID from a /v1/projects/{id}/… path, if present. */
function extractProjectId(path: string): string | null {
  const match = /\/v1\/projects\/([^/?#]+)/.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Targeted invalidation for mutations: drop only cached GETs belonging to
 * the mutated project (keys containing its ID, raw or encoded — project-
 * scoped admin aggregates carry ?project_id= too). Unscoped paths wipe
 * everything — their blast radius isn't one project.
 */
function invalidateProjectCacheForPath(path: string): void {
  const projectId = extractProjectId(path);
  if (!projectId) {
    _getCache.clear();
    return;
  }
  const encoded = encodeURIComponent(projectId);
  for (const key of _getCache.keys()) {
    if (key.includes(projectId) || key.includes(encoded))
      _getCache.delete(key);
  }
}

// In-flight GET dedupe: concurrent get() calls for the same URL share one
// promise instead of firing N identical fetches (the session layout and its
// overview page mount together). Entries live only for the request duration;
// the 30s cache above still serves repeat reads. Abortable callers bypass
// sharing (see get()) — one component's abort must not cancel another's read.
const _inflight = new Map<string, Promise<unknown>>();

// ─── Auth helpers ─────────────────────────────────────────────────────────────

// Tokens live ONLY in module memory — never localStorage/sessionStorage (any
// script on this origin can read those, so one XSS flaw leaks the token).
// The refresh token survives in memory for the page session; when memory
// holds none (fresh reload, another tab rotated), refresh falls back to the
// httpOnly cookie (`credentials: "include"`), which JS cannot read.
// # ⚠️ BREAKING: the backend now accepts an optional refresh_token body with
// cookie fallback (old contract required the body token), and this client no
// longer persists the refresh token anywhere — a reload without a cookie
// session forces re-login. Fail closed throughout: missing/unparseable
// tokens count as expired, and 401/403 from refresh clears both slots.
// ⚠️ SECURITY: never log tokens, never put them in URLs.

/**
 * Single-point token persistence. Every token read/write goes through here
 * so the contract stays in one place. In-memory only by design — see above.
 */
let _memAccessToken: string | null = null;
let _memRefreshToken: string | null = null;

function getAccessToken(): string | null {
  if (typeof window === "undefined") return null;
  if (typeof _memAccessToken !== "string" || _memAccessToken.length === 0)
    return null;
  return _memAccessToken;
}

function getRefreshToken(): string | null {
  if (typeof window === "undefined") return null;
  if (typeof _memRefreshToken !== "string" || _memRefreshToken.length === 0)
    return null;
  return _memRefreshToken;
}

/** True when memory holds a refresh token — what a retry body would send. Cookie fallback may still succeed without one. */
function hasRefreshCredential(): boolean {
  return getRefreshToken() !== null;
}

function storeTokens(access: string, refresh?: string): void {
  _memAccessToken = access;
  _memRefreshToken =
    typeof refresh === "string" && refresh.length > 0 ? refresh : null;
  // New identity — cached GETs belong to the previous principal.
  _getCache.clear();
}

function clearTokens(): void {
  _memAccessToken = null;
  _memRefreshToken = null;
  // Logged out — drop cached GETs so the next session never reads them.
  _getCache.clear();
}

/**
 * Attempt to exchange a refresh token for a new access token.
 * Returns the new access token, or null only when the backend rejects the
 * refresh (401/403 — expired or revoked; tokens already cleared).
 * Transport failures (offline/DNS/CORS abort) and transient non-auth
 * failures (5xx, 429, …) throw an ApiError with tokens intact — the UI
 * shows retry/offline state instead of logging the user out.
 */
async function refreshAccessToken(): Promise<string | null> {
  // No early return when the memory slot is empty — the httpOnly cookie still
  // carries the session, so the refresh is attempted regardless and the
  // backend decides (401/403, or 422-with-no-token → null → re-login).
  const refreshToken = getRefreshToken();

  let res: Response;
  try {
    const base = await ensureRuntimeConfig();
    res = await fetch(`${base}/v1/auth/refresh`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        refreshToken ? { refresh_token: refreshToken } : {},
      ),
    });
  } catch {
    // Offline/DNS/CORS abort — the request never reached the backend.
    // Keep tokens, no redirect: callers surface retry/offline state.
    throw new ApiError("Network unavailable — check your connection", 0, null);
  }

  if (res.status === 401 || res.status === 403) {
    // Refresh rejected (expired or revoked) — force re-login.
    clearTokens();
    return null;
  }

  if (res.status === 422 && !refreshToken) {
    // No memory token was sent and the backend rejected the refresh without
    // one (no usable cookie session either) — an auth rejection (re-login),
    // not a transient failure. Retry UI here would strand the user: no retry
    // can succeed without a credential.
    clearTokens();
    return null;
  }

  if (!res.ok) {
    // Transient backend failure — keep tokens so a retry can succeed once
    // the backend recovers; never log the user out here.
    const errorBody: unknown = await res.json().catch(() => null);
    throw new ApiError(
      parseApiErrorMessage(errorBody, res.status),
      res.status,
      errorBody,
    );
  }

  const body = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
  };

  // Store the new pair (the backend may also rotate the refresh token).
  // A missing refresh_token just means "cookie carries it" — fail closed:
  // storeTokens() keeps a null slot, so getRefreshToken() reports none.
  storeTokens(body.access_token, body.refresh_token ?? refreshToken ?? undefined);
  return body.access_token;
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = getAccessToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

// ─── Response types ───────────────────────────────────────────────────────────

export interface PaginatedResponse<T> {
  data: T[];
  next_cursor?: string | null;
  has_more?: boolean;
  total?: number;
  items?: T[];
}

// ─── Error class ──────────────────────────────────────────────────────────────

export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isServerError(): boolean {
    return this.status >= 500;
  }
}

/**
 * Thrown when a DELETE memory wipe returns 204 with `X-Wipe-Failed: true`
 * (partial post-commit S3 sweep — rows are committed, some blobs remain for
 * the orphan-blob GC worker). Extends ApiError so existing `instanceof`
 * checks and `apiErrorMessage()` keep working; callers show a "partial
 * wipe, retry" state instead of success.
 *
 * NOTE: status is 204 (success range), so 4xx/5xx filters (`!res.ok`,
 * `isServerError`, status-range checks) never match — callers MUST catch
 * via `err instanceof PartialWipeError`, not status checks.
 */
export class PartialWipeError extends ApiError {
  constructor() {
    super("Partial wipe — some blobs left, retry", 204, null);
    this.name = "PartialWipeError";
  }
}

/**
 * Build a human-readable message from an API error body (FastAPI/RFC 7807).
 * FastAPI 422 `detail` is an array of { loc, msg, type } — flatten it into
 * `messages.0.content: Field required` style text instead of rendering
 * `[object Object]`. Permission denials come back as a NESTED detail object
 * (`{"detail": {"detail": "This action requires the 'x' permission."}}`) —
 * unwrap that too.
 */
function parseApiErrorMessage(body: unknown, status: number): string {
  if (!body || typeof body !== "object") return `Request failed with status ${status}`;
  const b = body as Record<string, unknown>;
  // 409 (idempotency-key reuse / content dedup) carries the prior job_id in
  // `detail.job_id` or top-level `job_id` — surface it so the user can poll
  // the existing job instead of duplicating the ingest.
  let conflictSuffix = "";
  if (status === 409) {
    const d = b.detail;
    const id =
      d && typeof d === "object" && !Array.isArray(d)
        ? (d as Record<string, unknown>).job_id
        : undefined;
    const jobId = typeof id === "string" ? id : b.job_id;
    if (typeof jobId === "string" && jobId) {
      conflictSuffix = ` — already ingested as job ${jobId}`;
    }
  }
  if (typeof b.message === "string") return b.message + conflictSuffix;
  if (typeof b.detail === "string") return b.detail + conflictSuffix;
  if (b.detail && typeof b.detail === "object") {
    const d = b.detail as Record<string, unknown>;
    if (typeof d.detail === "string") return d.detail + conflictSuffix;
    if (typeof d.message === "string") return d.message + conflictSuffix;
  }
  if (Array.isArray(b.detail)) {
    const parts = b.detail.slice(0, 3).map((item) => {
      if (!item || typeof item !== "object") return String(item);
      const e = item as Record<string, unknown>;
      // Keep numeric array indices so the loc path reads "messages.0.content",
      // not the lossy "messages.content".
      const loc = Array.isArray(e.loc)
        ? e.loc
            .filter(
              (p): p is string | number =>
                typeof p === "string" || typeof p === "number",
            )
            .slice(1)
            .join(".")
        : "";
      const msg = typeof e.msg === "string" ? e.msg : "";
      return loc ? `${loc}: ${msg}` : msg;
    }).filter(Boolean);
    if (parts.length) return parts.join("; ") + conflictSuffix;
  }
  if (typeof b.title === "string") return b.title + conflictSuffix;
  return `Request failed with status ${status}` + conflictSuffix;
}

/**
 * Standard error-message resolution for page load failures.
 * Maps 403 (admin-gated endpoint hit by a member JWT) to a clear message;
 * everything else falls through to the parsed API error text.
 */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.isForbidden ? "Admin access required" : err.message;
  }
  return fallback;
}

// ─── Core request helper ──────────────────────────────────────────────────────

/**
 * Pre-auth flows (login, signup, OTP, MFA, reset, verify, invite,
 * /health…) pass `skipAuthRetry: true`: their endpoints have no valid
 * token, so a 401 is a real answer ("wrong password") — never trigger
 * refresh-retry nor the redirect-to-login side effect. It also strips any
 * stored token so these endpoints never receive one. Authenticated
 * callers omit it and keep refresh semantics.
 */
interface RequestOptions extends RequestInit {
  skipAuthRetry?: boolean;
  /**
   * Opt-in: throw PartialWipeError on 204 + `X-Wipe-Failed: true`.
   * Only the memory-wipe path sets this; all other DELETEs ignore the header.
   */
  throwOnPartialWipe?: boolean;
}

/** Per-verb opt-out surface — deliberately narrow so callers can't send raw headers past the auth layer. */
type VerbOptions = Pick<RequestOptions, "skipAuthRetry" | "signal" | "throwOnPartialWipe">;

async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { skipAuthRetry, throwOnPartialWipe, ...init } = options;
  const method = (init.method ?? "GET").toUpperCase();
  // A mutation may have changed what a GET returns — invalidate the mutated
  // project's entries, not the whole cache (see invalidateProjectCacheForPath).
  if (method !== "GET") invalidateProjectCacheForPath(path);
  // Identity drives authz gating — never serve a stale role/permission set,
  // and personal config must reflect the latest PATCH. Both bypass the cache.
  const BYPASS_CACHE_PATHS = new Set(["/v1/auth/me", "/v1/me/config"]);
  const cacheable =
    method === "GET" && !skipAuthRetry && !BYPASS_CACHE_PATHS.has(path.split("?")[0]);
  const url = `${await ensureRuntimeConfig()}${path}`;
  if (cacheable) {
    const cached = getCacheGet(url);
    if (cached !== undefined) return cached as T;
  }
  const headers: Record<string, string> = {
    ...getAuthHeaders(),
    ...(init.headers as Record<string, string>),
  };
  if (skipAuthRetry) delete headers["Authorization"];

  let res = await fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });

  // 401 → silent token refresh (shared across concurrent requests), retry once
  if (res.status === 401 && !skipAuthRetry) {
    res = await refreshAndRetry((newToken) => {
      headers["Authorization"] = `Bearer ${newToken}`;
      return fetch(url, { ...init, credentials: "include", headers });
    });
  }

  // No content (204) — return empty. The memory wipe endpoint signals a
  // partial S3 sweep via `X-Wipe-Failed: true` on its 204 (never a body).
  // Only throw when the caller opted in via `throwOnPartialWipe` (memory-wipe
  // path) — api-keys revoke, archive, and other DELETEs ignore the header.
  if (res.status === 204) {
    if (throwOnPartialWipe && res.headers.get("X-Wipe-Failed") === "true") {
      throw new PartialWipeError();
    }
    return {} as T;
  }

  // Try to parse JSON body
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) {
    throw new ApiError(parseApiErrorMessage(body, res.status), res.status, body);
  }

  if (cacheable) {
    getCacheSet(url, body);
  }
  return body as T;
}

// ─── Typed helpers ────────────────────────────────────────────────────────────

/** GET request — concurrent calls for the same URL share one in-flight promise. */
export function get<T>(path: string, opts?: VerbOptions): Promise<T> {
  // Abortable callers bypass sharing: aborting shared state would cancel a
  // sibling component's read. The signal still flows into fetch via request().
  if (opts?.signal) return request<T>(path, { method: "GET", ...opts });
  const key = `${path}::${opts?.skipAuthRetry === true ? "anon" : "auth"}`;
  const running = _inflight.get(key);
  if (running) return running as Promise<T>;
  const pending = request<T>(path, { method: "GET", ...opts }).finally(() => {
    if (_inflight.get(key) === pending) _inflight.delete(key);
  });
  _inflight.set(key, pending);
  return pending;
}

/** POST request */
export function post<T>(path: string, data?: unknown, opts?: VerbOptions): Promise<T> {
  return request<T>(path, {
    method: "POST",
    body: data !== undefined ? JSON.stringify(data) : undefined,
    ...opts,
  });
}

/** PUT request */
export function put<T>(path: string, data?: unknown, opts?: VerbOptions): Promise<T> {
  return request<T>(path, {
    method: "PUT",
    body: data !== undefined ? JSON.stringify(data) : undefined,
    ...opts,
  });
}

/** PATCH request */
export function patch<T>(path: string, data?: unknown, opts?: VerbOptions): Promise<T> {
  return request<T>(path, {
    method: "PATCH",
    body: data !== undefined ? JSON.stringify(data) : undefined,
    ...opts,
  });
}

/** DELETE request. A partial memory wipe (204 + `X-Wipe-Failed: true`) throws PartialWipeError instead of resolving. */
export function del<T = void>(
  path: string,
  opts?: VerbOptions & { body?: unknown },
): Promise<T> {
  const { body, ...rest } = opts ?? {};
  return request<T>(path, {
    method: "DELETE",
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...rest,
  });
}

/**
 * DELETE /v1/projects/{id}/memory — GDPR wipe (confirm-gated, always 204).
 * Resolves on full wipe; throws PartialWipeError when the backend reports
 * `X-Wipe-Failed: true` so the UI shows "partial wipe, retry" instead of
 * success. Status is 204 (not 4xx/5xx), so callers MUST catch via
 * `err instanceof PartialWipeError`, not status checks.
 */
export function deleteProjectMemory(projectId: string): Promise<void> {
  return del<void>(`/v1/projects/${encodeURIComponent(projectId)}/memory`, {
    body: { confirm: projectId },
    throwOnPartialWipe: true,
  });
}

// ── File Upload ─────────────────────────────────────────────────────────

/**
 * Upload a JSON payload with binary file attachments via multipart/form-data.
 *
 * Used by the memory ingestion endpoint which accepts both structured
 * message data and file blobs in a single request.
 *
 * @param path - API path (e.g. `/v1/projects/${id}/memory`).
 * @param payload - JSON-serializable object (the IngestMemoryRequest).
 * @param files - Array of File objects to attach as blobs.
 * @returns Parsed response body.
 */
/**
 * Build a fresh multipart body per attempt — a FormData consumed by one
 * fetch cannot be re-sent, so the 401 retry must rebuild it, not reuse it.
 */
function buildUploadBody(
  payload: Record<string, unknown>,
  files: File[],
): FormData {
  const formData = new FormData();
  formData.append("data", JSON.stringify(payload));

  for (const file of files) {
    formData.append("blobs", file);
  }
  return formData;
}

async function uploadWithBlobs<T>(
  path: string,
  payload: Record<string, unknown>,
  files: File[],
  opts?: Pick<RequestOptions, "signal">,
): Promise<T> {
  const url = `${await ensureRuntimeConfig()}${path}`;
  invalidateProjectCacheForPath(path); // multipart upload mutates server state — same rule as request()
  const headers = getAuthHeaders();
  // No Content-Type header — let the browser set the multipart boundary.
  delete headers["Content-Type"];
  let res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers,
    body: buildUploadBody(payload, files),
    signal: opts?.signal,
  });

  // 401 → same shared refresh-and-retry path as request()
  if (res.status === 401) {
    res = await refreshAndRetry((newToken) => {
      headers["Authorization"] = `Bearer ${newToken}`;
      return fetch(url, {
        method: "POST",
        credentials: "include",
        headers,
        body: buildUploadBody(payload, files),
        signal: opts?.signal,
      });
    });
  }

  if (res.status === 204) return {} as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(parseApiErrorMessage(body, res.status), res.status, body);
  }
  return body as T;
}

// ─── Pagination helpers ───────────────────────────────────────────────────────

/** Sort direction — mirrors the backend `SortDir` Literal (`asc`|`desc`). */
export type SortDirection = "asc" | "desc";

export interface CursorPageParams {
  limit?: number;
  cursor?: string;
  sort_by?: string;
  sort_dir?: SortDirection;
}

export interface OffsetPageParams {
  limit?: number;
  offset?: number;
  sort_by?: string;
  sort_dir?: SortDirection;
}

/**
 * Append `sort_by`/`sort_dir` to an in-progress query — the single choke
 * point every list fetcher uses so no endpoint forgets sort params.
 */
export function appendSortParams(
  params: URLSearchParams,
  sortBy: string,
  sortDir: SortDirection,
): URLSearchParams {
  params.set("sort_by", sortBy);
  params.set("sort_dir", sortDir);
  return params;
}

// ─── Auth endpoints ───────────────────────────────────────────────────────────

export interface SignupResponse {
  email: string;
  message: string;
}

/** Normalise API responses that might use `data`, `items`, or be a bare array. */
export function extractList<T>(response: unknown): T[] {
  if (Array.isArray(response)) return response as T[];
  if (!response || typeof response !== "object") return [];
  const obj = response as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data as T[];
  if (Array.isArray(obj.items)) return obj.items as T[];
  return [];
}

// ─── Invite endpoints (admin invites → magic-link password set) ──────────────

export interface InviteInfo {
  email: string;
  name: string;
}

export interface TokenPair {
  access_token: string;
  /** Omitted when the httpOnly cookie carries the session — storeTokens() treats it as cookie-refresh. */
  refresh_token?: string;
}

/**
 * POST /v1/auth/invites/info — resolve an invite token to the invitee's
 * profile. Unauthenticated: the token travels in the BODY, never the URL.
 */
export function getInviteInfo(token: string): Promise<InviteInfo> {
  return post<InviteInfo>("/v1/auth/invites/info", { token }, { skipAuthRetry: true });
}

/**
 * POST /v1/auth/invites/accept — set the invitee's password and complete the
 * invite flow. Success is a fresh login: any stale session is deliberately
 * overwritten by the new token pair (clear → store).
 */
export async function acceptInvite(
  token: string,
  password: string,
): Promise<TokenPair> {
  const tokens = await post<TokenPair>(
    "/v1/auth/invites/accept",
    { token, password },
    { skipAuthRetry: true },
  );
  clearTokens();
  storeTokens(tokens.access_token, tokens.refresh_token);
  return tokens;
}

/** POST /v1/admin/users/invite — admin only; emails the invite link. */
export function inviteUser(email: string, name: string): Promise<unknown> {
  return post("/v1/admin/users/invite", { email, name });
}

/** DELETE /v1/admin/users/invites/{id} — admin only; revokes a pending invite. */
export function revokeInvite(userId: string): Promise<void> {
  return del(`/v1/admin/users/invites/${userId}`);
}

// ─── Personal config (my overrides over system defaults) ────────────────────

/**
 * Personal config lives on the caller — single-user ownership, no org.
 * GET/PATCH /v1/me/config is the personal override layer; anything not
 * overridden falls back to system defaults. A `null` PATCH value clears an
 * override so the system default applies again.
 */
export interface MyConfigResponse {
  /** Only the keys the user explicitly set (empty when none). */
  override: Record<string, unknown>;
  /** Merged user ⊕ system view actually applied. */
  effective: Record<string, unknown>;
  /** Fields managed at the system level (read-only for this caller). */
  system_managed_fields?: string[];
}

/** GET /v1/me/config — the caller's personal config overrides (canonical; no alias). */
export function getMyConfig(): Promise<MyConfigResponse> {
  return get<MyConfigResponse>("/v1/me/config");
}

/**
 * PATCH /v1/me/config — update personal overrides (`null` clears one).
 * Backend UserConfigUpdate requires the `{config: {...}}` envelope —
 * never send the raw dict.
 */
export function updateMyConfig(
  data: Record<string, unknown>,
): Promise<MyConfigResponse> {
  return patch<MyConfigResponse>("/v1/me/config", { config: data });
}

/**
 * Enrichment gate block (`enrichment_gate` on personal config via
 * getMyConfig/updateMyConfig and on GET /admin/platform-config/defaults). Sent
 * as a whole block; `null` clears the override back to the defaults.
 * (The platform-level gate on /admin/system/config is gone — the backend
 * no longer accepts or returns `enrichment_gate` there.)
 */
export interface EnrichmentGateBlock {
  enabled: boolean;
  threshold: number;
}

/** Fallback gate display when neither the override nor the defaults layer carries a block. */
export const ENRICHMENT_GATE_DEFAULTS: EnrichmentGateBlock = {
  enabled: false,
  threshold: 0.5,
};

/**
 * Org/personal enrichment_gate override: a block, or null to clear back to
 * the defaults.
 */
export type EnrichmentGateOverride = EnrichmentGateBlock | null;

/**
 * POST /v1/auth/change-password — rotates the token pair and clears the
 * `must_change_password` flag. Success is a fresh session: overwrite tokens
 * exactly like acceptInvite, never merge with a stale pair.
 */
export async function changePassword(
  old_password: string,
  new_password: string,
): Promise<TokenPair> {
  const tokens = await post<TokenPair>("/v1/auth/change-password", {
    old_password,
    new_password,
  });
  clearTokens();
  storeTokens(tokens.access_token, tokens.refresh_token);
  return tokens;
}

// ─── Project pin endpoints ────────────────────────────────────────────────────

/**
 * POST /v1/projects/{id}/pin — pin a project (idempotent, 204).
 * 4th pin → 422; non-member/archived → 404.
 */
export function pinProject(id: string): Promise<void> {
  return post<void>(`/v1/projects/${encodeURIComponent(id)}/pin`);
}

/** DELETE /v1/projects/{id}/pin — unpin a project (always 204). */
export function unpinProject(id: string): Promise<void> {
  return del<void>(`/v1/projects/${encodeURIComponent(id)}/pin`);
}

// ─── Extraction schema endpoints ────────────────────────────────────────────

export type ExtractionSchemaType = "structured" | "classification";

export interface ExtractionSchema {
  id: string;
  user_id: string;
  name: string;
  type: string;
  json_schema: Record<string, unknown>;
  prompt_template: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ExtractionSchemaListResponse {
  data: ExtractionSchema[];
  total: number;
}

export interface CreateSchemaRequest {
  name: string;
  json_schema: Record<string, unknown>;
  type?: ExtractionSchemaType;
  prompt_template?: string | null;
}

export interface UpdateSchemaRequest {
  name?: string;
  json_schema?: Record<string, unknown>;
  prompt_template?: string | null;
  is_active?: boolean;
}

export interface PreviewSchemaRequest {
  json_schema: Record<string, unknown>;
  sample_text: string;
}

/** POST /v1/admin/schemas/preview — tolerant shape; the server may return the
 *  extraction under `data`, `extracted`, or `result`. */
export interface PreviewSchemaResponse {
  data?: unknown;
  extracted?: unknown;
  result?: unknown;
  validation_errors?: Array<string | { loc?: Array<string | number>; msg?: string; message?: string }>;
  [key: string]: unknown;
}

export interface SchemaTemplate {
  key: string;
  name: string;
  description: string;
  json_schema: Record<string, unknown>;
  sample_text: string;
}

/** GET /v1/admin/schemas — list schemas for the user, optional filters. */
export function listSchemas(params?: {
  type?: ExtractionSchemaType;
  is_active?: boolean;
  sort_by?: string;
  sort_dir?: SortDirection;
}): Promise<ExtractionSchemaListResponse> {
  const query = new URLSearchParams();
  if (params?.type) query.set("type", params.type);
  if (params?.is_active !== undefined) query.set("is_active", String(params.is_active));
  if (params?.sort_by) query.set("sort_by", params.sort_by);
  if (params?.sort_dir) query.set("sort_dir", params.sort_dir);
  const suffix = query.size ? `?${query}` : "";
  return get<ExtractionSchemaListResponse>(`/v1/admin/schemas${suffix}`);
}

/** GET /v1/admin/schemas/{id} — single schema scoped to the user. */
export function getSchema(id: string): Promise<ExtractionSchema> {
  return get<ExtractionSchema>(`/v1/admin/schemas/${encodeURIComponent(id)}`);
}

/** POST /v1/admin/schemas — create a new schema (201). */
export function createSchema(data: CreateSchemaRequest): Promise<ExtractionSchema> {
  return post<ExtractionSchema>("/v1/admin/schemas", data);
}

/** PUT /v1/admin/schemas/{id} — update a schema; `type` is immutable. */
export function updateSchema(
  id: string,
  data: UpdateSchemaRequest,
): Promise<ExtractionSchema> {
  return put<ExtractionSchema>(`/v1/admin/schemas/${encodeURIComponent(id)}`, data);
}

/** DELETE /v1/admin/schemas/{id} — soft-delete (is_active → false, 204). */
export function deleteSchema(id: string): Promise<void> {
  return del<void>(`/v1/admin/schemas/${encodeURIComponent(id)}`);
}

/** POST /v1/admin/schemas/preview — dry-run a schema against sample text. */
export function previewSchema(
  data: PreviewSchemaRequest,
): Promise<PreviewSchemaResponse> {
  return post<PreviewSchemaResponse>("/v1/admin/schemas/preview", data);
}

/** GET /v1/admin/schemas/templates — starter templates for the builder gallery.
 *  Backend returns a bare array; a `{data:[...]}` envelope is tolerated. */
export async function getTemplates(): Promise<SchemaTemplate[]> {
  const raw = await get<unknown>("/v1/admin/schemas/templates");
  return extractList<SchemaTemplate>(raw);
}

// ─── Admin stats ──────────────────────────────────────────────────────────────

/** Aggregate counts for the dashboard overview (GET /v1/admin/stats). */
export interface AdminStats {
  user_id: string;
  total_episodes: number;
  total_sessions: number;
  total_facts: number;
  total_extractions: number;
  total_observations: number;
  total_classifications: number;
}

export interface AdminStatsParams {
  days?: number;
  from?: string;
  to?: string;
  project_id?: string;
  /** Platform scope — viewer-selected user (platform:manage only). */
  user_id?: string;
}

/** GET /v1/admin/stats — windowed aggregate counts, optional project scope. */
export function getAdminStats(params: AdminStatsParams = {}): Promise<AdminStats> {
  const query = new URLSearchParams();
  if (params.from && params.to) {
    query.set("from", params.from);
    query.set("to", params.to);
  } else if (params.days !== undefined) {
    query.set("days", String(params.days));
  }
  if (params.project_id) query.set("project_id", params.project_id);
  if (params.user_id) query.set("user_id", params.user_id);
  const suffix = query.size ? `?${query}` : "";
  return get<AdminStats>(`/v1/admin/stats${suffix}`);
}

// ─── LLM usage (tracking-only) ──────────────────────────────────────────────

/**
 * One metered LLM call. Tracking-only: token counts + duration, no
 * cost/billing/credit fields exist on this contract by design.
 */
export interface LlmUsageRow {
  id: string;
  created_at: string;
  /** Worker name; some deployments return `task_type` instead — both tolerated. */
  worker: string;
  task_type?: string;
  provider: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  duration_ms: number;
  project_id?: string | null;
  episode_id?: string | null;
  session_id?: string | null;
}

export interface LlmUsageSummary {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_duration_ms: number;
}

export interface LlmUsageResponse {
  data: LlmUsageRow[];
  total: number;
  summary: LlmUsageSummary;
}

export interface LlmUsageParams extends OffsetPageParams {
  days?: number;
  from?: string;
  to?: string;
  project_id?: string;
  /** Platform scope — viewer-selected user (platform:manage only). */
  user_id?: string;
  worker?: string;
  model?: string;
  group_by?: "day";
}

/** GET /v1/admin/llm-usage — offset-paginated, server-side sorted. */
export function getLlmUsage(params: LlmUsageParams = {}): Promise<LlmUsageResponse> {
  const query = new URLSearchParams();
  if (params.days !== undefined) query.set("days", String(params.days));
  if (params.from) query.set("from", params.from);
  if (params.to) query.set("to", params.to);
  if (params.project_id) query.set("project_id", params.project_id);
  if (params.user_id) query.set("user_id", params.user_id);
  if (params.worker) query.set("worker", params.worker);
  if (params.model) query.set("model", params.model);
  if (params.group_by) query.set("group_by", params.group_by);
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.offset !== undefined) query.set("offset", String(params.offset));
  if (params.sort_by) appendSortParams(query, params.sort_by, params.sort_dir ?? "desc");
  const suffix = query.size ? `?${query}` : "";
  return get<LlmUsageResponse>(`/v1/admin/llm-usage${suffix}`);
}

// ─── Session extraction endpoints ─────────────────────────────────────────────
// Mirrors core schemas/structured_extractions.py + routers/structured_extractions.py.

/** One structured extraction result for an episode in a session. */
export interface StructuredExtraction {
  id: string;
  session_id: string;
  episode_id: string;
  schema_id: string | null;
  data: Record<string, unknown>;
  created_at: string;
}

/**
 * GET .../structured-extractions → {items,total,next_cursor,has_more}.
 * Empty items when no episode was processed by the extract_structured
 * worker yet (or no schemas are configured) — that is a 200, not a 404.
 */
export interface StructuredExtractionListResponse {
  items: StructuredExtraction[];
  total: number;
  next_cursor?: string | null;
  has_more?: boolean;
}

/**
 * GET /v1/projects/{pid}/sessions/{sid}/structured-extractions — cursor
 * paginated (limit 1–500, enforced server-side), optional sort.
 * Shares the 30s GET cache, in-flight dedupe, and 401 refresh-retry.
 */
export function listSessionExtractions(
  projectId: string,
  sessionId: string,
  params: CursorPageParams = {},
  opts?: VerbOptions,
): Promise<StructuredExtractionListResponse> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.cursor) query.set("cursor", params.cursor);
  if (params.sort_by) appendSortParams(query, params.sort_by, params.sort_dir ?? "asc");
  const suffix = query.size ? `?${query}` : "";
  return get<StructuredExtractionListResponse>(
    `/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/structured-extractions${suffix}`,
    opts,
  );
}

/**
 * GET .../structured-extractions/{episodeId} — 404 when the episode is
 * unprocessed; callers use err.isNotFound for the empty state.
 */
export function getSessionExtraction(
  projectId: string,
  sessionId: string,
  episodeId: string,
  opts?: VerbOptions,
): Promise<StructuredExtraction> {
  return get<StructuredExtraction>(
    `/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/structured-extractions/${encodeURIComponent(episodeId)}`,
    opts,
  );
}

// ─── Session classification endpoints (parity read) ───────────────────────────
// Mirrors core schemas/classifications.py + routers/classifications.py.
// Same session-scoped cursor shape as extractions, except the list envelope
// key is `data` (backend contract), not `items`.

/** One dialog classification result for an episode in a session. */
export interface SessionClassification {
  id: string;
  episode_id: string;
  intent: string | null;
  emotion: string | null;
  valence: string | null;
  arousal: string | null;
  confidence: number;
  message: string;
  role: string;
  created_at: string;
}

/** GET .../classifications → {data,total,next_cursor,has_more}. */
export interface SessionClassificationListResponse {
  data: SessionClassification[];
  total: number;
  next_cursor?: string | null;
  has_more?: boolean;
}

/**
 * GET /v1/projects/{pid}/sessions/{sid}/classifications — cursor paginated
 * (limit 1–500, enforced server-side), optional sort.
 */
export function listSessionClassifications(
  projectId: string,
  sessionId: string,
  params: CursorPageParams = {},
  opts?: VerbOptions,
): Promise<SessionClassificationListResponse> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.cursor) query.set("cursor", params.cursor);
  if (params.sort_by) appendSortParams(query, params.sort_by, params.sort_dir ?? "asc");
  const suffix = query.size ? `?${query}` : "";
  return get<SessionClassificationListResponse>(
    `/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/classifications${suffix}`,
    opts,
  );
}

/**
 * GET .../classifications/{episodeId} — 404 when the episode has not been
 * classified yet; callers use err.isNotFound for the empty state.
 */
export function getSessionClassification(
  projectId: string,
  sessionId: string,
  episodeId: string,
  opts?: VerbOptions,
): Promise<SessionClassification> {
  return get<SessionClassification>(
    `/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/classifications/${encodeURIComponent(episodeId)}`,
    opts,
  );
}

// ─── Re-export base URL for edge cases ───────────────────────────────────────

export { API_BASE, getAccessToken, storeTokens, clearTokens, uploadWithBlobs, hasRefreshCredential };
