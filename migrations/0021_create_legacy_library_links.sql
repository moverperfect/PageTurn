CREATE TABLE `legacy_library_links` (
	`book_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`edition_id` text NOT NULL,
	`work_id` text NOT NULL,
	`library_entry_id` text,
	`entry_created` integer DEFAULT false NOT NULL,
	`holding_period_id` text,
	`holding` text,
	`cost_recorded` integer DEFAULT false NOT NULL,
	`recommended` integer DEFAULT false NOT NULL,
	`recommendation_id` text,
	`recommendation_created` integer DEFAULT false NOT NULL,
	`review_reason` text,
	`warnings` text DEFAULT '[]' NOT NULL,
	`legacy_facts` text NOT NULL,
	`processed_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`edition_id`) REFERENCES `editions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`library_entry_id`) REFERENCES `library_entries`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`holding_period_id`) REFERENCES `holding_periods`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`recommendation_id`) REFERENCES `recommendations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `legacy_library_links_status_idx` ON `legacy_library_links` (`status`);--> statement-breakpoint
CREATE INDEX `legacy_library_links_user_edition_idx` ON `legacy_library_links` (`user_id`,`edition_id`);--> statement-breakpoint
CREATE INDEX `legacy_library_links_user_work_idx` ON `legacy_library_links` (`user_id`,`work_id`);--> statement-breakpoint
CREATE INDEX `legacy_library_links_entry_id_idx` ON `legacy_library_links` (`library_entry_id`);--> statement-breakpoint
CREATE INDEX `legacy_library_links_holding_id_idx` ON `legacy_library_links` (`holding_period_id`);--> statement-breakpoint
CREATE INDEX `legacy_library_links_recommendation_id_idx` ON `legacy_library_links` (`recommendation_id`);