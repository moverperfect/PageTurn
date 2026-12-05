CREATE TABLE `library_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`edition_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`edition_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `library_entries_user_edition_uidx` ON `library_entries` (`user_id`,`edition_id`);--> statement-breakpoint
CREATE INDEX `library_entries_user_created_idx` ON `library_entries` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `library_entries_edition_id_idx` ON `library_entries` (`edition_id`);