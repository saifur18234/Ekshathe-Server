# Ekshathe API

- **Live backend:** https://ekshathe-server.vercel.app
- **Frontend:** https://ekshathe-client.vercel.app
- **GitHub:** https://github.com/saifur18234/Ekshathe-Server
- **Frontend repo:** https://github.com/saifur18234/Ekshathe-Client

Express + MongoDB server for the Ekshathe social development events platform (Assignment 8 — Hermione). All application logic lives in a single entry point, `index.js`, which also serves as the Vercel serverless function.

## Features
- Public upcoming-events API with search, event-type filter, and a bounded `limit` applied in the MongoDB query
- Full event CRUD with server-side ownership enforcement (only the organiser can update/delete)
- Join / leave events with duplicate-join prevention (unique index) and a per-user joined-events list sorted by date
- JWT-protected writes verified against the frontend's Better Auth JWKS (issuer + audience pinned)
- Strict input validation (types, lengths, event-type allowlist incl. Winter Drive, future-date rule) with safe client-facing errors

## Tech
Node.js (ES modules), Express 4, MongoDB Node.js driver, `jose` (JWKS JWT verification), `cors`, `dotenv`.

## Setup
1. `npm install`
2. Copy `.env.example` to `.env` and fill in the values (see Environment below)
3. `npm run dev` (watch mode) or `npm start` (production-style local run, port `PORT` or 8000)

## Environment variables
Placeholder names only — never commit real values:

| Name | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB connection string (required; evaluated at startup) |
| `DB_NAME` | Database name (defaults to `ekshathe`; must match the frontend's) |
| `CLIENT_URL` | Deployed frontend origin. Used for CORS, the JWKS URL, and JWT issuer/audience — must exactly equal the frontend's `BETTER_AUTH_URL`, no trailing slash. Required at startup |
| `PORT` | Local listen port only (ignored on Vercel) |

## Endpoints
| Method | Path | Access |
|---|---|---|
| GET | `/` | Public (health/root) |
| GET | `/events?limit=&search=&type=` | Public, upcoming only |
| GET | `/events/:id` | Public |
| POST | `/events` | JWT |
| GET | `/my-events` | JWT |
| PUT | `/events/:id` | JWT, owner only |
| DELETE | `/events/:id` | JWT, owner only |
| POST | `/events/:id/join` | JWT |
| DELETE | `/events/:id/join` | JWT |
| GET | `/events/:id/joined` | JWT |
| GET | `/joined` | JWT |

JWTs are issued by Better Auth on the client app and verified here with `jose` against `CLIENT_URL/api/auth/jwks`.

## Authentication, authorization & validation
- Protected routes require `Authorization: Bearer <JWT>`; the token is verified against the frontend JWKS with issuer and audience pinned to `CLIENT_URL`. Missing/invalid/expired tokens return **401**.
- Identity (`req.user`) comes only from the verified token — client-supplied emails are never trusted. Event create records the organiser from the token; update/delete return **403** for non-owners; join refuses the organiser and duplicates (**409**).
- Event payloads are validated server-side (string types, length bounds, event-type allowlist, valid future calendar date, http(s) thumbnail URL) and whitelisted field-by-field — request bodies are never applied directly. Search text is regex-escaped; `limit` must be a positive integer (max 100).
- CORS allows only the `CLIENT_URL` origin (with credentials). Errors return safe generic messages; details are logged server-side by error name only. MongoDB `ObjectId`s are validated before use.

## Deployment (Vercel)
- Framework preset: **Other** · Root Directory: repo root (`./`) · Build/Output/Install: defaults — `vercel.json` routes all requests to the `@vercel/node` build of `index.js`.
- Set `MONGODB_URI`, `CLIENT_URL`, and `DB_NAME` in the Vercel dashboard (see Environment above), then deploy. `NODE_ENV=production` is set by Vercel automatically: the app exports itself for serverless handling instead of listening on a port.
- Verify after deploy: `GET /` returns 200, `GET /events` returns upcoming events, and a CORS preflight from the frontend origin reflects that origin in `Access-Control-Allow-Origin`.
