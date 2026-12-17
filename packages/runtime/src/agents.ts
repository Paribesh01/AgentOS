import type { Pool } from "@agentos/db/pool";
import type { AgentSpec } from "@paribeshn/agentos";

export interface AgentRow {
  id: string;
  project_id: string;
  name: string;
  version: number;
  model: string;
  system_prompt: string;
  tools: AgentSpec["tools"];
  approval_policy: AgentSpec["approvalPolicy"];
  max_steps: number;
  queue: string;
  created_at: Date;
}

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );

const fingerprint = (s: Pick<AgentSpec, "model" | "systemPrompt" | "tools" | "approvalPolicy" | "maxSteps" | "queue">) =>
  canonical([s.model, s.systemPrompt, s.tools, s.approvalPolicy, s.maxSteps, s.queue ?? "default"]);

/**
 * Create or update an agent. Agent rows are immutable: a changed definition
 * inserts version N+1, so runs in flight keep replaying against the version
 * they started with. An unchanged definition returns the latest version.
 */
export async function upsertAgent(
  pool: Pool,
  projectId: string,
  spec: AgentSpec,
): Promise<{ agent: AgentRow; created: boolean }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await latestAgentByName(pool, projectId, spec.name);
    if (
      latest &&
      fingerprint({
        model: latest.model,
        systemPrompt: latest.system_prompt,
        tools: latest.tools,
        approvalPolicy: latest.approval_policy,
        maxSteps: latest.max_steps,
        queue: latest.queue,
      }) === fingerprint(spec)
    ) {
      return { agent: latest, created: false };
    }
    const { rows } = await pool.query<AgentRow>(
      `INSERT INTO agents (project_id, name, version, model, system_prompt, tools, approval_policy, max_steps, queue)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
       ON CONFLICT (project_id, name, version) DO NOTHING
       RETURNING *`,
      [
        projectId,
        spec.name,
        (latest?.version ?? 0) + 1,
        spec.model,
        spec.systemPrompt,
        JSON.stringify(spec.tools),
        JSON.stringify(spec.approvalPolicy),
        spec.maxSteps,
        spec.queue ?? "default",
      ],
    );
    if (rows[0]) return { agent: rows[0], created: true };
    // Lost a race with a concurrent upsert: read the new latest and compare again.
  }
  throw new Error(`could not upsert agent ${spec.name}: concurrent updates`);
}

export async function latestAgentByName(pool: Pool, projectId: string, name: string): Promise<AgentRow | null> {
  const { rows } = await pool.query<AgentRow>(
    `SELECT * FROM agents WHERE project_id = $1 AND name = $2 ORDER BY version DESC LIMIT 1`,
    [projectId, name],
  );
  return rows[0] ?? null;
}

export async function getAgent(pool: Pool, id: string): Promise<AgentRow | null> {
  const { rows } = await pool.query<AgentRow>(`SELECT * FROM agents WHERE id = $1`, [id]);
  return rows[0] ?? null;
}
