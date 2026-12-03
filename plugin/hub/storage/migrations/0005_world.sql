CREATE TABLE `world_facts` (
	`partition` text NOT NULL,
	`target` text NOT NULL,
	`fact` text NOT NULL,
	`value` text,
	`version` integer NOT NULL,
	`copied_at` integer NOT NULL,
	`confirmed_at` integer,
	`dropped_at` integer,
	PRIMARY KEY(`partition`, `target`, `fact`)
);
--> statement-breakpoint
CREATE TABLE `world_rates` (
	`partition` text NOT NULL,
	`key` text NOT NULL,
	`window_at` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`partition`, `key`, `window_at`)
);
--> statement-breakpoint
CREATE INDEX `world_rates_window` ON `world_rates` (`partition`,`window_at`);--> statement-breakpoint
CREATE TABLE `world_targets` (
	`partition` text NOT NULL,
	`target` text NOT NULL,
	`kind` text NOT NULL,
	`scope` text,
	`open` integer NOT NULL,
	`open_version` integer NOT NULL,
	`drive_label` integer NOT NULL,
	`drive_label_version` integer NOT NULL,
	`reported_at` integer,
	`departed` integer NOT NULL,
	`placement_version` integer NOT NULL,
	`marked_at` integer,
	`read_due_at` integer,
	`read_minute_at` integer NOT NULL,
	`reads_in_minute` integer NOT NULL,
	`copied_at` integer NOT NULL,
	`confirmed_at` integer,
	`swept_at` integer,
	`closed_at` integer,
	PRIMARY KEY(`partition`, `target`)
);
--> statement-breakpoint
CREATE INDEX `world_targets_due` ON `world_targets` (`partition`,`read_due_at`) WHERE "world_targets"."read_due_at" is not null;--> statement-breakpoint
CREATE INDEX `world_targets_scope` ON `world_targets` (`partition`,`kind`,`scope`,`swept_at`);--> statement-breakpoint
CREATE INDEX `world_targets_closed` ON `world_targets` (`partition`,`closed_at`) WHERE "world_targets"."closed_at" is not null;--> statement-breakpoint
CREATE INDEX `hub_reports_kind_time` ON `hub_reports` (`partition`,`kind`,`reported_at`) WHERE "hub_reports"."body" is not null;