CREATE TABLE `adaptation_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`work_id` text NOT NULL,
	`source_work_id` text NOT NULL,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `adaptation_sources_work_source_uidx` ON `adaptation_sources` (`work_id`,`source_work_id`);--> statement-breakpoint
CREATE INDEX `adaptation_sources_source_work_id_idx` ON `adaptation_sources` (`source_work_id`);--> statement-breakpoint
ALTER TABLE `edition_contents` ADD `abridged` integer DEFAULT false NOT NULL;