CREATE TABLE `admitted_deliveries` (
	`partition` text NOT NULL,
	`source` text NOT NULL,
	`delivery_id` text NOT NULL,
	`admitted_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `source`, `delivery_id`)
);
--> statement-breakpoint
CREATE INDEX `admitted_deliveries_admitted` ON `admitted_deliveries` (`partition`,`admitted_at`);--> statement-breakpoint
CREATE TABLE `redrive_marks` (
	`partition` text NOT NULL,
	`source` text NOT NULL,
	`reached_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `source`)
);
--> statement-breakpoint
CREATE TABLE `webhook_bodies` (
	`partition` text NOT NULL,
	`source` text NOT NULL,
	`delivery_id` text NOT NULL,
	`body` text,
	`size` integer NOT NULL,
	`reread` integer NOT NULL,
	`issue` text,
	`received_at` integer NOT NULL,
	`applied_at` integer,
	PRIMARY KEY(`partition`, `source`, `delivery_id`)
);
--> statement-breakpoint
CREATE INDEX `webhook_bodies_applied` ON `webhook_bodies` (`partition`,`applied_at`);--> statement-breakpoint
CREATE INDEX `webhook_bodies_size` ON `webhook_bodies` (`partition`,`size`);--> statement-breakpoint
CREATE INDEX `webhook_bodies_bodiless` ON `webhook_bodies` (`partition`,`received_at`) WHERE "webhook_bodies"."body" is null;--> statement-breakpoint
CREATE INDEX `webhook_bodies_issue` ON `webhook_bodies` (`partition`,`source`,`issue`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`partition` text NOT NULL,
	`source` text NOT NULL,
	`delivery_id` text NOT NULL,
	`event` text NOT NULL,
	`received_at` integer NOT NULL,
	`body_hash` text NOT NULL,
	`issue` text,
	`departure` integer NOT NULL,
	PRIMARY KEY(`partition`, `source`, `delivery_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_body` ON `webhook_deliveries` (`partition`,`source`,`body_hash`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_received` ON `webhook_deliveries` (`partition`,`received_at`);--> statement-breakpoint
CREATE TABLE `webhook_rates` (
	`partition` text NOT NULL,
	`source` text NOT NULL,
	`second_at` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`partition`, `source`, `second_at`)
);
--> statement-breakpoint
CREATE INDEX `webhook_rates_second` ON `webhook_rates` (`partition`,`second_at`);