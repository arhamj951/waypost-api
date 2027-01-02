import { buildSchema, graphql, GraphQLError, type GraphQLObjectType } from 'graphql';
import { Problem } from './accounts';
import type { Ctx, Module } from './context';
import { history } from './history';
import { library } from './library';
import { notices } from './notices';
import { publishing } from './publishing';
import { team } from './team';

const MODULES: Module[] = [team, library, history, notices, publishing];

export const schema = buildSchema(MODULES.map((m) => m.types).join('\n'));
for (const m of MODULES)
  for (const type of ['Query', 'Mutation'] as const)
    for (const [name, fn] of Object.entries(m[type] ?? {}))
      (schema.getType(type) as GraphQLObjectType).getFields()[name].resolve = (_src, args, ctx) => fn(args, ctx);

export async function run(ctx: Ctx, source: string, variableValues?: Record<string, unknown>) {
  const out = await graphql({ schema, source, variableValues, contextValue: ctx });
  const errors = out.errors?.map((e: GraphQLError) => {
    const cause = e.originalError;
    if (cause instanceof Problem) return { message: cause.message, code: cause.code, ...cause.extra };
    if (!cause) return { message: e.message, code: 'BAD_REQUEST' };
    console.error(cause);
    return { message: 'Something went wrong on our side. Try again.', code: 'INTERNAL' };
  });
  return errors ? { data: out.data ?? null, errors } : { data: out.data };
}
