CREATE TABLE IF NOT EXISTS "emailChangeTokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"userId" uuid NOT NULL,
	"tokenHash" varchar(64) NOT NULL,
	"previousEmail" varchar(254) NOT NULL,
	"newEmail" varchar(254) NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"consumedAt" timestamp with time zone,
	"noticeSentAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emailChangeTokens_tokenHash_unique" UNIQUE("tokenHash")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "emailChangeTokens" ADD CONSTRAINT "emailChangeTokens_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "emailChangeTokens_userId_idx" ON "emailChangeTokens" USING btree ("userId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "emailChangeTokens_expiresAt_idx" ON "emailChangeTokens" USING btree ("expiresAt");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "emailChangeTokens_one_live_per_user" ON "emailChangeTokens" USING btree ("userId") WHERE "emailChangeTokens"."consumedAt" IS NULL;