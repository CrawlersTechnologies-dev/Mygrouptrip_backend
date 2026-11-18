import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './expenses.controller.js';

export async function expensesRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:trip_id/expenses', { preHandler: authGuard }, controller.listExpensesHandler);
  app.post('/:trip_id/expenses', { preHandler: authGuard }, controller.createExpenseHandler);
  app.get('/:trip_id/expenses/summary', { preHandler: authGuard }, controller.expenseSummaryHandler);
  app.delete('/:trip_id/expenses/:expense_id', { preHandler: authGuard }, controller.deleteExpenseHandler);
  app.post('/:trip_id/expenses/:expense_id/settle', { preHandler: authGuard }, controller.settleExpenseHandler);
  app.post('/:trip_id/expenses/settlement', { preHandler: authGuard }, controller.createSettlementHandler);
}
