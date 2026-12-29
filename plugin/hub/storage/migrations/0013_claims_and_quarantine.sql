CREATE TABLE `hub_claim_slots` (
	`partition` text PRIMARY KEY NOT NULL,
	`declared` integer NOT NULL,
	`taken` integer NOT NULL,
	`declared_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `hub_claims` (
	`partition` text NOT NULL,
	`stage` text NOT NULL,
	`target` text NOT NULL,
	`attempt` integer NOT NULL,
	`host` text NOT NULL,
	`claim` text NOT NULL,
	`granted_at` integer NOT NULL,
	`lease_until` integer NOT NULL,
	`ended_at` integer,
	`end` text,
	PRIMARY KEY(`partition`, `stage`, `target`)
);
--> statement-breakpoint
CREATE TABLE `quarantine` (
	`partition` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`started_at` integer NOT NULL,
	`quarantine_until` integer NOT NULL
);
