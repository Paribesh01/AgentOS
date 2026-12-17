-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "queue" TEXT NOT NULL DEFAULT 'default';

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "queue" TEXT NOT NULL DEFAULT 'default';

-- CreateIndex
CREATE INDEX "runs_queue_status_next_wake_at_idx" ON "runs"("queue", "status", "next_wake_at");
