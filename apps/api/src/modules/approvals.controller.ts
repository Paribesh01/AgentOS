import { Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, Post, Query, Req } from "@nestjs/common";
import { z } from "zod";
import type { AuthedRequest } from "../auth.guard.js";
import { DEPS, type Deps } from "../deps.js";
import { parse } from "../validate.js";

const decideSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  /** Edited arguments (approve only). */
  args: z.unknown().optional(),
  reason: z.string().max(2000).optional(),
});

@Controller("approvals")
export class ApprovalsController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** The approvals inbox. */
  @Get()
  async list(@Req() req: AuthedRequest, @Query("status") status = "pending") {
    const { rows } = await this.d.pool.query(
      `SELECT ap.*, r.status AS run_status, a.name AS agent_name, r.input AS run_input
         FROM approvals ap
         JOIN runs r ON r.id = ap.run_id
         LEFT JOIN agents a ON a.id = r.agent_id
        WHERE r.project_id = $1 AND ($2 = 'all' OR ap.status::text = $2)
        ORDER BY ap.created_at DESC
        LIMIT 200`,
      [req.projectId, status],
    );
    return rows;
  }

  /** Approve (optionally with edited arguments) or reject with a reason. */
  @Post(":id/decide")
  async decide(@Req() req: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    const d = parse(decideSchema, body);
    const { rows } = await this.d.pool.query(
      `SELECT ap.id FROM approvals ap JOIN runs r ON r.id = ap.run_id WHERE ap.id = $1 AND r.project_id = $2`,
      [z.string().uuid().safeParse(id).success ? id : null, req.projectId],
    );
    if (!rows[0]) throw new NotFoundException("approval not found");
    const result = await this.d.store.decideApproval(id, {
      decision: d.decision,
      args: d.decision === "approve" ? d.args : undefined,
      reason: d.reason,
      by: req.actor,
    });
    if (!result?.ok) throw new ConflictException(`approval is already ${result?.status}`);
    await this.d.doorbell.ring(result.runId, 0, result.queue).catch(() => {});
    return result;
  }
}
