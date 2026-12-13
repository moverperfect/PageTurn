CREATE TABLE `legacy_reading_claims` (
	`session_id` text PRIMARY KEY NOT NULL,
	`book_id` text NOT NULL,
	FOREIGN KEY (`book_id`) REFERENCES `legacy_reading_links`(`book_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `legacy_reading_claims_book` ON `legacy_reading_claims` (`book_id`);--> statement-breakpoint
CREATE TABLE `legacy_reading_links` (
	`book_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`review_reason` text,
	`attempt_id` text,
	`undo_token` text,
	`session_count` integer NOT NULL,
	`source_facts` text,
	`imported_facts` text,
	FOREIGN KEY (`book_id`) REFERENCES `books`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`) REFERENCES `reading_attempts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `legacy_reading_links_attempt` ON `legacy_reading_links` (`attempt_id`);--> statement-breakpoint
ALTER TABLE `attempt_editions` ADD `prior_page` integer;--> statement-breakpoint
ALTER TABLE `attempt_sessions` ADD `legacy_pages_read` integer;