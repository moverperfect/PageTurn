CREATE TABLE `recommendations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`work_id` text NOT NULL,
	`source` text,
	`date` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `recommendations_user_work_idx` ON `recommendations` (`user_id`,`work_id`);--> statement-breakpoint
CREATE INDEX `recommendations_user_created_idx` ON `recommendations` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `recommendations_work_id_idx` ON `recommendations` (`work_id`);