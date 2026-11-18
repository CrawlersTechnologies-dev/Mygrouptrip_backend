# MyGroupTrip Backend - Technical Stack & Architecture

## 1. Core Framework & Environment
* **Framework**: Fastify (`v4.x+`)
* **Language**: TypeScript (`v5.x+`)
* **Runtime**: Node.js (`v18.x` / `v20.x`)
* **ORM**: Prisma ORM (`PostgreSQL`)
* **Validation**: Zod schema validation
* **WebSockets**: `@fastify/websocket`
* **Testing**: Vitest

---

## 2. Directory Structure

```text
mygrouptrip_backend/
├── src/
│   ├── config/             # Environment variables (env.ts)
│   ├── middleware/         # auth.js, authGuard, optionalAuth
│   ├── modules/
│   │   ├── admin/          # Analytics & admin routes
│   │   ├── chat/           # Chat service & routes
│   │   ├── convoy/         # Convoy tracking service & routes
│   │   ├── expenses/       # Expenses service & routes
│   │   ├── stories/        # Story posts & media upload routes
│   │   └── trips/          # Trips routes, service, controller, repository, schema
│   ├── routes/             # Account, Health, Maps, Voice routes
│   ├── utils/              # httpError, inviteCache, jwt
│   ├── websocket/          # WebSocket connection handlers
│   └── app.ts              # Fastify server instantiation
├── prisma/
│   └── schema.prisma       # Database models & relationships
├── Dockerfile
├── docker-compose.yml
└── package.json
```

---

## 3. Database Schema Models (Prisma)
* `User`: User accounts, auth tokens, profile pictures.
* `Trip`: Trip metadata, start/destination coordinates, leader_id, status (`planning`, `active`, `completed`, `cancelled`), invite_code.
* `TripMember`: Junction table mapping users to trips, tracking `request_status` (`approved`, `pending`, `rejected`, `waitlisted`) and member vehicle types.
* `ChatMessage`: Group chat messages, voice notes, media attachments.
* `TripExpense`: Shared trip expenses, payer_id, split percentages.
