# Changelog

## 1.1.0

### Minor Changes

- Release 1.1.0 aggregating the 32 changelog fragments accumulated since 1.0.1.
  
  **⚠️ BREAKING CHANGES:**
  
  - **BREAKING (member-add-by-email):** The project members Add dialog is email-first: email input with debounced lookup over preloaded users, matched active user shows a preview with Add, a pending invite blocks with guidance, and unknown emails branch on `GET /v1/auth/registration-status` (open shows Invite-and-Add in a single click, invite_only shows an ask-superadmin message only). BREAKING: member add POST now sends `{email, role: member}`; the old `user_id` payload 422s.
  - **BREAKING (member-approval-required):** Project member invites are email-first with invitee approval: POST sends `{email, role}`, the invitee lands as `pending` (Pending badge in the members table, revocable via DELETE) until they approve, and pending invitations are approved/declined from the new Account → Project invitations surface (`GET /v1/me/project-approvals`). BREAKING: add-member no longer activates immediately — pending members have no project access until approval.
  - **BREAKING (registration-org-tab):** The platform Registration control moved from the superadmin console (`/superadmin/config/registration`) to a superadmin-only Registration tab on the org-config Configuration page (`/settings/org-config/registration`, card and GET/PATCH behaviour unchanged). The `/superadmin/config/runtime` route, the now-empty `/superadmin` section (layout, Platform Admin nav entry, breadcrumb branch) were deleted. BREAKING: `/superadmin/config/registration` and `/superadmin/config/runtime` no longer exist; update bookmarks and the Platform Admin nav entry.
  - **BREAKING (remove-blob-storage-settings):** Removed the per-org Blob Storage settings UI (settings page deleted, layout tab removed). Blob storage is now configured globally via `OZ_S3_*` environment variables. BREAKING: org-level blob storage settings are no longer exposed in the dashboard.
  - **BREAKING (remove-llm-reranker-system-defaults):** Removed the platform enrichment gate and the superadmin Defaults tab entirely (`/superadmin/config` route deleted — tabs are now Registration + Runtime only, Platform Admin nav points at Registration). The org `enrichment_gate` override changes from tri-state boolean|null to an `{enabled, threshold}` block (null clears to defaults) on the org-config Enrichment page, and onboarding prefills an editable gate card from `GET /admin/org/config/defaults` (fallback `{enabled: false, threshold: 0.5}`). BREAKING: `PATCH /admin/system/config` no longer accepts `enrichment_gate` (or its old `model` field); `PATCH /v1/me/config` no longer accepts boolean `enrichment_gate`.
  - **BREAKING (remove-overrides-overview):** Removed the My Overrides overview tab from the Configuration page (`/settings/org-config`) — per-tab staged resets already cover resets, making the overview list redundant. The Configuration nav entry now points at `/settings/org-config/llm`. BREAKING: bookmarks to the exact path `/settings/org-config` now redirect to `/settings/org-config/llm`.
  - **BREAKING (remove-registration-approval):** ⚠️ BREAKING: Approval registration mode removed — the option is gone from Platform Config → Registration, the signup pending-approval screen is gone, and add-member approval guidance is gone. Open and Invite only are unchanged; project invitations are unaffected.
  
  **Features:**
  
  - Add Danger Zone wipe button to the project settings page with `PartialWipeError` for partial failures and opt-in `throwOnPartialWipe` that throws instead of returning partial results.
  - Serve the analytics snippet as a static file so page tracking loads without an extra client-side request chain.
  - Add Labs tab (`/settings/org-config/labs`) to org config: moves the enrichment gate block (Enabled switch + threshold slider) out of the Enrichment tab into Labs with an inline note that upcoming feature switches will appear there, leaving Enrichment with the nine pipeline toggles only.
  - Show a degraded banner in the playground when ingest returns 409, reusing the returned `job_id` with a disambiguating suffix so the stuck upload can be retried without losing context.
  - User detail page shows an "Invited by" row with the inviter's name, only for invited users.
  - Load the API base URL from runtime `/config.json` with the build-time `NEXT_PUBLIC_API_URL` as fallback, enabling same-image multi-env deploys.
  - Split the superadmin System Configuration page (`/superadmin/config`) into three nested-route tabs mirroring the org-config pattern: System Configuration (non-secret defaults, enrichment gate, and enrichment toggles saved via `PATCH /admin/system/config`), Registration (mode loaded from `GET /admin/system/registration` with 404 fallback to `GET /v1/auth/registration-status`, saved via `PATCH /admin/system/registration`), and Runtime (read-only masked secrets from `GET /admin/system/settings` with per-key reveal). Tab switches route through the shared `useConfigDirty().navigate` unsaved-changes guard and each editable tab owns a `StickySaveBar`.
  - Add System enrichment toggles editor and editable Registration card to the superadmin System Config page (`/superadmin/config`): nine platform default enrichment switches (all-True when unset) saved via the existing `enrichment` field on `PATCH /admin/system/config`, plus the registration mode loaded from `GET /admin/system/registration` (falling back to `GET /v1/auth/registration-status` on older backends, defaulting to `invite_only`) and saved via `PATCH /admin/system/registration` as an open/invite_only/approval select.
  
  **Changes:**
  
  - Format numbers and dates with shared `Intl` formatters, replacing the bespoke `format.ts` helpers for locale-correct output.
  - Move project invitations from the account tab (`/account/approvals`) to a first-class Projects-group nav entry (`/invitations`, bottom section inside a project) with a sidebar pending-count badge; `/account/approvals` redirects to `/invitations`.
  
  **Bug fixes:**
  
  - Widen `isAdmin` to include superadmin; encode project IDs in download/preview URLs; dedupe in-flight GETs with shared `AbortSignal` support; rebuild `FormData` on 401 upload retry.
  - Remove duplicated local `formatFileSize` in `BlobCard`; import the shared helper from `@/lib/utils` instead.
  - Fix stored-XSS via malicious blob `download_url`: only `https:` absolute URLs and same-origin relative paths (`/…`) render as clickable links or image sources; anything else renders a non-clickable placeholder.
  - Fix the unsaved-config guard missing updates by tracking dirty state in a `useEffect`, so navigation prompts fire reliably.
  - Point `use-connection-test` at `POST /admin/org/config/test` instead of the removed `POST /v1/me/config/test`, with the test `domain` narrowed to `llm | graph` and empty-string fields stripped from the payload.
  - Fix doubled node labels in the force graph and batch hull redraws on `requestAnimationFrame` to stop flicker during simulation ticks.
  - Show a system-managed badge instead of the FalkorDB URL input on the org-config graph page using `system_managed_fields` from `GET /v1/me/config` (was hardcoded to empty).
  - Pin Node to 22.14.0 across deploy.yml, Dockerfile, and .nvmrc so CI, Docker builds, and local dev run the same runtime (infra-only, no user-facing change).
  - Fetch pinned projects with `Promise.allSettled` so one failing project no longer drops the whole pinned list.
  - Abort the in-flight playground upload when the ingest tab unmounts to avoid orphaned requests.
  - Fix playground file picker dropping files on rapid multi-select by merging with a functional `setSelectedFiles` update.
  - Cap playground ingest uploads at 10 files and 200 MB total (per-file 50 MB kept) with a clear error, and wire an `AbortController` through `uploadWithBlobs` so in-flight uploads can be cancelled.
  - Refetch sidebar enrichment status on window focus so stale pipeline badges correct themselves without a page reload.
  - Keep access tokens memory-only while persisting only the refresh token in `localStorage`; re-login on 422 refresh responses.
  - Document the token-storage XSS surface and httpOnly-cookie migration path in `api-client`: short-lived in-memory access-token copy, no token logging, single `tokenStorage` swap spot.

## 1.0.1

### Patch Changes

- 28250b9: Centralized token access behind tokenStorage single-swap for future httpOnly-cookie migration with credentials:include on all fetch sites, and bounded the GET cache with expiry-delete + 200-entry LRU while preserving 30s TTL and /v1/auth/me bypass.
- 226616a: Centralized email validation for sign-in and sign-up so invalid addresses now show an inline error instead of a failed server round-trip.
- 226616a: Added short-lived caching for session data so revisiting tabs reuses recent results instead of refetching everything.
- 3637a9d: Add security headers (`X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, minimal CSP) in `next.config.ts`. Tokens stay in `localStorage` for now — the httpOnly-cookie migration needs a backend change and is out of scope.
- 226616a: Reduced the session graph bundle size and scoped session tabs to the active session for faster loading.
- 3637a9d: Add a CI `test` job (`npm ci` + `npm test`) on pull requests, and pass `NEXT_PUBLIC_API_URL` as a compose `build.args` (with a rebuild-on-domain-change note) since the value is baked at build time.

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This changelog is managed by [Changesets](https://github.com/changesets/changesets)
with `@changesets/changelog-github`. Fragments live in `.changeset/*.md` and are
consumed on `npx changeset version`.

## [Unreleased]

## 1.0.0 — 2026-10-22

### Major Changes

- Stable v1.0.0 release.

### Patch Changes

- Fix the audit log page getting stuck in its loading state and rendering
  stale rows when a background refresh resolves after a foreground filter
  change.
- Route 401 sign-outs through client-side navigation instead of a full page
  reload, preserving app shell state. The redirect stays scoped to the
  authenticated layout.
- Read dev origins from the environment instead of a committed LAN IP, and
  use the email keyboard with email autocomplete on the login form.
- Remove the email and session parameters from the URL once the MFA
  challenge loads, keeping the values in component state.
- Refresh the session once before signing out after a transient refresh
  failure, and show a retry/offline state instead of a blank screen.
- Add root error and loading boundaries and give the login and invite
  loading states real skeletons instead of blank screens.
- Rebuild the request body from stored args before retrying after a 401
  refresh, so FormData uploads no longer fail on token renewal. Debounce
  the command palette search (100ms, 2-char minimum, only while open) with
  stale response guards and in-flight abort. Encode graph node ids in
  navigation URLs. Cache the access token in memory to avoid repeated
  cookie reads, and fail closed (sign out) when a refresh is rejected so a
  stale session can no longer linger. Note: legacy `openzync_token` cookie
  sessions will need to re-authenticate once against the `__Host-` prefixed
  cookie.
- Load older chat messages through the backend keyset cursor instead of
  re-fetching the whole prefix, and stop distinct id-less messages with
  equal text from collapsing into one. The initial page is now the newest
  100 messages; display order is unchanged.
- Install @changesets/cli + @changesets/changelog-github, add
  .changeset/config.json (repo openzync/openzync-frontend,
  privatePackages.version=true), seed CHANGELOG.md (Keep a Changelog), add
  npm scripts and CI jobs for changesets.

## 0.1.0 — 2026-08-30

- Initial release.
