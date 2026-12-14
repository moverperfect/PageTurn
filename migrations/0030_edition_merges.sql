CREATE TABLE `edition_merges` (
	`duplicate_id` text PRIMARY KEY NOT NULL,
	`canonical_id` text NOT NULL,
	`original_canonical_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`canonical_title` text NOT NULL,
	`canonical_date` text,
	`duplicate_title` text NOT NULL,
	`duplicate_date` text,
	`conflicts` text NOT NULL,
	`merged_at` text NOT NULL,
	FOREIGN KEY (`canonical_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `edition_merges_canonical_idx` ON `edition_merges` (`canonical_id`);