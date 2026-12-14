CREATE TABLE `contributor_merges` (
	`duplicate_id` text PRIMARY KEY NOT NULL,
	`duplicate_name_search` text NOT NULL,
	`canonical_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`canonical` text NOT NULL,
	`duplicate` text NOT NULL,
	`merged_at` text NOT NULL,
	FOREIGN KEY (`canonical_id`) REFERENCES `contributors`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contributor_merges_name_uidx` ON `contributor_merges` (`duplicate_name_search`);--> statement-breakpoint
CREATE INDEX `contributor_merges_canonical_idx` ON `contributor_merges` (`canonical_id`);