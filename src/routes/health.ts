import type { FastifyInstance } from 'fastify';

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => ({ message: 'MyGroupTrip API' }));

  app.get('/debug/ws-path/:trip_id', async (request) => {
    const { trip_id } = request.params as { trip_id: string };
    return { ok: true, expected_ws: `/ws/trips/${trip_id}/chat` };
  });
}
