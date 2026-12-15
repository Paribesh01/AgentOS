import { BadRequestException } from "@nestjs/common";
import type { z } from "zod";

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new BadRequestException({ message: "invalid request", issues: r.error.issues });
  return r.data;
}
