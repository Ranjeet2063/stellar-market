-- Add freelancer milestone submission details captured with the submit action.
ALTER TABLE "Milestone"
  ADD COLUMN "submissionDescription" TEXT,
  ADD COLUMN "submissionLinks" TEXT,
  ADD COLUMN "submissionAttachments" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
