ALTER TABLE `webhook_deliveries` ADD `hint` text;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `source_version` integer;--> statement-breakpoint
CREATE INDEX `world_facts_by_head` ON `world_facts` (`partition`,`value`) WHERE "world_facts"."fact" = 'head';