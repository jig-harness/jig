CREATE TABLE `hub_feed_projections` (
	`partition` text NOT NULL,
	`repository` text NOT NULL,
	`incarnation` text NOT NULL,
	`fold_version` integer NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`partition`, `repository`)
);
--> statement-breakpoint
CREATE INDEX `hub_feed_projections_updated` ON `hub_feed_projections` (`partition`,`updated_at`);--> statement-breakpoint
CREATE TABLE `hub_viewer_grants` (
	`partition` text NOT NULL,
	`viewer` text NOT NULL,
	`repositories` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `viewer`)
);
--> statement-breakpoint
CREATE INDEX `hub_reports_incarnation_rev` ON `hub_reports` (`partition`,`incarnation`,`revision`);--> statement-breakpoint
CREATE INDEX `hub_reports_kind_key` ON `hub_reports` (`partition`,`kind`,`key`);