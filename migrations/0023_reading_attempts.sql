CREATE TABLE `reading_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`work_id` text NOT NULL,
	`status` text DEFAULT 'not_started' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reading_attempts_status" CHECK("reading_attempts"."status" IN ('not_started', 'currently_reading', 'finished', 'abandoned'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reading_attempts_unfinished_uidx` ON `reading_attempts` (`user_id`,`work_id`) WHERE "reading_attempts"."status" IN ('not_started', 'currently_reading');--> statement-breakpoint
CREATE INDEX `reading_attempts_user_created_idx` ON `reading_attempts` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `reading_attempts_work_id_idx` ON `reading_attempts` (`work_id`);