import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { rateLimited } from "@/lib/rate-limit";
import { hermesScopes, type HermesScope } from "@/server/hermes-scopes";

const credentialsSchema = z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime(),
  scopes: z.array(z.enum(hermesScopes)),
})).max(8).refine((keys) => new Set(keys.map((key) => key.id)).size === keys.length);

type Scope = HermesScope;
type Result = { response: Response; target?: string; metadata?: Record<string, string | number>; auditPersisted?: true };

export async function hermesReporting(request: Request, scope: Scope, run: (context: { requestId: string; credentialId: string }, scopes: readonly Scope[]) => Promise<Result>) {
  const requestId = randomUUID();
  const reply = (status: number) => new Response(null, {
    status,
    headers: { "Cache-Control": "no-store", "X-Request-Id": requestId },
  });
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
  let credential: z.infer<typeof credentialsSchema>[number] | undefined;
  let result: Result;
  try {
    const credentials = credentialsSchema.parse(JSON.parse(process.env.PERSONA_HERMES_CREDENTIALS ?? "[]"));
    if (match) {
      const digest = createHash("sha256").update(match[1]).digest();
      credential = credentials.find((key) => timingSafeEqual(digest, Buffer.from(key.sha256, "hex")));
    }

    if (!credential || Date.parse(credential.expiresAt) <= Date.now()) {
      if (rateLimited("hermes:unauthenticated", 30, 60_000)) return reply(429);
      result = { response: reply(401) };
    } else if (rateLimited("hermes:reporting", 30, 60_000)) {
      return reply(429);
    } else if (!credential.scopes.includes(scope)) {
      result = { response: reply(403) };
    } else {
      result = await run({ requestId, credentialId: credential.id }, credential.scopes);
    }
  } catch {
    result = { response: reply(500) };
  }

  try {
    if (!result.auditPersisted) await db.auditLog.create({
      data: {
        actorEmail: credential ? "service:hermes" : null,
        action: `hermes.${scope}`,
        resource: result.target ?? "Reporting",
        diff: {
          requestId,
          credentialId: credential?.id ?? null,
          status: result.response.status,
          ...result.metadata,
        },
      },
    });
  } catch {
    console.error("[hermes] reporting audit write failed", { requestId, scope });
    result = { response: reply(503) };
  }
  result.response.headers.set("Cache-Control", "no-store");
  result.response.headers.set("X-Request-Id", requestId);
  return result.response;
}
