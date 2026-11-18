# MyGroupTrip Backend - Product Requirements Document (PRD)

## 1. Executive Summary
The **MyGroupTrip Backend** is a high-performance REST and WebSocket API built with **Fastify**, **TypeScript**, and **Prisma ORM**. It provides real-time backend services for group trip creation, public trip exploration, member join requests, approval workflows, WebSocket live chat, convoy location tracking, shared expense splitting, and story media management.

---

## 2. API Modules & Endpoints

### 2.1 Trip Management (`/api/trips`)
* `POST /api/trips` — Create a new trip expedition.
* `GET /api/trips` — List trips for the authenticated user.
* `GET /api/trips/explore` — List public trips with distance and search filters.
* `GET /api/trips/public/:tripId` — Public pre-join trip summary overview (accessible to non-members).
* `GET /api/trips/:tripId` — Full trip details (requires approved member verification).
* `POST /api/trips/join` — Join a trip via invite code or submit join request.
* `GET /api/trips/:tripId/requests` — List pending join requests for trip host.
* `PUT /api/trips/:tripId/requests/:userId` — Approve or reject join request (`approved` / `rejected`).
* `DELETE /api/trips/:tripId/members/:memberId` — Remove member from trip (host only).

### 2.2 Real-Time WebSockets (`/api/ws/trips`)
* `/api/ws/trips/:tripId/chat` — Real-time group chat WebSocket endpoint.
* `/api/ws/trips/:tripId/track` — Real-time member location tracking stream.

### 2.3 Account & Authentication (`/api/account`, `/api/auth`)
* `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/google` — User authentication.
* `GET /api/auth/me` — Current user profile information.
* `DELETE /api/account` — Delete user account and cleanup resources.

---

## 3. Data Integrity & Authorization Security
* **Authentication Guard (`authGuard`)**: Enforces valid JWT token in authorization headers.
* **Member Verification (`verifyMember`)**: Restricts access to private trip workspace data (chat, expenses, live map) strictly to approved members.
* **Host Verification**: Only trip leaders (`leader_id === user_id`) can approve/reject join requests, edit trip settings, or delete a trip.
