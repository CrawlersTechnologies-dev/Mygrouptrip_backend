/**
 * Domain-level HTTP errors. Thrown by services, caught by Fastify's global
 * error handler, which formats them into the exact FastAPI response shape:
 *   { "detail": "<message>" }
 * with the given HTTP status code.
 */
export class HttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'HttpError';
  }
}

export const httpError = (status: number, detail: string) => new HttpError(status, detail);
