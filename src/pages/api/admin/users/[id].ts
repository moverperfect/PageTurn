import type { APIRoute } from 'astro';
import { eraseAccount } from '../../../../lib/account-erasure';

export const DELETE: APIRoute = context => eraseAccount(context, context.params.id!);
