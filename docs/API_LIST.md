# Backend API Inventory

Complete inventory of all HTTP endpoints implemented in `d:\escalator\backend\src`, derived directly from the route and controller source files.

## Changes Since Last Version

Summary of all endpoint changes since the 40-endpoint baseline used for the Word documentation (`SUPER_ADMIN` endpoints under `/api/super-admins` and `POST /api/auth/login`, `POST /api/auth/logout`, `PATCH /api/auth/password`, `GET /api/health`, `PATCH /api/organizations/:id/status`, `GET /api/users/:id/access`, `PUT /api/users/:id/access`, and `PATCH /api/users/:id/password` are unchanged):

1. **Auth — `GET /api/auth/me`**
   - Response `data` now includes notification settings: `emails` (`string[]`), `mobile` (`string | null`), `emailNotificationEnabled` (`boolean`), and `smsNotificationEnabled` (`boolean`).
2. **Organizations — `GET /api/organizations/:id`, `POST /api/organizations`, `PATCH /api/organizations/:id`**
   - Every returned `Place` object in `places[]` now includes `maintenanceSince` (`Date | null`).
   - `underMaintenance` and `maintenanceSince` are hardware-managed via the MQTT microservice and are ignored if supplied on `POST /api/organizations` or `PATCH /api/organizations/:id`.
   - Confirmed no hard delete endpoints exist for `Organization`, `Place`, `Device`, or `User` (deactivation uses `isActive: false` or device `RETURNED`/`RETIRED` flows).
3. **Places — `GET /api/places`, `GET /api/places/:id`**
   - Every returned `Place` object now includes `maintenanceSince` (`Date | null`).
4. **Admins — `GET /api/admins`, `GET /api/admins/:id`, `POST /api/admins`, `PATCH /api/admins/:id`, `PUT /api/admins/:id/organizations`, `PATCH /api/admins/:id/status`**
   - All 6 Admin endpoints now return `emails`, `mobile`, `emailNotificationEnabled`, and `smsNotificationEnabled`.
   - `POST /api/admins` and `PATCH /api/admins/:id` accept and validate `emails` (string array, trimmed, lowercased, deduplicated, max 5 unique emails, max 50 raw entries), `mobile` (optional string or `null`, trimmed, optional leading `+` with spaces and dashes stripped, stored digits-only 10 to 15 digits, empty string becomes `null`; SMS gateway format verified when SMS is configured), `emailNotificationEnabled` (`boolean`), and `smsNotificationEnabled` (`boolean`).
   - Merged notification consistency check rejects enabling email notifications with empty `emails` (`400` `"Add at least one email before enabling email notifications."`) or enabling SMS notifications with `null` `mobile` (`400` `"Add a mobile number before enabling SMS notifications."`).
5. **Users — `GET /api/users`, `GET /api/users/:id`, `POST /api/users`, `PATCH /api/users/:id`, `PATCH /api/users/:id/status`**
   - All 5 endpoints now return `emails`, `mobile`, `emailNotificationEnabled`, and `smsNotificationEnabled`.
   - `POST /api/users` and `PATCH /api/users/:id` accept and validate the same notification fields and merged consistency rules as Admins.
   - `PATCH /api/users/:id` empty-update `400` error message is `"At least one editable field is required."`.
6. **Devices — All 9 endpoints (`GET /api/devices`, `GET /api/devices/:id`, `POST /api/devices`, `PATCH /api/devices/:id`, `POST /api/devices/:id/assign`, `POST /api/devices/:id/reassign`, `POST /api/devices/:id/return`, `POST /api/devices/return`, `PATCH /api/devices/:id/status`)**
   - **`lastHealthAt` & `lastHealth`:** All 9 device responses now include `lastHealthAt` (`Date | null`) alongside `lastSeenAt` (`Date | null`). `lastHealth` (`Json | null`) is included ONLY in `GET /api/devices/:id` when called by `SUPER_ADMIN` (`ADMIN` never receives `lastHealth` or `streamUrl`).
   - **`serialNo` validation (`POST /api/devices`, `PATCH /api/devices/:id`):** Explicitly trims `serialNo` and rejects empty strings, whitespace, `/`, `+`, and `#` (`400` `"Serial number cannot contain whitespace or the characters /, +, or #."`) before enforcing 3 to 64 characters (`/^[A-Za-z0-9._-]+$/`).
   - **`serialNo` lock (`PATCH /api/devices/:id`):** Locks the device row with `SELECT ... FOR UPDATE` and blocks changing `serialNo` (`409` `"Cannot change serialNo after the device has been assigned or has alerts or commands."`) once the device has any `DeviceAssignment`, `Alert`, or `DeviceCommand` rows.
7. **Super Admins, Admins & Users — `password` field in list/get responses**
   - `GET /api/super-admins`, `GET /api/super-admins/:id`, `GET /api/admins`, `GET /api/admins/:id`, `GET /api/users`, and `GET /api/users/:id` now include `password` (`string`, plain text per schema project decision). Access scoping is unchanged (`SUPER_ADMIN` accesses all three; `ADMIN` only sees `USER`s in assigned organizations).
8. **Alerts & SFTP Media Proxy — 5 new endpoints (`/api/alerts`)**
   - Added `GET /api/alerts`, `GET /api/alerts/summary`, `GET /api/alerts/:id`, `GET /api/alerts/:id/image`, and `GET /api/alerts/:id/video` scoped by `getAlertFilter(user)` in `src/utils/access.js` (out-of-scope IDs and filters return `404`).
   - Added optional `SFTP_*` environment variables (names only): `SFTP_HOST`, `SFTP_PORT`, `SFTP_USERNAME`, `SFTP_PASSWORD`, `SFTP_BASE_PATH`, `SFTP_IMAGE_DIR`, `SFTP_VIDEO_DIR`, `SFTP_TIMEOUT_MS`, `SFTP_MAX_CONNECTIONS`, `SFTP_HOST_KEY_SHA256` (accepts hex with or without colons, or base64, with or without `SHA256:` prefix).
9. **Device Commands & SUPER_ADMIN Notification Fields — 3 new endpoints (`/api/devices/:id/commands`)**
   - Added `POST /api/devices/:id/commands`, `GET /api/devices/:id/commands/:requestId`, and `GET /api/devices/:id/commands` (`SUPER_ADMIN` only). In-flight `409` includes `data: { requestId }`.
   - Added optional backend env vars (names only): `RABBITMQ_URL`, `RABBITMQ_COMMAND_EXCHANGE` (default `escalator.commands`), `RABBITMQ_COMMAND_QUEUE` (default `escalator.commands`), `COMMAND_RESPONSE_TIMEOUT_SECONDS` (default `60`).
   - Added `emails`, `mobile`, `emailNotificationEnabled`, and `smsNotificationEnabled` to `SUPER_ADMIN` create/update/list/get responses using the same validation rules as Admins (`max 5` emails, switch requires data).
10. **Devices — `lastHealth` in `GET /api/devices` for `SUPER_ADMIN`**
   - `GET /api/devices` now includes `lastHealth` (`Json | null`) for `SUPER_ADMIN` callers only (used by the Device Health Monitor page). `ADMIN` callers continue to never receive `lastHealth` or `streamUrl`.

---

## Global Conventions

- **Base Prefix:** `/api` (mounted in `src/app.js` and `src/routes/index.js`).
- **Response Envelopes:**
  - Success: `{ "success": true, "data": ... }`
  - Error: `{ "success": false, "message": "..." }`
- **Global Middleware Errors (`src/middlewares/error.middleware.js`):**
  - `400`: `"Invalid JSON payload."` (malformed JSON body)
  - `404`: `"Route not found: <METHOD> <ORIGINAL_URL>"`
  - `500`: `"Internal server error."` (unhandled exceptions)
- **Authentication Errors (`requireAuth` in `src/middlewares/auth.middleware.js`):**
  - `401`: `"Authentication required."` (missing `token` cookie)
  - `401`: `"Invalid or expired token."` (bad JWT signature/expiry/claim, or user deleted)
  - `401`: `"Session invalidated by password change."` (`decoded.iat < Math.floor(passwordChangedAt / 1000)`)
  - `403`: `"Account is inactive."`
  - `403`: `"Organization is inactive or missing."` (when `role === "USER"`)
- **Role Authorization Error (`requireRole` in `src/middlewares/auth.middleware.js`):**
  - `403`: `"Forbidden."`
- **Unknown Body Fields:** Ignored across all endpoints (`req.body` is never passed directly to Prisma).

---

## 1. Health

### `GET /api/health`
- **Allowed Roles:** Public
- **Purpose:** Verify API availability and PostgreSQL database connectivity.
- **Path / Query Params:** None
- **Request Body:** None
- **Success Response (`200`):**
  `{ "status": "ok", "database": "up", "uptimeSeconds": number, "timestamp": string (ISO-8601) }`
- **Error Responses:**
  - `503`: `"Database unavailable."`

---

## 2. Auth (`/api/auth`)

### `POST /api/auth/login`
- **Allowed Roles:** Public
- **Purpose:** Authenticate by username and password, update `lastLoginAt`, and set the `httpOnly` `token` cookie (`HS256`).
- **Path / Query Params:** None
- **Request Body:**
  - `username` (string, required, trimmed & lowercased, non-empty)
  - `password` (string, required, non-empty, plain-text comparison)
- **Success Response (`200`):**
  - Sets `token` cookie (`httpOnly: true`, `sameSite: "lax"`, `secure` in production, `path: "/"`, `maxAge: env.cookieMaxAgeMs`).
  - `SUPER_ADMIN` / `ADMIN`: `{ id, name, username, role, orgId }`
  - `USER`: `{ id, name, username, role, orgId, org: { id, name } | null }`
- **Error Responses:**
  - `400`: `"Username and password must be strings."` (non-object body)
  - `400`: `"Username and password are required."`
  - `401`: `"Invalid username or password."`
  - `403`: `"Account is inactive."` (checked only after password matches)
  - `403`: `"Organization is inactive or missing."` (`USER` only, checked only after password matches)

### `POST /api/auth/logout`
- **Allowed Roles:** Public
- **Purpose:** Clear the `token` authentication cookie.
- **Path / Query Params:** None
- **Request Body:** None
- **Success Response (`200`):** `{ "message": "Logged out successfully." }`
- **Error Responses:** None

### `GET /api/auth/me`
- **Allowed Roles:** Authenticated (`SUPER_ADMIN`, `ADMIN`, `USER`)
- **Purpose:** Return the currently authenticated user's profile and notification settings.
- **Path / Query Params:** None
- **Request Body:** None
- **Success Response (`200`):**
  - `SUPER_ADMIN` / `ADMIN`: `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled }`
  - `USER`: `{ id, name, username, role, orgId, org: { id, name } | null, emails, mobile, emailNotificationEnabled, smsNotificationEnabled }`
- **Error Responses:** `requireAuth` (`401`, `403`)

### `PATCH /api/auth/password`
- **Allowed Roles:** Authenticated (`SUPER_ADMIN`, `ADMIN`, `USER`)
- **Purpose:** Change the current user's password, update `passwordChangedAt` and `passwordChangedById`, and issue a fresh `token` cookie.
- **Path / Query Params:** None
- **Request Body:**
  - `currentPassword` (string, required, non-empty)
  - `newPassword` (string, required, 6 to 64 characters, must differ from `currentPassword`)
- **Success Response (`200`):** `{ "message": "Password changed successfully." }` (plus rotated `token` cookie)
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`
  - `400`: `"Current password is required."`
  - `400`: `"New password must be a string between 6 and 64 characters."`
  - `400`: `"Current password is incorrect."`
  - `400`: `"New password must be different from current password."`
  - `401`: `"Invalid or expired token."` (plus `requireAuth` `401`/`403`)

---

## 3. Organizations (`/api/organizations`)

### `GET /api/organizations`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` sees only organizations in `AdminOrg`)
- **Purpose:** List organizations newest first with active `placesCount` and pagination.
- **Path Params:** None
- **Query Params:**
  - `page` (optional integer string `>= 1`, max `2147483647`, default `1`)
  - `limit` (optional integer string `1..100`, default `10`)
  - `search` (optional string, trimmed, case-insensitive substring on `name`, `%`/`_`/`\` escaped)
  - `status` (optional enum `"active" | "inactive" | "all"`, default `"all"`)
- **Request Body:** None
- **Success Response (`200`):**
  `{ items: [{ id, name, isActive, createdAt, updatedAt, placesCount }], pagination: { page, limit, total, totalPages } }`
- **Error Responses:**
  - `400`: `"Invalid page query parameter."`
  - `400`: `"Invalid limit query parameter (must be 1 to 100)."`
  - `400`: `"Invalid status query parameter (active, inactive, or all)."`
  - `400`: `"Invalid search query parameter."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/organizations/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Get one organization with resource counts and ordered `places`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** None
- **Success Response (`200`):**
  `{ id, name, isActive, createdAt, updatedAt, counts: { places, users, admins, activeDevices }, places: [{ id, name, type, address, city, status, underMaintenance, maintenanceSince, isActive, createdAt, updatedAt, activeDevices }] }`
  (`places` ordered active first `isActive desc`, then `name asc`, `id asc`; `counts.places` is total places)
- **Error Responses:**
  - `400`: `"Invalid organization ID."`
  - `404`: `"Organization not found."` (also returned when `ADMIN` is not assigned to `:id`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/organizations`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Create an organization and optional locations (`Place`) in a single transaction.
- **Path / Query Params:** None
- **Request Body:**
  - `name` (string, required, trimmed, 2 to 100 chars, case-insensitively unique)
  - `places` (array, optional, max 200 items). Each item:
    - `name` (string, required, trimmed, 2 to 100 chars, unique per org case-insensitively and within request)
    - `type` (`"LIFT" | "ESCALATOR"`, required)
    - `address` (string | null, optional, trimmed, max 200 chars; `""` becomes `null`)
    - `city` (string | null, optional, trimmed, max 200 chars; `""` becomes `null`)
    - `isActive` (boolean, optional; validated as boolean if present, always created as `true`)
    - `id` must not be supplied on create; `status`, `underMaintenance`, and `maintenanceSince` are ignored
- **Success Response (`201`):**
  `{ id, name, isActive, createdAt, updatedAt, places: [{ id, name, type, address, city, status, underMaintenance, maintenanceSince, isActive, createdAt, updatedAt, activeDevices }] }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, `"Organization name must be a string."`, `"Organization name must be between 2 and 100 characters."`, `"places must be an array."`, `"A maximum of 200 places is allowed per request."`, `"Each place must be a JSON object."`, `"Place id cannot be specified when creating an organization."`, `"Place name must be a string."`, `"Place name must be between 2 and 100 characters."`, `"Duplicate place names are not allowed in the same request."`, `"Place type must be LIFT or ESCALATOR."`, `"Place address must be a string."`, `"Place address must be at most 200 characters."`, `"Place city must be a string."`, `"Place city must be at most 200 characters."`, `"Place isActive must be a boolean."`
  - `409`: `"Organization name already exists."`, `"Place name already exists in this organization."` (also on `P2002`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/organizations/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Update an organization's `name` and/or create/update/remove its `places` in one atomic transaction.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** At least one of `name`, `places`, or `removePlaceIds` required:
  - `name` (string, optional, trimmed, 2 to 100 chars)
  - `places` (array, optional, max 200 items). Each item:
    - With `id` (positive 32-bit integer belonging to this org, no duplicate `id`s in request): updates any provided `name`, `type`, `address`, `city`, `isActive`
    - Without `id`: creates new active place (`name` and `type` required, `isActive` forced `true`)
    - Omitted places remain untouched unless listed in `removePlaceIds`; `status`, `underMaintenance`, and `maintenanceSince` are ignored
  - `removePlaceIds` (array of positive 32-bit integers, optional, max 200 items): deletes unused places belonging to this org (fails with `409` if any listed place has device assignments or alerts)
- **Success Response (`200`):**
  `{ id, name, isActive, createdAt, updatedAt, places: [{ id, name, type, address, city, status, underMaintenance, maintenanceSince, isActive, createdAt, updatedAt, activeDevices }] }`
- **Error Responses:**
  - `400`: `"Invalid organization ID."`, `"Request body must be a JSON object."`, `"At least one of name, places, or removePlaceIds is required."`, `"Each place id must be a positive integer."`, `"Duplicate place id in request."`, `"removePlaceIds must be an array."`, `"A maximum of 200 places can be removed per request."`, `"Each id in removePlaceIds must be a positive integer."`, `"Duplicate place id in removePlaceIds."`, `"A place cannot be both updated and removed in the same request."`, `"Place does not belong to this organization."`, plus all org/place field validation errors from `POST /api/organizations`
  - `404`: `"Organization not found."`
  - `409`: `"Organization name already exists."`, `"Cannot add places to a deactivated organization."`, `"Place name already exists in this organization."`, `"Cannot change type of a place that has device assignments."`, `"Cannot deactivate a place with an active device assignment."`, `"Cannot remove a location that has device assignments or alerts. Deactivate it instead."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/organizations/:id/status`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Activate or deactivate an organization without modifying child records.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `isActive` (boolean, required)
- **Success Response (`200`):** `{ id, name, isActive, createdAt, updatedAt }`
- **Error Responses:**
  - `400`: `"Invalid organization ID."`, `"Request body must be a JSON object."`, `"isActive must be a boolean."`
  - `404`: `"Organization not found."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `DELETE /api/organizations/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Permanently delete an organization that has no `User`, `DeviceAssignment`, or `Alert` references (unused `Place` rows and `AdminOrg` links are removed inside the transaction).
- **Path Params:** `id` (required positive 32-bit integer)
- **Success Response (`200`):** `{ id }`
- **Error Responses:**
  - `400`: `"Invalid organization ID."`
  - `404`: `"Organization not found."`
  - `409`: `"Cannot delete organization because it has users, device assignments, or alerts. Deactivate it instead."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

---

## 4. Places (`/api/places`)

### `GET /api/places`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`; empty `items` if assigned to zero orgs)
- **Purpose:** List locations newest first with filtering and organization summary.
- **Path Params:** None
- **Query Params:**
  - `page` (optional integer string `>= 1`, default `1`)
  - `limit` (optional integer string `1..100`, default `10`)
  - `search` (optional string, trimmed, case-insensitive substring on `name`, `%`/`_`/`\` escaped)
  - `orgId` (optional positive 32-bit integer string)
  - `type` (optional `"LIFT" | "ESCALATOR"`)
  - `status` (optional `"active" | "inactive" | "all"`, default `"all"`, filters `isActive`)
- **Request Body:** None
- **Success Response (`200`):**
  `{ items: [{ id, orgId, name, type, address, city, status, underMaintenance, maintenanceSince, isActive, createdAt, updatedAt, activeDevices, org: { id, name, isActive } }], pagination: { page, limit, total, totalPages } }`
- **Error Responses:**
  - `400`: `"Invalid page query parameter."`, `"Invalid limit query parameter (must be 1 to 100)."`, `"Invalid status query parameter (active, inactive, or all)."`, `"Invalid search query parameter."`, `"Invalid orgId query parameter."`, `"Invalid type query parameter (LIFT or ESCALATOR)."`
  - `404`: `"Organization not found."` (`ADMIN` filtering by unassigned `orgId`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/places/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Get one location's details including `activeDevices` and `org` summary.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** None
- **Success Response (`200`):**
  `{ id, orgId, name, type, address, city, status, underMaintenance, maintenanceSince, isActive, createdAt, updatedAt, activeDevices, org: { id, name, isActive } }`
- **Error Responses:**
  - `400`: `"Invalid place ID."`
  - `404`: `"Place not found."` (also when `ADMIN` is not assigned to the place's org)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

---

## 5. Super Admins (`/api/super-admins`)

### `GET /api/super-admins`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** List `SUPER_ADMIN` accounts newest first.
- **Path Params:** None
- **Query Params:**
  - `page` (optional integer string `>= 1`, default `1`)
  - `limit` (optional integer string `1..100`, default `10`)
  - `search` (optional string, trimmed, case-insensitive on `name` or `username`, `%`/`_`/`\` escaped)
  - `status` (optional `"active" | "inactive" | "all"`, default `"all"`)
- **Request Body:** None
- **Success Response (`200`):**
  `{ items: [{ id, name, username, role, orgId, isActive, lastLoginAt, createdAt, updatedAt }], pagination: { page, limit, total, totalPages } }`
- **Error Responses:**
  - `400`: `"Invalid page query parameter."`, `"Invalid limit query parameter (must be 1 to 100)."`, `"Invalid status query parameter (active, inactive, or all)."`, `"Invalid search query parameter."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/super-admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Get one `SUPER_ADMIN` account by ID.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query / Request Body:** None
- **Success Response (`200`):** `{ id, name, username, role, orgId, isActive, lastLoginAt, createdAt, updatedAt }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `404`: `"Super admin not found."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/super-admins`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Create a new `SUPER_ADMIN` account (`orgId: null`, `createdById` set).
- **Path / Query Params:** None
- **Request Body:**
  - `name` (string, required, trimmed, 2 to 100 chars)
  - `username` (string, required, trimmed & lowercased, 3 to 30 chars, `/^[a-z0-9._-]+$/`)
  - `password` (string, required, 6 to 64 chars, not trimmed)
- **Success Response (`201`):** `{ id, name, username, role, orgId, isActive, lastLoginAt, createdAt, updatedAt }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, `"Name must be a string."`, `"Name must be between 2 and 100 characters."`, `"Username must be a string."`, `"Username must be 3 to 30 characters using only letters, numbers, ., _, or -."`, `"Password must be a string between 6 and 64 characters."`
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/super-admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Update a `SUPER_ADMIN` account's `name` and/or `username`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** At least one required:
  - `name` (string, optional, trimmed, 2 to 100 chars)
  - `username` (string, optional, trimmed & lowercased, 3 to 30 chars, `/^[a-z0-9._-]+$/`)
- **Success Response (`200`):** `{ id, name, username, role, orgId, isActive, lastLoginAt, createdAt, updatedAt }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"At least one editable field (name or username) is required."`, plus name/username validation errors
  - `404`: `"Super admin not found."`
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/super-admins/:id/status`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Activate or deactivate another `SUPER_ADMIN` inside a `Serializable` transaction.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `isActive` (boolean, required)
- **Success Response (`200`):** `{ id, name, username, role, orgId, isActive, lastLoginAt, createdAt, updatedAt }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"isActive must be a boolean."`
  - `403`: `"Cannot deactivate your own account."` (plus `requireAuth`/`requireRole`)
  - `404`: `"Super admin not found."`
  - `409`: `"At least one active SUPER_ADMIN must remain."`, `"Conflict while updating super admin status. Please retry."`

### `DELETE /api/super-admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Permanently delete another `SUPER_ADMIN` inside a `Serializable` transaction (blocks deleting the last active `SUPER_ADMIN` or an account with `DeviceCommand` history).
- **Path Params:** `id` (required positive 32-bit integer)
- **Success Response (`200`):** `{ id }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `403`: `"Cannot delete your own account."`
  - `404`: `"Super admin not found."`
  - `409`: `"At least one active SUPER_ADMIN must remain."`, `"Cannot delete account because it has requested device commands. Deactivate it instead."`, `"Conflict while deleting super admin. Please retry."`

---

## 6. Admins (`/api/admins`)

### `GET /api/admins`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** List `ADMIN` accounts newest first with assigned `organizations`.
- **Path Params:** None
- **Query Params:** `page` (default `1`), `limit` (1..100, default `10`), `search` (`name` or `username`), `status` (`"active" | "inactive" | "all"`, default `"all"`)
- **Request Body:** None
- **Success Response (`200`):**
  `{ items: [{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }], pagination: { page, limit, total, totalPages } }`
- **Error Responses:**
  - `400`: query validation errors (`page`, `limit`, `status`, `search`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Get one `ADMIN` account with assigned `organizations`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query / Request Body:** None
- **Success Response (`200`):** `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `404`: `"Admin not found."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/admins`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Create an `ADMIN` account with at least one active organization in one transaction.
- **Path / Query Params:** None
- **Request Body:**
  - `name` (string, required, trimmed, 2 to 100 chars)
  - `username` (string, required, trimmed & lowercased, 3 to 30 chars, `/^[a-z0-9._-]+$/`)
  - `password` (string, required, 6 to 64 chars)
  - `orgIds` (array of positive 32-bit integers, required, non-empty, deduplicated)
  - `emails` (string[], optional, default `[]`, raw array max 50 items, each trimmed & lowercased, valid emails max 254 chars, deduplicated case-insensitively, max 5 unique emails)
  - `mobile` (string | null, optional, trimmed, optional leading `+` + spaces/dashes stripped, digits-only stored 10 to 15 digits, `""` becomes `null`; SMS gateway format is verified when SMS is configured)
  - `emailNotificationEnabled` (boolean, optional, default `false`; requires non-empty `emails` when `true`)
  - `smsNotificationEnabled` (boolean, optional, default `false`; requires non-null `mobile` when `true`)
- **Success Response (`201`):** `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, name/username/password errors, `"orgIds must be an array of organization IDs."`, `"Each organization ID in orgIds must be a positive integer."`, `"At least one organization ID is required."`, `"One or more organization IDs do not exist."`, `"Cannot assign a deactivated organization to a new admin."`, `"emails must be an array of email addresses."`, `"Each email in emails must be a string."`, `"One or more email addresses are invalid."`, `"A maximum of 5 emails is allowed."`, `"Mobile number must be a string."`, `"Mobile number must contain 10 to 15 digits with optional leading +."`, `"emailNotificationEnabled must be a boolean."`, `"smsNotificationEnabled must be a boolean."`, `"Add at least one email before enabling email notifications."`, `"Add a mobile number before enabling SMS notifications."`
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Update an `ADMIN` account's profile and notification fields.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** At least one of `name`, `username`, `emails`, `mobile`, `emailNotificationEnabled`, or `smsNotificationEnabled` (validated against merged stored state)
- **Success Response (`200`):** `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"At least one editable field is required."`, name/username/notification validation errors and merged consistency errors
  - `404`: `"Admin not found."`
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PUT /api/admins/:id/organizations`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Replace an `ADMIN`'s assigned `AdminOrg` rows in a transaction.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `orgIds` (array of positive 32-bit integers, required, deduplicated, empty `[]` allowed)
- **Success Response (`200`):** `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"orgIds must be an array of organization IDs."`, `"Each organization ID in orgIds must be a positive integer."`, `"One or more organization IDs do not exist."`, `"Cannot newly assign a deactivated organization to an admin."` (already-assigned inactive orgs may be kept)
  - `404`: `"Admin not found."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/admins/:id/status`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Activate or deactivate an `ADMIN` account.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `isActive` (boolean, required)
- **Success Response (`200`):** `{ id, name, username, role, orgId, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, organizations: [{ id, name, isActive }] }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"isActive must be a boolean."`
  - `403`: `"Cannot deactivate your own account."` (plus `requireAuth`/`requireRole`)
  - `404`: `"Admin not found."`

### `DELETE /api/admins/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Permanently delete an `ADMIN` account (`AdminOrg`, `PlaceAccess`, `DeviceAccess`, `FcmToken` cascade; nullable audit FKs set to `null`).
- **Path Params:** `id` (required positive 32-bit integer)
- **Success Response (`200`):** `{ id }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `403`: `"Cannot delete your own account."`
  - `404`: `"Admin not found."`
  - `409`: `"Cannot delete account because it has requested device commands. Deactivate it instead."`

---

## 7. Users (`/api/users`)

### `GET /api/users`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`; empty list if zero orgs)
- **Purpose:** List `USER` accounts newest first.
- **Path Params:** None
- **Query Params:**
  - `page` (default `1`), `limit` (1..100, default `10`), `search` (`name` or `username`), `status` (`"active" | "inactive" | "all"`, default `"all"`)
  - `orgId` (optional positive 32-bit integer string)
- **Request Body:** None
- **Success Response (`200`):**
  `{ items: [{ id, name, username, role, orgId, accessType, accessPlaces: [{ id, name, type }], accessDevices: [{ id, name, serialNo, placeId, place: { id, name, type } }], emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, org: { id, name, isActive } }], pagination: { page, limit, total, totalPages } }`
- **Error Responses:**
  - `400`: query validation errors (`page`, `limit`, `status`, `search`, `orgId`)
  - `404`: `"Organization not found."` (`ADMIN` filtering by unassigned `orgId`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/users/:id/access`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Return a `USER` account's `accessType` and currently valid selected places and devices (registered before `GET /:id`).
- **Path Params:** `id` (required positive 32-bit integer)
- **Query / Request Body:** None
- **Success Response (`200`):**
  `{ accessType: "ALL" | "SELECTED", places: [{ id, name, type }], devices: [{ id, name, serialNo, placeId }] }`
  (Empty arrays when `ALL`; stale rows for inactive places or non-`ASSIGNED` / inactive-place / other-org devices are skipped)
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Only USER accounts have access settings."` (`SUPER_ADMIN` targeting `ADMIN` or `SUPER_ADMIN`), `"User does not belong to an organization."`
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PUT /api/users/:id/access`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Replace a `USER` account's `accessType`, `PlaceAccess`, and `DeviceAccess` inside a `FOR UPDATE`-locked transaction (registered before `GET /:id`).
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `accessType` (`"ALL" | "SELECTED"`, required)
  - `placeIds` (array of positive 32-bit integers, required when `SELECTED`, max 500, deduplicated, empty `[]` allowed; ignored when `ALL`)
  - `deviceIds` (array of positive 32-bit integers, required when `SELECTED`, max 500, deduplicated, empty `[]` allowed; ignored when `ALL`)
- **Success Response (`200`):**
  Same shape as `GET /api/users/:id/access`: `{ accessType, places: [{ id, name, type }], devices: [{ id, name, serialNo, placeId }] }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"accessType is required."`, `"accessType must be ALL or SELECTED."`, `"placeIds must be an array of IDs."`, `"A maximum of 500 placeIds is allowed."`, `"Each ID in placeIds must be a positive integer."`, `"deviceIds must be an array of IDs."`, `"A maximum of 500 deviceIds is allowed."`, `"Each ID in deviceIds must be a positive integer."`, `"Only USER accounts have access settings."`, `"User does not belong to an organization."`, `"One or more place IDs are invalid, inactive, or do not belong to the user organization."`, `"One or more device IDs are invalid or not currently assigned to this organization."`
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/users/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Get one `USER` account by ID.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query / Request Body:** None
- **Success Response (`200`):** `{ id, name, username, role, orgId, accessType, accessPlaces, accessDevices, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, org: { id, name, isActive } }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/users`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Create a new `USER` account assigned to an active organization, optionally setting `accessType` (`ALL` or `SELECTED`), `placeIds`, and `deviceIds` in the same transaction (defaults to `SELECTED` with empty access if omitted).
- **Path / Query Params:** None
- **Request Body:**
  - `name` (string, required, trimmed, 2 to 100 chars)
  - `username` (string, required, trimmed & lowercased, 3 to 30 chars, `/^[a-z0-9._-]+$/`)
  - `password` (string, required, 6 to 64 chars)
  - `orgId` (positive 32-bit integer, required, immutable after create)
  - `accessType` (`"ALL" | "SELECTED"`, optional, default `"SELECTED"`)
  - `placeIds` (array of positive 32-bit integers, optional, max 500, used when `accessType` is `"SELECTED"`)
  - `deviceIds` (array of positive 32-bit integers, optional, max 500, used when `accessType` is `"SELECTED"`)
  - `emails` (string[], optional, default `[]`, raw array max 50 items, trimmed & lowercased, valid emails max 254 chars, deduplicated case-insensitively, max 5 unique emails)
  - `mobile` (string | null, optional, trimmed, optional leading `+` + spaces/dashes stripped, digits-only stored 10 to 15 digits, `""` becomes `null`; SMS gateway format is verified when SMS is configured)
  - `emailNotificationEnabled` (boolean, optional, default `false`; requires non-empty `emails` when `true`)
  - `smsNotificationEnabled` (boolean, optional, default `false`; requires non-null `mobile` when `true`)
- **Success Response (`201`):** `{ id, name, username, role, orgId, accessType, accessPlaces, accessDevices, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, org: { id, name, isActive } }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, name/username/password errors, `"orgId must be a positive integer."`, `"Organization does not exist."`, `"Cannot create user in a deactivated organization."`, `"accessType must be ALL or SELECTED."`, `placeIds`/`deviceIds` validation errors, email/mobile/notification errors (same as `POST /api/admins`)
  - `404`: `"Organization not found."` (`ADMIN` passing unassigned `orgId`)
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/users/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Update a `USER` account's profile and notification settings.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** At least one required (access is managed via `PUT /api/users/:id/access`):
  - `name` (string, optional, trimmed, 2 to 100 chars)
  - `username` (string, optional, trimmed & lowercased, 3 to 30 chars)
  - `emails` (string[], optional, max 5 unique emails)
  - `mobile` (string | null, optional, 10 to 15 digits stored)
  - `emailNotificationEnabled` (boolean, optional, validated against merged `emails`)
  - `smsNotificationEnabled` (boolean, optional, validated against merged `mobile`)
- **Success Response (`200`):** `{ id, name, username, role, orgId, accessType, accessPlaces, accessDevices, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, org: { id, name, isActive } }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"At least one editable field is required."`, name/username/notification validation errors and merged consistency errors
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)
  - `409`: `"Username already taken."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/users/:id/status`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `AdminOrg`)
- **Purpose:** Activate or deactivate a `USER` account.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `isActive` (boolean, required)
- **Success Response (`200`):** `{ id, name, username, role, orgId, accessType, accessPlaces, accessDevices, emails, mobile, emailNotificationEnabled, smsNotificationEnabled, isActive, lastLoginAt, createdAt, updatedAt, org: { id, name, isActive } }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"isActive must be a boolean."`
  - `403`: `"Cannot deactivate your own account."` (plus `requireAuth`/`requireRole`)
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)

### `DELETE /api/users/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` scoped to `USER` accounts in `AdminOrg`)
- **Purpose:** Permanently delete a `USER` account (`PlaceAccess`, `DeviceAccess`, `FcmToken` cascade; nullable audit FKs set to `null`).
- **Path Params:** `id` (required positive 32-bit integer)
- **Success Response (`200`):** `{ id }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`
  - `403`: `"Cannot delete your own account."`
  - `404`: `"User not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)
  - `409`: `"Cannot delete account because it has requested device commands. Deactivate it instead."`

### `PATCH /api/users/:id/password`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`SUPER_ADMIN` can reset any other account; `ADMIN` can reset only `USER` accounts in `AdminOrg`)
- **Purpose:** Reset another user's password and invalidate prior JWTs via `passwordChangedAt`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `newPassword` (string, required, 6 to 64 chars)
- **Success Response (`200`):** `{ "message": "Password reset successfully." }`
- **Error Responses:**
  - `400`: `"Invalid user ID."`, `"Request body must be a JSON object."`, `"Password must be a string between 6 and 64 characters."`
  - `403`: `"Cannot reset your own password. Use change password instead."` (plus `requireAuth`/`requireRole`)
  - `404`: `"Account not found."` (also when `ADMIN` targets non-`USER` or out-of-scope `USER`)

---

## 8. Devices (`/api/devices`)

### `GET /api/devices`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` sees only `ASSIGNED` devices in `AdminOrg` orgs, with `streamUrl` omitted; empty list if zero orgs)
- **Purpose:** List devices newest first with optional search, status, org, and place filters.
- **Path Params:** None
- **Query Params:**
  - `page` (optional integer string `>= 1`, default `1`)
  - `limit` (optional integer string `1..100`, default `10`)
  - `search` (optional string, trimmed, case-insensitive on `serialNo` or `name`, `%`/`_`/`\` escaped)
  - `status` (optional `"IN_STOCK" | "ASSIGNED" | "RETURNED" | "FAULTY" | "RETIRED" | "all"`, default `"all"`)
  - `excludeStatus` (optional comma-separated `DeviceStatus` list, e.g. `"RETURNED"`, applied when `status=all` for `SUPER_ADMIN`)
  - `orgId` (optional positive 32-bit integer string; active assignment org)
  - `placeId` (optional positive 32-bit integer string; active assignment place)
- **Request Body:** None
- **Success Response (`200`):**
  - `SUPER_ADMIN`: `{ items: [{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment, lastAssignment }], pagination: { page, limit, total, totalPages } }` (`lastAssignment` is the latest closed `{ id, assignedAt, returnedAt, returnReason, org, place } | null`)
  - `ADMIN`: same items without `streamUrl` or `lastAssignment`; neither role receives `lastHealth` on the list endpoint (`currentAssignment` is `{ id, assignedAt, org: { id, name }, place: { id, name, type } } | null`; passing a non-`ASSIGNED` `status` filter as `ADMIN` yields empty `items`)
- **Error Responses:**
  - `400`: `"Invalid page query parameter."`, `"Invalid limit query parameter (must be 1 to 100)."`, `"Invalid status query parameter."`, `"Invalid excludeStatus query parameter."`, `"status and excludeStatus cannot overlap."`, `"Invalid search query parameter."`, `"Invalid orgId query parameter."`, `"Invalid placeId query parameter."`
  - `404`: `"Organization not found."` (`ADMIN` with unassigned `orgId`), `"Place not found."` (`ADMIN` with missing or unassigned `placeId`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/devices/return`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Return multiple `ASSIGNED` devices in one all-or-nothing transaction and clear their `DeviceAccess` rows (registered before `/:id` routes).
- **Path / Query Params:** None
- **Request Body:**
  - `deviceIds` (array of positive 32-bit integers, required, 1 to 100 items, deduplicated)
  - `reason` (string | null, optional, trimmed, max 500 chars; `""` becomes `null`)
- **Success Response (`200`):**
  `{ returnedCount, items: [{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment: null }] }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, `"deviceIds must be an array of device IDs."`, `"At least one device ID is required."`, `"A maximum of 100 device IDs is allowed per request."`, `"Each device ID in deviceIds must be a positive integer."`, `"Return reason must be a string."`, `"Return reason must be at most 500 characters."`
  - `404`: `"One or more devices not found."`
  - `409`: `"All devices must be ASSIGNED to return."`, `"One or more devices are no longer ASSIGNED."`, `"One or more devices do not have an active assignment."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/devices`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Create a device as `IN_STOCK`, or create and assign it to an active `Place` as `ASSIGNED` in one transaction.
- **Path / Query Params:** None
- **Request Body:**
  - `serialNo` (string, required, trimmed, non-empty, rejects whitespace, `/`, `+`, `#`, 3 to 64 chars `/^[A-Za-z0-9._-]+$/`, case-insensitively unique)
  - `name` (string | null, optional, trimmed, max 100 chars; `""` becomes `null`)
  - `streamUrl` (string | null, optional, trimmed, max 500 chars, valid URL with `http`, `https`, `rtsp`, `rtsps`, `rtmp`, or `rtmps` and non-empty hostname; `""` becomes `null`)
  - `hasMic` (boolean, optional, default `false`)
  - `placeId` (positive 32-bit integer, optional; assigns device if given)
  - `orgId` (positive 32-bit integer, optional; rejected if `placeId` omitted, must match `place.orgId` if both given)
  - `status` and `lastSeenAt` are ignored
- **Success Response (`201`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment }`
- **Error Responses:**
  - `400`: `"Request body must be a JSON object."`, `"Serial number must be a string."`, `"Serial number is required."`, `"Serial number cannot contain whitespace or the characters /, +, or #."`, `"Serial number must be 3 to 64 characters using only letters, numbers, ., _, or -."`, `"Device name must be a string."`, `"Device name must be at most 100 characters."`, `"streamUrl must be a string."`, `"streamUrl must be at most 500 characters."`, `"streamUrl must be a valid URL."`, `"streamUrl must use http, https, rtsp, rtsps, rtmp, or rtmps."`, `"hasMic must be a boolean."`, `"orgId must be a positive integer."`, `"placeId must be a positive integer."`, `"orgId cannot be specified without placeId."`, `"orgId does not match the place organization."`, `"Place and its organization must be active."`
  - `404`: `"Place not found."`
  - `409`: `"Serial number already exists."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `GET /api/devices/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN` (`ADMIN` limited to `ASSIGNED` devices in `AdminOrg`)
- **Purpose:** Get device details; `SUPER_ADMIN` receives `streamUrl`, `lastHealth`, and `assignments` history, while `ADMIN` receives `lastHealthAt` and `currentAssignment` only.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query / Request Body:** None
- **Success Response (`200`):**
  - `SUPER_ADMIN`: `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, lastHealth, streamUrl, currentAssignment, assignments: [{ id, assignedAt, returnedAt, returnReason, org: { id, name }, place: { id, name, type } }] }`
  - `ADMIN`: `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, currentAssignment }` (no `lastHealth`, no `streamUrl`, no `assignments`)
- **Error Responses:**
  - `400`: `"Invalid device ID."`
  - `404`: `"Device not found."` (also when `ADMIN` requests non-`ASSIGNED` or out-of-scope device)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/devices/:id`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Edit `serialNo` (locked via `FOR UPDATE` once device has assignments, alerts, or commands; resending identical `serialNo` is permitted, and case-only edits are permitted while unlocked), `name`, `streamUrl`, and/or `hasMic`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** At least one required (`status` and `lastSeenAt` ignored):
  - `serialNo` (string, optional, trimmed, rejects empty, whitespace, `/`, `+`, `#`, 3 to 64 chars `/^[A-Za-z0-9._-]+$/`)
  - `name` (string | null, optional, trimmed, max 100 chars; `""` -> `null`)
  - `streamUrl` (string | null, optional, trimmed, max 500 chars, allowed URL scheme; `""` -> `null`)
  - `hasMic` (boolean, optional)
- **Success Response (`200`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment }`
- **Error Responses:**
  - `400`: `"Invalid device ID."`, `"Request body must be a JSON object."`, `"At least one editable field (serialNo, name, streamUrl, or hasMic) is required."`, field validation errors (same `serialNo`, `name`, `streamUrl`, and `hasMic` messages as `POST /api/devices`)
  - `404`: `"Device not found."`
  - `409`: `"Serial number already exists."`, `"Cannot change serialNo after the device has been assigned or has alerts or commands."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/devices/:id/assign`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Assign an `IN_STOCK` or `RETURNED` device to an active `Place` of an active `Organization`.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `placeId` (positive 32-bit integer, required)
- **Success Response (`200`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment }`
- **Error Responses:**
  - `400`: `"Invalid device ID."`, `"Request body must be a JSON object."`, `"placeId must be a positive integer."`, `"Place and its organization must be active."`
  - `404`: `"Device not found."`, `"Place not found."`
  - `409`: `"Only IN_STOCK or RETURNED devices can be assigned."`, `"Device is no longer IN_STOCK or RETURNED."`, `"Device already has an active assignment."` (`P2002` from `one_active_assignment`)
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/devices/:id/reassign`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Move an `ASSIGNED` device to another active `Place`, closing the previous assignment (`returnReason: "Reassigned"`) and deleting `DeviceAccess` rows if changing organizations.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `placeId` (positive 32-bit integer, required, must differ from current `placeId`)
- **Success Response (`200`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment }`
- **Error Responses:**
  - `400`: `"Invalid device ID."`, `"Request body must be a JSON object."`, `"placeId must be a positive integer."`, `"Device is already assigned to this location."`, `"Place and its organization must be active."`
  - `404`: `"Device not found."`, `"Place not found."`
  - `409`: `"Only ASSIGNED devices can be reassigned."`, `"Device does not have an active assignment."`, `"Device assignment changed concurrently."`, `"Device already has an active assignment."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `POST /api/devices/:id/return`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Return an `ASSIGNED` device (works even if org/place is deactivated), set status `RETURNED`, close active assignment, and delete `DeviceAccess` rows.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:** Optional (omitted body treated as `{}`):
  - `reason` (string | null, optional, trimmed, max 500 chars; `""` becomes `null`)
- **Success Response (`200`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment: null }`
- **Error Responses:**
  - `400`: `"Invalid device ID."`, `"Request body must be a JSON object."`, `"Return reason must be a string."`, `"Return reason must be at most 500 characters."`
  - `404`: `"Device not found."`
  - `409`: `"Only ASSIGNED devices can be returned."`, `"Device is no longer ASSIGNED."`, `"Device does not have an active assignment."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

### `PATCH /api/devices/:id/status`
- **Allowed Roles:** `SUPER_ADMIN`
- **Purpose:** Manually transition a device's status according to the allowed state machine.
- **Path Params:** `id` (required positive 32-bit integer)
- **Query Params:** None
- **Request Body:**
  - `status` (`"IN_STOCK" | "ASSIGNED" | "RETURNED" | "FAULTY" | "RETIRED"`, required)
- **Success Response (`200`):**
  `{ id, serialNo, name, status, hasMic, lastSeenAt, lastHealthAt, createdAt, updatedAt, streamUrl, currentAssignment }`
- **Error Responses:**
  - `400`: `"Invalid device ID."`, `"status must be a valid DeviceStatus."`
  - `404`: `"Device not found."`
  - `409`: `"Cannot change device status from <CURRENT> to <TARGET>."`, `"Device status changed concurrently."`
  - `requireAuth` (`401`, `403`), `requireRole` (`403`)

---

## Special Behaviors

### 1. ADMIN Reduced View of Devices (`src/controllers/device.controller.js`)
- `GET /api/devices` and `GET /api/devices/:id` restrict `ADMIN` callers to devices with `status: "ASSIGNED"` whose open assignment (`returnedAt: null`) belongs to an organization in their `AdminOrg` rows.
- Out-of-scope or non-`ASSIGNED` devices (and out-of-scope `orgId` or `placeId` query filters) return `404`. An `ADMIN` with zero `AdminOrg` rows and no `orgId`/`placeId` filter receives `200` with an empty list.
- `ADMIN` responses omit `streamUrl`, `lastHealth`, and `assignments` history (`lastSeenAt` and `lastHealthAt` remain visible).

### 2. Last-Active-Super-Admin Guard (`src/controllers/user.controller.js`)
- `PATCH /api/super-admins/:id/status` blocks self-deactivation (`403` `"Cannot deactivate your own account."`).
- Deactivating another `SUPER_ADMIN` runs inside a `Prisma.TransactionIsolationLevel.Serializable` transaction that counts active `SUPER_ADMIN` rows and rejects with `409` `"At least one active SUPER_ADMIN must remain."` if `activeCount <= 1`.
- Concurrent serialization conflicts (`P2034` / PostgreSQL `40001`) return `409` `"Conflict while updating super admin status. Please retry."`.

### 3. Device Manual Status Transition Table (`PATCH /api/devices/:id/status`)
Setting the same status again always returns `200`. Any transition not marked `200` below returns `409`.

| From \ To | `IN_STOCK` | `ASSIGNED` | `RETURNED` | `FAULTY` | `RETIRED` |
|---|---|---|---|---|---|
| `IN_STOCK` | `200` (same) | `409` | `409` | `200` | `200` |
| `ASSIGNED` | `409` | `200` (same) | `409` | `409` | `409` |
| `RETURNED` | `200` | `409` | `200` (same) | `200` | `200` |
| `FAULTY` | `200` | `409` | `409` | `200` (same) | `200` |
| `RETIRED` | `409` | `409` | `409` | `409` | `200` (same) |

### 4. User Visibility Rules (`src/utils/access.js` & `/api/users/:id/access`)
`getPlaceFilter(user)` and `getDeviceFilter(user)` produce Prisma `where` clauses (not yet wired into existing controllers):
- **`SUPER_ADMIN`:** `{}` (unrestricted).
- **`ADMIN`:** Places and `ASSIGNED` devices whose open assignment belongs to organizations in their `AdminOrg` rows.
- **`USER` (`accessType: "ALL"`):** Active places (`isActive: true`) in `user.orgId`, and `ASSIGNED` devices with an open `DeviceAssignment` (`returnedAt: null`) to an active place in `user.orgId`.
- **`USER` (`accessType: "SELECTED"`):**
  - Places: active places in `user.orgId` present in `PlaceAccess`.
  - Devices: `ASSIGNED` devices with an open `DeviceAssignment` (`returnedAt: null`) to an active place in `user.orgId` that are either in `DeviceAccess` OR assigned to an active place in `PlaceAccess`.
- Inactive places and non-`ASSIGNED` devices are never visible to a `USER`, and `GET /api/users/:id/access` skips stale rows for inactive places or invalid/unassigned devices.

---

## Endpoint Totals

| Module | Prefix | Endpoints |
|---|---|---:|
| Health | `/api/health` | 1 |
| Auth | `/api/auth` | 4 |
| Organizations | `/api/organizations` | 5 |
| Places | `/api/places` | 2 |
| Super Admins | `/api/super-admins` | 5 |
| Admins | `/api/admins` | 6 |
| Users | `/api/users` | 8 |
| Devices | `/api/devices` | 9 |
| Alerts | `/api/alerts` | 5 (5 new endpoints) |
| Device Commands | `/api/devices/:id/commands` | 3 (3 new endpoints) |
| **Total** | | **40** |

---

## 9. Alerts (`/api/alerts`)

Read-only alert listing, aggregations, detail view, and SFTP media streaming proxy.

- **Scope (`src/utils/access.js` → `getAlertFilter(user)`):**
  - `SUPER_ADMIN`: all alerts.
  - `ADMIN`: alerts whose stored `orgId` is in their `AdminOrg` rows.
  - `USER`: alerts in their own `orgId`; `accessType: "ALL"` sees all org alerts, `accessType: "SELECTED"` sees alerts whose stored `placeId` is in `PlaceAccess` OR whose stored `deviceId` is in `DeviceAccess`.
  - Historical alerts remain visible even if the device was later returned or reassigned.
  - Out-of-scope alert IDs and `ADMIN` out-of-scope `orgId` filters return **`404`**.
- **Sensitive fields:** `imagePath` and `videoPath` are **never** returned by any endpoint. `rawPayload` is returned **only** by `GET /api/alerts/:id` when called by `SUPER_ADMIN`.
- **Optional SFTP env vars (names only):** `SFTP_HOST`, `SFTP_PORT` (default `22`), `SFTP_USERNAME`, `SFTP_PASSWORD`, `SFTP_BASE_PATH` (default `/ftp/RTGAIESC`), `SFTP_IMAGE_DIR` (default `Images`), `SFTP_VIDEO_DIR` (default `Videos`), `SFTP_TIMEOUT_MS` (default `10000`), `SFTP_MAX_CONNECTIONS` (default `5`), `SFTP_HOST_KEY_SHA256` (optional; accepts hex with or without colons, or base64, with or without `SHA256:` prefix; logs a one-time startup warning when unset while SFTP is enabled).

### `GET /api/alerts`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER`
- **Query Params:**
  - `orgId` (optional positive int; ignored for `USER`; `ADMIN` out-of-scope → `404`)
  - `placeId` (optional positive int)
  - `deviceId` (optional positive int)
  - `type` (optional `AlertType`: `RUNNING_EMPTY | PERSON_WAITING_IDLE | ESCALATOR_USED_AS_STAIRS | WALKING_DURING_MAINTENANCE | LIFT_EMERGENCY | MAINTENANCE_DETECTED | OTHER`)
  - `severity` (optional `AlertSeverity`: `INFO | WARNING | CRITICAL`)
  - `from`, `to` (optional ISO-8601 date/datetime strings filtering `occurredAt`; `from > to` → `400`)
  - `page` (optional positive int, default `1`; very large page returns empty `items`)
  - `limit` (optional positive int, default `20`, max `100`)
- **Sort:** `occurredAt desc, id desc`
- **Success (`200`):**
  ```json
  {
    "success": true,
    "data": {
      "items": [
        {
          "id": 42,
          "eventId": "evt_1001",
          "scenario": 4,
          "operatingMode": "lift",
          "type": "LIFT_EMERGENCY",
          "severity": "CRITICAL",
          "title": "Lift Emergency",
          "description": "Distress signal detected",
          "occurredAt": "2026-12-19T05:10:00.000Z",
          "receivedAt": "2026-12-19T05:10:02.000Z",
          "notifiedAt": "2026-12-19T05:10:04.000Z",
          "acknowledgedAt": null,
          "org": { "id": 1, "name": "Central Mall" },
          "place": { "id": 2, "name": "Lift 1", "type": "LIFT" },
          "device": { "id": 3, "serialNo": "RTGAIESC001", "name": "Lift 1 Cam" },
          "hasImage": true,
          "hasVideo": true
        }
      ],
      "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
    }
  }
  ```
- **Errors:** `400` (invalid `page`, `limit`, `orgId`, `placeId`, `deviceId`, `type`, `severity`, `from`, `to`, or `from > to`), `401`, `403`, `404` (`ADMIN` out-of-scope `orgId`).

### `GET /api/alerts/summary`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER`
- **Query Params:** `from`, `to` (optional ISO-8601 dates on `occurredAt`; default last 7 days ending at `now`; `from > to` → `400`), `orgId` (`SUPER_ADMIN`/`ADMIN` only; ignored for `USER`; `ADMIN` out-of-scope → `404`).
- **Success (`200`):** Aggregated using PostgreSQL `count` / `groupBy`:
  ```json
  {
    "success": true,
    "data": {
      "total": 12,
      "bySeverity": { "INFO": 3, "WARNING": 5, "CRITICAL": 4 },
      "byType": {
        "RUNNING_EMPTY": 2,
        "PERSON_WAITING_IDLE": 3,
        "ESCALATOR_USED_AS_STAIRS": 2,
        "WALKING_DURING_MAINTENANCE": 1,
        "LIFT_EMERGENCY": 3,
        "MAINTENANCE_DETECTED": 1,
        "OTHER": 0
      },
      "last24h": { "total": 4, "critical": 2 },
      "topPlaces": [
        { "id": 2, "name": "Lift 1", "type": "LIFT", "count": 6 }
      ]
    }
  }
  ```
- **Errors:** `400`, `401`, `403`, `404` (`ADMIN` out-of-scope `orgId`).

### `GET /api/alerts/:id`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER`
- **Success (`200`):** Same fields as a list item, plus `rawPayload` (`Json | null`) **only** when called by `SUPER_ADMIN`.
- **Errors:** `400` (`"Invalid alert ID."`), `401`, `403`, `404` (`"Alert not found."`).

### `GET /api/alerts/:id/image`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER` (cookie auth, same scope as `GET /api/alerts/:id`)
- **Behavior:** Streams the alert image from SFTP strictly under `<SFTP_BASE_PATH>/<Device.serialNo>/`. Sets `Content-Type`, `Content-Length`, `Accept-Ranges: bytes`, `Content-Disposition: inline`, `Cache-Control: private, max-age=60`. Supports single byte `Range` (`206` + `Content-Range`; invalid → `416`).
- **Errors:** `400` (invalid ID), `401`, `403`, `404` (alert not found / out-of-scope / no image path stored / file missing on SFTP), `416` (invalid range), `502` (SFTP connect/auth/timeout/stream error, generic message only), `503` (SFTP not configured or `SFTP_MAX_CONNECTIONS` reached).

### `GET /api/alerts/:id/video`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER` (cookie auth, same scope as `GET /api/alerts/:id`)
- **Behavior:** Same streaming, headers, `Range` seeking (`206` / `416`), concurrency cap, and error contract as `GET /api/alerts/:id/image`, using `videoPath` and `SFTP_VIDEO_DIR`.
- **Errors:** `400`, `401`, `403`, `404`, `416`, `502`, `503`.

---

## 10. Device Commands (`/api/devices/:id/commands`)

Outbound commands (`DEVICE_STATUS`, `CAMERA_TEMP_URL`) queued via RabbitMQ (`escalator.commands`) to the microservice `command-publisher` worker. The hardware command token (`MQTT_COMMAND_TOKEN`) lives **only** in the microservice environment and never appears in the backend, database, logs, or API responses.

- **New optional backend env vars (names only):** `RABBITMQ_URL`, `RABBITMQ_COMMAND_EXCHANGE` (default `escalator.commands`), `RABBITMQ_COMMAND_QUEUE` (default `escalator.commands`), `COMMAND_RESPONSE_TIMEOUT_SECONDS` (default `60`).
- **Super Admin notification fields:** `POST /api/super-admins`, `PATCH /api/super-admins/:id`, `GET /api/super-admins`, and `GET /api/super-admins/:id` now accept/return `emails` (`string[]`, max 5 unique), `mobile` (`string | null`, 10–15 digits), `emailNotificationEnabled` (`boolean`), and `smsNotificationEnabled` (`boolean`) using the same validation rules as Admins (`400` if a switch is enabled without data).

### `POST /api/devices/:id/commands`
- **Allowed Roles:** `SUPER_ADMIN`
- **Request Body:** `{ "command": "DEVICE_STATUS" | "CAMERA_TEMP_URL" }`
- **Rules:**
  - Inside a transaction with `pg_advisory_xact_lock(deviceId)`: verifies device exists (`404`), `device.status === "ASSIGNED"` (`409`), and no command with the same `(deviceId, command)` is in `PENDING`, `RECEIVED`, `ACCEPTED`, or `PROCESSING` (`409` with `data: { requestId }` so the frontend can resume polling).
  - Generates `requestId` server-side (`web-<epochMs>-<6 random hex>`), sets `deadlineAt = now + COMMAND_RESPONSE_TIMEOUT_SECONDS`, commits the `PENDING` row **before** publishing `{ commandId, requestId }` with `mandatory: true` and publisher confirms.
  - If RabbitMQ publish fails, times out, or is unroutable: marks the row `FAILED` with `errorCode: "QUEUE_UNAVAILABLE"` and returns **`503`**.
- **Success (`202`):**
  ```json
  {
    "success": true,
    "data": {
      "id": 15,
      "requestId": "web-1766123456789-a1b2c3",
      "deviceId": 3,
      "command": "DEVICE_STATUS",
      "status": "PENDING",
      "step": null,
      "errorCode": null,
      "requestedAt": "2026-12-19T05:30:00.000Z",
      "respondedAt": null,
      "completedAt": null,
      "deadlineAt": "2026-12-19T05:31:00.000Z"
    }
  }
  ```
- **In-flight conflict (`409`):**
  ```json
  {
    "success": false,
    "message": "A DEVICE_STATUS command is already in progress for this device.",
    "data": { "requestId": "web-1766123456789-a1b2c3" }
  }
  ```
- **Errors:** `400` (invalid device ID or command), `401`, `403` (`ADMIN`/`USER`), `404` (device not found), `409` (device not `ASSIGNED` or in-flight command), `503` (command queue unavailable).

### `GET /api/devices/:id/commands/:requestId`
- **Allowed Roles:** `SUPER_ADMIN`
- **URL-expiry rule:** For `DEVICE_STATUS`, returns `result` JSON as stored. For `CAMERA_TEMP_URL`, `result.url` is returned **only** while `status === "SUCCESS"` and `now < deadlineAt`; after expiry (or in any other status), `url` is stripped from `result`.
- **Success (`200`):** Command fields plus `result`.
- **Errors:** `400` (invalid device ID or `requestId`), `401`, `403`, `404` (command not found for this device).

### `GET /api/devices/:id/commands`
- **Allowed Roles:** `SUPER_ADMIN`
- **Query Params:** `page` (default `1`), `limit` (default `20`, max `100`), optional `command` (`DEVICE_STATUS | CAMERA_TEMP_URL`), optional `status` (`CommandStatus`).
- **Sort:** `requestedAt desc, id desc`
- **Behavior:** **Never** includes `result` (or any URL) for `CAMERA_TEMP_URL` items. `DEVICE_STATUS` items include `result`.
- **Success (`200`):** `{ success: true, data: { items, pagination: { page, limit, total, totalPages } } }`.
- **Errors:** `400`, `401`, `403`, `404` (device not found).

---

## Changelog

- **2026-12-21:** Alert media ingestion now accepts absolute device media paths strictly under `<MEDIA_BASE_PATH>/<deviceId>/` (case-insensitive `deviceId` match, preserving file name casing) and stores them as relative paths (e.g. `Images/<file>`, `Videos/<file>`). The backend SFTP resolver strips a leading `<serialNo>/` segment case-insensitively while keeping the final containment check strict and case-sensitive on `Device.serialNo`.
- **2026-12-21:** Added read-only SFTP Media Gallery endpoints (`GET /api/media/devices`, `GET /api/media/devices/:deviceId/files`, `GET /api/media/devices/:deviceId/files/:kind/:name`) with pooled SSH2/SFTP connections (`SFTP_QUEUE_WAIT_MS`, default `10000`), 30 s metadata-only listing cache, assignment cutoff for `ADMIN`/`USER`, and `403` download restriction for `USER`.
- **2026-12-21:** Replaced the Media Gallery per-assignment cutoff with a **handover cutoff** (`getMediaCutoff`): repeated assign/return cycles within the same organization no longer hide earlier files; only when a device moves from another organization is media restricted to `modifiedAt >= start of the current organization's unbroken run`.
- **2026-12-21:** Added weak `ETag`, `Last-Modified`, `If-None-Match` / `If-Modified-Since` `304 Not Modified`, and `If-Range` handling to gallery file responses (strictly after auth/scope/handover-cutoff checks) and updated gallery `Cache-Control` to `private, max-age=86400`. Alert media headers are unchanged.
- **2026-12-21:** Added optional `posterName` on `GET /api/media/devices/:deviceId/files?kind=video`, paired from the cached image listing (stem match first, nearest-in-time within 60 s fallback, 1-to-1) after applying role scope and handover cutoff.
- **2026-12-21:** Added read-only `GET /api/devices/health-analytics` endpoint returning OHLC (`open`, `close`, `min`, `max`, `sampleCount`) stats for `temp`, `cpu`, and `ram` from historical `DEVICE_STATUS` `SUCCESS` commands (with `Device.lastHealth` fallback).
- **2026-12-25:** Added read-only `GET /api/alerts/daily-counts` endpoint returning KPI totals (`totalDevices`, `totalEvents`, `totalAlerts`) and paginated device counts including `0`-event devices (`eventsCount` = all severities, `alertsCount` = `WARNING` + `CRITICAL`).

---

## 11. Media Gallery (`/api/media`)

Read-only browser for images and videos stored directly in SFTP device folders (`<SFTP_BASE_PATH>/<Device.serialNo>/<SFTP_IMAGE_DIR|SFTP_VIDEO_DIR>/`), with no database media rows involved.

### Role Matrix

| Action | `SUPER_ADMIN` | `ADMIN` | `USER` |
|---|---|---|---|
| List devices | All non-`RETIRED` devices with a `serialNo` | `ASSIGNED` devices in `AdminOrg` | `ASSIGNED` devices in own org (`ALL`: all active places; `SELECTED`: `DeviceAccess` or `PlaceAccess`) |
| List / view files (`inline`) | All files in folder | Only `modifiedAt >= currentAssignment.assignedAt` | Only `modifiedAt >= currentAssignment.assignedAt` |
| Download (`?download=1`) | Allowed (`Content-Disposition: attachment`) | Allowed (`Content-Disposition: attachment`) | Denied (`403`) |

- **Handover cutoff rule:** For `ADMIN` and `USER`, `getMediaCutoff(deviceId, currentOrgId)` finds the most recent assignment of the device whose `orgId` differs from the current open assignment (`returnedAt IS NULL`). If none exists (the device has only ever belonged to `currentOrgId`), there is **no cutoff** and all files in the folder are visible. If one exists, the cutoff is the earliest `assignedAt` of the current organization's unbroken run after that other-org assignment began, and only files with `modifiedAt >= cutoff` (inclusive) are listed or streamed (`404` on direct stream of an older file). Repeated assign/return cycles inside the same organization do not move the cutoff. Example: `A` only → no cutoff; `A → B` → `B`'s cutoff is `B`'s first assignment start (`A` gets `404`); `A → B → A` → cutoff is the start of `A`'s second run. `SUPER_ADMIN` always sees all files. Devices without a current open assignment return `404` for `ADMIN` and `USER`.
- **Accepted download limitation:** Blocking `?download=1` for `USER` stops the server-initiated download action only; a `USER` can still save an image that the browser displays inline.
- **Listing cache & safety:** Directory metadata is cached in memory per `serialNo:kind` (TTL 30 s, max 100 entries, capped at 50,000 files with `truncated: true`). Role scope and `assignedAt` cutoff filters run **after** reading the cache on every request. Remote paths are never returned or logged.
- **Optional SFTP env var (names only):** `SFTP_QUEUE_WAIT_MS` (default `10000`, FIFO wait before returning `503` when the pooled SFTP slots are full).

### `GET /api/media/devices`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER`
- **Query Params:** `search` (optional, case-insensitive on `serialNo`, `name`, or active `place.name`), `page` (default `1`), `limit` (default `20`, max `100`).
- **Success (`200`):** `{ success: true, data: { items: [{ id, serialNo, name, status, place, org }], pagination } }`.
- **Errors:** `400`, `401`, `403`.

### `GET /api/media/devices/:deviceId/files`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER`
- **Query Params:** `kind` (`image` | `video`, required), `from`, `to` (optional ISO date/datetime filtering `modifiedAt`), `page` (default `1`), `limit` (default `24`, max `100`).
- **Success (`200`):** `{ success: true, data: { items: [{ name, kind, size, modifiedAt, contentType, posterName? }], pagination, truncated } }` (newest first by `modifiedAt`). For `kind=video`, `posterName` is the paired image filename (stem match first, nearest-in-time within 60 s fallback, each image used at most once, computed after applying scope and handover cutoff to both listings) or `null`. Missing SFTP folder returns empty `items` (`200`).
- **Errors:** `400` (invalid ID, `kind`, `from`/`to`, `from > to`, `page`, `limit`), `401`, `403`, `404` (device missing/out-of-scope/unassigned), `502` (SFTP error), `503` (SFTP not configured or pool queue wait timed out).

### `GET /api/media/devices/:deviceId/files/:kind/:name`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER` (`USER` receives `403` when `?download=1`).
- **Validation:** `:name` must be a single segment matching `^[A-Za-z0-9._ \-()]+$` with no leading dot, slash, backslash, `..`, null byte, or control characters, and an extension matching `:kind` (`jpg/jpeg/png/webp` or `mp4/webm/mov/mkv`).
- **Headers:** `Content-Type`, `Accept-Ranges: bytes`, `Cache-Control: private, max-age=86400` (no `immutable`), weak `ETag` (`size + mtime`), `Last-Modified`, `Content-Disposition: inline` (or RFC 5987 `attachment; filename="..."; filename*=UTF-8''...` when `?download=1`). Supports conditional `304 Not Modified` (`If-None-Match` / `If-Modified-Since`, evaluated strictly **after** auth, scope, and handover-cutoff checks so `403`/`404` always wins over `304`), single byte `Range` (`206` / `416`), and `If-Range` (returns full `200` on validator mismatch).
- **Errors:** `400`, `401`, `403` (`USER` download), `404` (device or file missing / older than `assignedAt`), `416`, `502`, `503`.

---

## 12. Device Health Analytics

### `GET /api/devices/health-analytics`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER` (scoped via `getDeviceFilter`)
- **Query Params:** `range` (`24h` | `7d` | `30d` | `all`, default `7d`), optional `orgId` (ignored for `USER`; out-of-scope `ADMIN` → `404`), optional `placeId` (out-of-scope `ADMIN` → `404`), optional `search` (`serialNo` / `name`).
- **Success (`200`):** `{ success: true, data: { range, since, items: [{ id, serialNo, name, status, org, place, lastHealthAt, metrics: { temp, cpu, ram } }] } }` where each metric is `{ open, close, min, max, sampleCount } | null`, computed from ascending `DeviceCommand` rows (`command: "DEVICE_STATUS"`, `status: "SUCCESS"`) with fallback to `Device.lastHealth` when no command rows exist in range.
- **Errors:** `400` (invalid `range`, `orgId`, `placeId`, `search`), `401`, `403`, `404` (`ADMIN` out-of-scope `orgId` / `placeId`).

---

## 13. Daily Event Count

### `GET /api/alerts/daily-counts`
- **Allowed Roles:** `SUPER_ADMIN`, `ADMIN`, `USER` (device list scoped via `getDeviceFilter`)
- **Query Params:** `from`, `to` (optional ISO-8601 datetimes filtering `Alert.occurredAt`; `from > to` → `400`), `orgId` (optional; ignored for `USER`; out-of-scope `ADMIN` → `404`), `placeId` (optional; out-of-scope `ADMIN` → `404`), `deviceId` (optional), `sortBy` (`serialNo` | `events` | `alerts`, default `events`), `sortOrder` (`asc` | `desc`, default `desc`), `page` (default `1`), `limit` (default `20`, max `100`).
- **Counting rule:** `eventsCount` = all `Alert` rows (`INFO`, `WARNING`, `CRITICAL`); `alertsCount` = `WARNING` + `CRITICAL` rows only. Includes all scoped devices even with `0` events/alerts.
- **Success (`200`):** `{ success: true, data: { summary: { totalDevices, totalEvents, totalAlerts }, items: [{ deviceId, serialNo, deviceName, place, org, eventsCount, alertsCount }], pagination } }`.
- **Errors:** `400`, `401`, `403`, `404` (`ADMIN` out-of-scope `orgId` / `placeId`).
