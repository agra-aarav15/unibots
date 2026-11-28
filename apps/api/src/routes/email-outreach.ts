import { ORPCError } from "@orpc/server";
import {
  EMAIL_OUTREACH_ALREADY_STARTED,
  EMAIL_OUTREACH_SUPPRESSED,
  startEmailOutreach,
  suppressEmailContact,
} from "@unibot/adapters";
import type { Actor } from "@unibot/contracts";
import type { RouterContext } from "./context.js";

/** One bot's email outreach: who it has reached out to, and the controls to start and stop. */
export function emailOutreachRoutes(ctx: RouterContext) {
  const { deps, repos, authed } = ctx;

  async function view(actor: Actor, botId: string) {
    const bot = await repos.getBot(actor, botId);
    const contacts = await deps.prisma.emailContact.findMany({
      where: { spaceId: bot.spaceId, botId: bot.id },
      orderBy: { createdAt: "desc" },
      select: { address: true, createdAt: true, optedOutAt: true },
    });
    return {
      available: Boolean(deps.email),
      sendingAddress: deps.email ? (deps.emailOutreach?.from ?? null) : null,
      contacts: contacts.map((contact) => ({
        address: contact.address,
        startedAt: contact.createdAt.toISOString(),
        optedOutAt: contact.optedOutAt ? contact.optedOutAt.toISOString() : null,
      })),
    };
  }

  return {
    emailOutreach: {
      status: authed.emailOutreach.status.handler(async ({ context, input }) =>
        view(context.actor, input.botId),
      ),
      start: authed.emailOutreach.start.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!deps.email)
          throw new ORPCError("PRECONDITION_FAILED", {
            message: "Connect a mail provider before a bot can email a customer.",
          });
        const result = await startEmailOutreach(
          { prisma: deps.prisma, events: deps.events, jobs: deps.jobs },
          {
            spaceId: bot.spaceId,
            botId: bot.id,
            userId: context.actor.userId,
            address: input.address,
            brief: input.brief,
          },
        );
        if ("error" in result) {
          const code =
            result.error === EMAIL_OUTREACH_ALREADY_STARTED ||
            result.error === EMAIL_OUTREACH_SUPPRESSED
              ? "CONFLICT"
              : "BAD_REQUEST";
          throw new ORPCError(code, { message: result.error });
        }
        return { address: result.address };
      }),
      stop: authed.emailOutreach.stop.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        await suppressEmailContact(
          { prisma: deps.prisma },
          { spaceId: bot.spaceId, address: input.address },
        );
        return { ok: true as const };
      }),
    },
  };
}
