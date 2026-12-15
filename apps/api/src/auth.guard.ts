import { type CanActivate, type ExecutionContext, Inject, Injectable, UnauthorizedException, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { DEPS, hashKey, type Deps } from "./deps.js";

export const Public = () => SetMetadata("public", true);

export interface AuthedRequest extends Request {
  projectId: string;
  actor: string;
}

/**
 * Every route is scoped to a project. Callers authenticate with an API key
 * (Authorization: Bearer <key> or x-api-key). Keys are stored as SHA-256 hashes.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(DEPS) private readonly deps: Deps,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>("public", [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    const key =
      (header?.startsWith("Bearer ") ? header.slice(7) : undefined) ??
      (req.headers["x-api-key"] as string | undefined) ??
      (typeof req.query.api_key === "string" ? req.query.api_key : undefined); // EventSource cannot set headers
    if (!key) throw new UnauthorizedException("missing API key");
    const { rows } = await this.deps.pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects WHERE api_key_hash = $1`,
      [hashKey(key)],
    );
    if (!rows[0]) throw new UnauthorizedException("invalid API key");
    req.projectId = rows[0].id;
    req.actor = (req.headers["x-agentos-user"] as string | undefined) ?? `apikey:${rows[0].name}`;
    return true;
  }
}
