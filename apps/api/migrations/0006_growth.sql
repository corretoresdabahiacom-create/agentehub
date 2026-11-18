-- Fase 5 (crescimento): perfil público opcional do criador, permissão de template e referral rastreável.
ALTER TABLE `user_profiles` ADD `handle` text;--> statement-breakpoint
ALTER TABLE `user_profiles` ADD `profile_public` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `user_profiles_handle_uq` ON `user_profiles` (`handle`) WHERE `handle` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `allow_template` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `agents` SET `allow_template` = 1 WHERE `visibility` = 'public';--> statement-breakpoint
-- referrals: a linha "link" (referred_user_id NULL) tem o código; cada indicado vira uma linha própria.
DROP INDEX `referrals_code_uq`;--> statement-breakpoint
CREATE UNIQUE INDEX `referrals_link_code_uq` ON `referrals` (`code`) WHERE `referred_user_id` IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `referrals_link_referrer_uq` ON `referrals` (`referrer_user_id`) WHERE `referred_user_id` IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `referrals_referred_uq` ON `referrals` (`referred_user_id`) WHERE `referred_user_id` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `referrals_code_idx` ON `referrals` (`code`);
