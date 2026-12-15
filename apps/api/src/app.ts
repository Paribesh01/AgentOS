import "reflect-metadata";
import { Module, type DynamicModule, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { AuthGuard } from "./auth.guard.js";
import { DEPS, type Deps } from "./deps.js";
import { AgentsController } from "./modules/agents.controller.js";
import { ApprovalsController } from "./modules/approvals.controller.js";
import { McpController } from "./modules/mcp.controller.js";
import { MetricsController } from "./modules/metrics.controller.js";
import { RunsController } from "./modules/runs.controller.js";

@Module({})
class AppModule {
  static with(deps: Deps): DynamicModule {
    return {
      module: AppModule,
      controllers: [AgentsController, RunsController, ApprovalsController, McpController, MetricsController],
      providers: [{ provide: DEPS, useValue: deps }, { provide: APP_GUARD, useClass: AuthGuard }],
    };
  }
}

export async function createApp(deps: Deps, opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.with(deps), { logger: opts.logger === false ? false : ["error", "warn", "log"] });
  app.enableCors({ origin: process.env.WEB_ORIGIN?.split(",") ?? true, credentials: true });
  // BigInt ids and NUMERIC values serialize as strings instead of throwing.
  const http = app.getHttpAdapter().getInstance();
  http.set("json replacer", (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  app.enableShutdownHooks();
  return app;
}
