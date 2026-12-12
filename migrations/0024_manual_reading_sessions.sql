CREATE TABLE `attempt_editions` (
	`id` text PRIMARY KEY NOT NULL,
	`attempt_id` text NOT NULL,
	`edition_id` text NOT NULL,
	`content_start_position` integer NOT NULL,
	FOREIGN KEY (`attempt_id`) REFERENCES `reading_attempts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`edition_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `attempt_editions_pair` ON `attempt_editions` (`attempt_id`,`edition_id`);--> statement-breakpoint
CREATE INDEX `attempt_editions_edition_idx` ON `attempt_editions` (`edition_id`);--> statement-breakpoint
CREATE TABLE `attempt_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`attempt_edition_id` text NOT NULL,
	`reading_date` text NOT NULL,
	`reading_time_seconds` integer NOT NULL,
	`start_position` integer,
	`end_position` integer,
	FOREIGN KEY (`attempt_edition_id`) REFERENCES `attempt_editions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `attempt_sessions_edition_date_idx` ON `attempt_sessions` (`attempt_edition_id`,`reading_date`);