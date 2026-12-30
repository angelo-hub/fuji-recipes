CREATE TABLE "upload_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
-- Images from before claims existed: claimed until their token (15 min) plus
-- the completion grace (30 min) could still be in use.
INSERT INTO "upload_claims" ("id", "expires_at")
SELECT "id", "created_at" + interval '45 minutes' FROM "images"
ON CONFLICT DO NOTHING;
