DROP INDEX `webhook_bodies_size`;--> statement-breakpoint
CREATE INDEX `webhook_bodies_pending_size` ON `webhook_bodies` (`partition`,`applied_at`,`size`) WHERE "webhook_bodies"."applied_at" is null;