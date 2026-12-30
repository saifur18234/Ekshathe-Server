# Ekshathe API

**Live backend:** https://ekshathe-server.vercel.app
**Frontend:** https://ekshathe-client.vercel.app
**GitHub:** https://github.com/saifur18234/Ekshathe-Server · Frontend repo: https://github.com/saifur18234/Ekshathe-Client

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
2. Copy `.env.example` to `.env` and fill in `MONGODB_URI` and `CLIENT_URL`
3. `npm run dev`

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
