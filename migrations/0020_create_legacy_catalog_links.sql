CREATE TABLE `legacy_catalog_links` (
	`book_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`work_id` text,
	`edition_id` text,
	`matched_by` text,
	`work_created` integer DEFAULT false NOT NULL,
	`edition_created` integer DEFAULT false NOT NULL,
	`review_reason` text,
	`warnings` text DEFAULT '[]' NOT NULL,
	`legacy_facts` text NOT NULL,
	`processed_at` integer NOT NULL,
	FOREIGN KEY (`book_id`) REFERENCES `books`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`edition_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `legacy_catalog_links_status_idx` ON `legacy_catalog_links` (`status`);--> statement-breakpoint
CREATE INDEX `legacy_catalog_links_edition_id_idx` ON `legacy_catalog_links` (`edition_id`);--> statement-breakpoint
CREATE INDEX `legacy_catalog_links_work_id_idx` ON `legacy_catalog_links` (`work_id`);