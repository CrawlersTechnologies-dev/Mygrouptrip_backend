# MyGroupTrip Backend - API Governance Guidelines

## 1. Fastify Route & Schema Governance

Whenever a backend API endpoint is created, modified, renamed, or deprecated, you MUST follow this mandatory checklist:

1. **Route Schemas & Docstrings**:
   - Update Fastify route schemas and docstrings in `src/modules/` and `src/routes/`.
   - Ensure Swagger UI (`/api/docs`) reflects accurate request parameter types, body payloads, and response structures.

2. **API Documentation (`README.md`)**:
   - Update `README.md` with endpoint path, HTTP method, auth requirements, query/body params, and response examples.

3. **Status Error Codes**:
   - Return standard HTTP status codes:
     - `200 OK` / `201 Created` — Successful operations.
     - `400 Bad Request` — Validation errors.
     - `401 Unauthorized` — Missing or invalid JWT.
     - `403 Forbidden` — Non-member or unauthorized host operation.
     - `404 Not Found` — Resource not found.

---

## 2. Environment Variable Governance

1. **Environment File Synchronization**:
   - Maintain `.env.example`, `.env.local`, and `.env.production`.
2. **Runtime Validation**:
   - Validate environment variables via Zod schema in `src/config/env.ts`.

---

## 3. Deprecation & Cleanup
- Remove references to deprecated endpoints across both frontend and backend.
- Deconstruct and delete obsolete helper functions or unused API constants.
