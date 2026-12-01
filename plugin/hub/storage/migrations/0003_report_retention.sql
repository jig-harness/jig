ALTER TABLE `hub_report_checkpoints` ADD `retired_at` integer;--> statement-breakpoint
CREATE INDEX `hub_report_checkpoints_retired` ON `hub_report_checkpoints` (`partition`,`retired_at`);