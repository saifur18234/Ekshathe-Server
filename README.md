# Ekshathe API

Express + MongoDB server for the Ekshathe social development events platform.

## Setup
1. `npm install`
2. Copy `.env.example` to `.env` and fill in `MONGODB_URI` and `CLIENT_URL`
3. `npm run dev`

## Endpoints
| Method | Path | Access |
|---|---|---|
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
