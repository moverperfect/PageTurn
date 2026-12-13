CREATE TABLE `live_captures` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`version` integer NOT NULL,
	`paused_at` integer,
	`segments` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `live_captures_reader` ON `live_captures` (`user_id`);--> statement-breakpoint
ALTER TABLE `attempt_sessions` ADD `live_timing` text;
--> statement-breakpoint
-- A terminal outcome would strand every segment, including other Works.
CREATE TRIGGER keep_captured_attempt_open BEFORE UPDATE OF status ON reading_attempts
WHEN NEW.status IN ('finished', 'abandoned') AND EXISTS (
  SELECT 1 FROM live_captures c, json_each(c.segments) segment
  WHERE c.user_id = OLD.user_id AND json_extract(segment.value, '$.attemptId') = OLD.id
)
BEGIN
  SELECT RAISE(IGNORE);
END;
