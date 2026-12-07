CREATE TABLE `cost_conversions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`target_currency` text NOT NULL,
	`total_minor` integer NOT NULL,
	`lines` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `cost_conversions_user_created_idx` ON `cost_conversions` (`user_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `holding_periods` ADD `acquisition_cost_minor` integer;--> statement-breakpoint
ALTER TABLE `holding_periods` ADD `acquisition_currency` text;