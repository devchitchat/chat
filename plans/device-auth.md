# Phase 5 — Device Authorization Flow

Lets a local agent (Dot, Claude desktop, any headless process) get a bot token
by having the human approve it in the browser — no admin panel required, no
copy-pasting tokens into config files.

Modelled on **RFC 8628 OAuth 2.0 Device Authorization Grant**.

---

## User-facing flow

```
1. Dot starts up, calls  POST /api/device  { client_name: "Dot" }
   ← { device_code, user_code, verification_uri, expires_in: 300, interval: 5 }

2. Dot opens  verification_uri  in the system browser (or prints it).
   verification_uri = http://localhost:3000/auth/device?code=ABCD-1234

3. Browser: user is already signed in → sees approval card:
     "Dot is requesting access to devchitchat. Approve?"
     [Approve]  [Deny]

   If not signed in → redirected to /login?next=/auth/device?code=...

4. User clicks Approve.
   Server creates a bot user  ("dot-<handle>")  and a bot token linked to it.
   Marks the device_auth_request as approved, stores token_id.

5. Dot polls  POST /api/device/token  { device_code }  every 5 s.
   ← { status: "pending" }   (while waiting)
   ← { status: "approved", bot_token: "..." }  (once approved)
   ← { status: "denied" }   or  { status: "expired" }

6. Dot saves the bot_token and connects to the WebSocket with it.
   Future startups: Dot skips the flow and connects directly.
```

---

## Schema — migration 008

```sql
CREATE TABLE device_auth_requests (
  device_code  TEXT    NOT NULL PRIMARY KEY,   -- secret, returned to Dot only
  user_code    TEXT    NOT NULL UNIQUE,         -- short code shown in browser URL / UI
  client_name  TEXT    NOT NULL,               -- display name shown on approval page
  approved_by  TEXT    REFERENCES users(user_id),
  token_id     TEXT    REFERENCES bot_tokens(token_id),
  denied       INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_poll_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_device_auth_user_code ON device_auth_requests (user_code);
```

---

## Service — DeviceAuthService

```
createRequest({ clientName })
  → inserts row; returns { deviceCode, userCode, verificationUri, expiresIn, interval }

getByUserCode({ userCode })
  → returns request row or null

approveRequest({ userCode, approvingUserId })
  → creates bot user (handle: slugify(clientName) + '-' + shortId)
  → calls botService._insertToken(...)
  → updates row: approved_by, token_id
  → returns { botUserId, handle, token }

denyRequest({ userCode, approvingUserId })
  → sets denied = 1

pollToken({ deviceCode })
  → updates last_poll_at (rate-limiting hook)
  → returns { status: 'pending' | 'approved' | 'denied' | 'expired', token? }
```

Injected into `context.js` alongside existing services.

---

## HTTP routes

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/api/device` | none | Create device request |
| POST | `/api/device/token` | none | Poll for token |
| GET | `/auth/device` | session required | Approval page |
| POST | `/auth/device` | session required | Submit approval / denial |

### POST /api/device
Request body (JSON): `{ client_name: string }`
Response: `{ device_code, user_code, verification_uri, expires_in, interval }`

### POST /api/device/token
Request body (JSON): `{ device_code: string }`
Response: one of
- `{ status: "pending" }`
- `{ status: "approved", bot_token: "..." }`
- `{ status: "denied" }`
- `{ status: "expired" }`

### GET /auth/device
- `?code=ABCD-1234` — pre-fills / validates the user code
- If not signed in → redirect to `/login?next=/auth/device?code=...`
- Renders approval card: client name, who is approving, Approve / Deny buttons

### POST /auth/device
Form fields: `user_code`, `action` (approve | deny)
- Requires session cookie
- On approve → calls `deviceAuthService.approveRequest`
- On deny   → calls `deviceAuthService.denyRequest`
- Redirects to `/auth/device/done` with a success/denied message

---

## Files to create / modify

```
migrate/
  008-device-auth.js                    NEW — schema

src/
  adapters/
    SqliteDeviceAuthRepository.js       NEW
    InMemoryDeviceAuthRepository.js     NEW
  services/
    DeviceAuthService.js                NEW
  context.js                            MODIFY — export + init deviceAuthService
  util/
    slugify.js                          NEW — clientName → handle slug

pages/
  api/
    device/
      index.js                          NEW — POST /api/device
      token.js                          NEW — POST /api/device/token
  auth/
    device.js                           NEW — GET + POST /auth/device
    device.phtml                        NEW — approval page template
    device-done.js                      NEW — GET /auth/device/done
    device-done.phtml                   NEW — success/denied page

test/
  device-auth-service.test.js           NEW — TDD unit tests
```

---

## Security notes

- `device_code` is a full-entropy random token (same generator as bot tokens) — never shown in the browser URL
- `user_code` is short (8 chars, e.g. `ABCD-1234`) — shown in URL and UI only
- Requests expire in 5 minutes (configurable)
- Poll endpoint updates `last_poll_at`; a future rate-limiter can reject polls faster than `interval`
- Bot user created on approval is a normal bot — `roles: ['bot']` — the approving user is recorded in `approved_by` for audit
- One device_code → one bot token, forever. Dot saves it; re-approval creates a new bot user.

---

## Implementation order (inside-out)

1. Migration 008 (schema)
2. `InMemoryDeviceAuthRepository` + `SqliteDeviceAuthRepository`
3. `DeviceAuthService` (TDD — write tests first)
4. Wire into `context.js`
5. HTTP routes (`/api/device`, `/api/device/token`)
6. Approval pages (`/auth/device`, `/auth/device/done`)
