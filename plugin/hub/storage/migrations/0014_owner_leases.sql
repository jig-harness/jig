CREATE TABLE `owner_disables` (
	`partition` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL,
	`disabled_until` integer,
	`designated_host` text,
	`proof_expires_at` integer
);
--> statement-breakpoint
CREATE INDEX `owner_disables_read` ON `owner_disables` (`partition`,`generation`,`disabled_until`,`designated_host`,`proof_expires_at`);--> statement-breakpoint
CREATE TABLE `owner_leases` (
	`partition` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`lease_until` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `owner_leases_read` ON `owner_leases` (`partition`,`host`,`lease_until`);--> statement-breakpoint
CREATE TABLE `owner_undo_acks` (
	`partition` text NOT NULL,
	`repository` text NOT NULL,
	`host` text NOT NULL,
	`acknowledged_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `repository`, `host`)
);
--> statement-breakpoint
CREATE INDEX `owner_undo_acks_read` ON `owner_undo_acks` (`partition`,`repository`,`host`,`acknowledged_at`);--> statement-breakpoint
CREATE TABLE `owner_undos` (
	`partition` text NOT NULL,
	`repository` text NOT NULL,
	`token` text NOT NULL,
	`generation` integer NOT NULL,
	`requested_at` integer NOT NULL,
	`designated_host` text,
	`proof_expires_at` integer,
	`state` text NOT NULL,
	PRIMARY KEY(`partition`, `repository`)
);
--> statement-breakpoint
CREATE INDEX `owner_undos_pending` ON `owner_undos` (`partition`,`state`,`repository`,`token`,`generation`,`requested_at`,`designated_host`,`proof_expires_at`);--> statement-breakpoint
ALTER TABLE `hub_enrollments` ADD `owner_epoch` text;