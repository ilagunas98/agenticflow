import type { ZodError } from 'zod';

/**
 * Renders a `ZodError` as one human-readable line for an HTTP 400.
 *
 * A `ZodError` thrown out of a route handler becomes a Fastify **500**, which
 * blames the server for what is a client's malformed body — see
 * `routes/projects.ts`'s `DELETE /:id`, which already uses `safeParse` for
 * exactly this reason. This helper exists so the routes that carry a
 * `scheduleTriggerInputSchema` can do the same *and* say which field was
 * wrong: "runAt must be in the future" is actionable, "Bad Request" is not.
 */
export function formatZodIssues(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}
