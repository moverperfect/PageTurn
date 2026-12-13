ALTER TABLE `reading_attempts` ADD `work_progress` real;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `progress_edition_id` text;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `progress_review` text;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `suggested_progress` real;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `review_edition_id` text;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `progress_revision` integer DEFAULT 0 NOT NULL;