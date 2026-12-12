CREATE TABLE `catalog_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`creator_id` text NOT NULL,
	`work_id` text,
	`edition_id` text,
	FOREIGN KEY (`creator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`edition_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_drafts_work_id_unique` ON `catalog_drafts` (`work_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_drafts_edition_id_unique` ON `catalog_drafts` (`edition_id`);--> statement-breakpoint
CREATE INDEX `catalog_drafts_creator_idx` ON `catalog_drafts` (`creator_id`);--> statement-breakpoint
CREATE TABLE `catalog_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`proposer_id` text,
	`change` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`proposer_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `catalog_proposals_proposer_idx` ON `catalog_proposals` (`proposer_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `catalog_proposals_status_idx` ON `catalog_proposals` (`status`,`created_at`);--> statement-breakpoint
ALTER TABLE `contributors` ADD `gender` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `contributors` ADD `gender_provenance` text;