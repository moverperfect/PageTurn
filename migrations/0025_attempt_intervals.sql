ALTER TABLE `reading_attempts` ADD `started_on` text;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `ended_on` text;--> statement-breakpoint
ALTER TABLE `reading_attempts` ADD `finishing_session_id` text REFERENCES attempt_sessions(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `reading_attempts_finishing_session_idx` ON `reading_attempts` (`finishing_session_id`);