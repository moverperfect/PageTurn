CREATE TABLE `holding_periods` (
	`id` text PRIMARY KEY NOT NULL,
	`library_entry_id` text NOT NULL,
	`type` text NOT NULL,
	`started_on` text NOT NULL,
	`ended_on` text,
	`end_reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`library_entry_id`) REFERENCES `library_entries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `holding_periods_entry_started_idx` ON `holding_periods` (`library_entry_id`,`started_on`);