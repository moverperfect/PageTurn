DROP INDEX `edition_contents_edition_id_idx`;--> statement-breakpoint
ALTER TABLE `edition_contents` ADD `start_position` integer;--> statement-breakpoint
ALTER TABLE `edition_contents` ADD `end_position` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `edition_contents_edition_sort_order_uidx` ON `edition_contents` (`edition_id`,`sort_order`);--> statement-breakpoint
CREATE UNIQUE INDEX `edition_contents_edition_work_uidx` ON `edition_contents` (`edition_id`,`work_id`);