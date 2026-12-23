-- AlterTable
ALTER TABLE "repo" ADD COLUMN "github_repo_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "repo_github_repo_id_key" ON "repo"("github_repo_id");
