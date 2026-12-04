CREATE TABLE `change_heads` (
	`partition` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`log` text NOT NULL,
	`started_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `change_holds` (
	`partition` text NOT NULL,
	`holder` text NOT NULL,
	`kind` text NOT NULL,
	`taken_at` integer NOT NULL,
	`until_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `holder`)
);
--> statement-breakpoint
CREATE INDEX `change_holds_until` ON `change_holds` (`partition`,`until_at`);--> statement-breakpoint
CREATE TABLE `change_log` (
	`partition` text NOT NULL,
	`seq` integer NOT NULL,
	`target` text NOT NULL,
	`kinds` text NOT NULL,
	`scope` text,
	`at` integer NOT NULL,
	PRIMARY KEY(`partition`, `seq`)
);
--> statement-breakpoint
CREATE INDEX `change_log_at` ON `change_log` (`partition`,`at`);--> statement-breakpoint
CREATE INDEX `change_log_target` ON `change_log` (`partition`,`target`,`seq`);--> statement-breakpoint
CREATE INDEX `change_log_scope` ON `change_log` (`partition`,`scope`,`seq`);