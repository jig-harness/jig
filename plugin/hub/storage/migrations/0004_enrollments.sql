CREATE TABLE `hub_enrollment_audit` (
	`partition` text NOT NULL,
	`id` text NOT NULL,
	`subject` text NOT NULL,
	`event` text NOT NULL,
	`actor` text NOT NULL,
	`details` text NOT NULL,
	`occurred_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `id`)
);
--> statement-breakpoint
CREATE INDEX `hub_enrollment_audit_time` ON `hub_enrollment_audit` (`partition`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `hub_enrollments` (
	`partition` text NOT NULL,
	`host` text NOT NULL,
	`request` text NOT NULL,
	`scope` text NOT NULL,
	`credential_hash` text NOT NULL,
	`watch_hash` text NOT NULL,
	`next_hash` text,
	`next_expires_at` integer,
	`expires_at` integer NOT NULL,
	`enrolled_at` integer NOT NULL,
	`revoked_at` integer,
	PRIMARY KEY(`partition`, `host`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hub_enrollments_credential` ON `hub_enrollments` (`partition`,`credential_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `hub_enrollments_watch` ON `hub_enrollments` (`partition`,`watch_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `hub_enrollments_next` ON `hub_enrollments` (`partition`,`next_hash`);--> statement-breakpoint
CREATE TABLE `hub_identity` (
	`partition` text PRIMARY KEY NOT NULL,
	`public_key` text NOT NULL,
	`private_key` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `hub_join_attempts` (
	`partition` text NOT NULL,
	`id` text NOT NULL,
	`address` text NOT NULL,
	`received_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `id`)
);
--> statement-breakpoint
CREATE INDEX `hub_join_attempts_address` ON `hub_join_attempts` (`partition`,`address`,`received_at`);--> statement-breakpoint
CREATE INDEX `hub_join_attempts_expiry` ON `hub_join_attempts` (`partition`,`received_at`);--> statement-breakpoint
CREATE TABLE `hub_joins` (
	`partition` text NOT NULL,
	`code` text NOT NULL,
	`poll_hash` text NOT NULL,
	`address` text NOT NULL,
	`request` text NOT NULL,
	`expires_at` integer NOT NULL,
	`failures` integer NOT NULL,
	`grant` text,
	`consumed_at` integer,
	PRIMARY KEY(`partition`, `code`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hub_joins_poll` ON `hub_joins` (`partition`,`poll_hash`);--> statement-breakpoint
CREATE INDEX `hub_joins_expiry` ON `hub_joins` (`partition`,`expires_at`);--> statement-breakpoint
CREATE TABLE `hub_report_checkpoints` (
	`partition` text NOT NULL,
	`incarnation` text NOT NULL,
	`acknowledgement` integer NOT NULL,
	`retired_at` integer,
	PRIMARY KEY(`partition`, `incarnation`)
);
--> statement-breakpoint
CREATE INDEX `hub_report_checkpoints_retired` ON `hub_report_checkpoints` (`partition`,`retired_at`);--> statement-breakpoint
CREATE TABLE `hub_reports` (
	`partition` text NOT NULL,
	`incarnation` text NOT NULL,
	`repository` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`generation` integer NOT NULL,
	`revision` integer NOT NULL,
	`body` text,
	`reported_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `incarnation`, `repository`, `kind`, `key`)
);
--> statement-breakpoint
CREATE INDEX `hub_reports_time` ON `hub_reports` (`partition`,`reported_at`) WHERE "hub_reports"."body" is not null;